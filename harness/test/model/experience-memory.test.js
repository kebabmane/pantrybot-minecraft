import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createExperienceMemory } from '../../src/model/experience-memory.js';

const base = Date.parse('2026-10-31T00:00:00Z');
const observation = (n, count, extras = {}) => ({
    event: 'observation',
    time: new Date(base + n * 1000).toISOString(),
    health: 20,
    food: 20,
    position: { x: 1, y: 64, z: 2 },
    inventory: [{ name: 'oak_log', count, displayName: 'PRIVATE_CANARY' }],
    ...extras,
});
const tool = (n, name = 'gather', success = true, extras = {}) => ({
    event: 'tool',
    time: new Date(base + n * 1000).toISOString(),
    tool: name,
    success,
    timeMs: 1200,
    args: { text: 'PRIVATE_CANARY' },
    result: 'PRIVATE_CANARY',
    ...extras,
});
const fresh = (n, count, epoch = 'world-a') => ({
    ...observation(n, count),
    epoch,
    observedAt: new Date(base + n * 1000).toISOString(),
});
function fixture(mode = 'shadow') {
    const dir = mkdtempSync(join(tmpdir(), 'exp-'));
    let now = base;
    const file = join(dir, 'private', 'memory.json');
    const memory = createExperienceMemory({ file, clock: () => now, enabled: true, epoch: 'world-a', mode });
    return {
        dir,
        file,
        memory,
        tick: n => {
            now = base + n * 1000;
        },
        close: () => rmSync(dir, { recursive: true, force: true }),
    };
}

test('native gather/go_to/break_block accepted; aliases and malformed telemetry ignored', () => {
    const f = fixture();
    try {
        f.memory.record(observation(0, 0));
        f.memory.record(tool(1, 'collect_block'));
        f.memory.record(observation(2, 2));
        assert.equal(f.memory.inspect().candidates.length, 0);
        f.memory.record(tool(3, 'gather', true, { actionId: 'PRIVATE_CANARY' }));
        f.memory.record(observation(4, 3));
        f.memory.record(tool(5, 'go_to', false, { failureCode: 'path_blocked' }));
        f.memory.record(observation(6, 3));
        f.memory.record(tool(7, 'break_block'));
        f.memory.record(observation(8, 4));
        assert.equal(f.memory.inspect().candidates.length, 2);
        assert.match(f.memory.inspect().candidates[0].actionId, /^[a-f0-9-]{36}$/);
        assert.equal(f.memory.inspect().candidates[1].tool, 'break_block');
        f.memory.record({ event: 'tool', tool: 'gather', success: 'true', args: { secret: 'PRIVATE_CANARY' } });
        assert.equal(f.memory.inspect().candidates.length, 2);
        assert.equal(f.memory.context(fresh(9, 3)), null);
        assert.equal(readFileSync(f.file, 'utf8').includes('PRIVATE_CANARY'), false);
        assert.equal(statSync(f.file).mode & 0o777, 0o600);
    } finally {
        f.close();
    }
});

test('low risk context is only a fresh current inventory fact; never a strategy', () => {
    const f = fixture('low-risk');
    try {
        f.memory.record(observation(0, 0));
        f.memory.record(tool(1));
        f.memory.record(observation(2, 2));
        f.tick(4);
        assert.deepEqual(f.memory.context(fresh(4, 2)), {
            kind: 'inventory_observation',
            item: 'oak_log',
            count: 2,
            requiresFreshCheck: true,
            authority: 'none',
        });
        assert.equal(f.memory.context(fresh(4, 1)), null);
        assert.equal(f.memory.context(fresh(4, 2, 'world-b')), null);
        f.tick(20);
        assert.equal(f.memory.context(fresh(4, 2)), null);
        f.tick(303);
        assert.equal(f.memory.context(fresh(303, 2)), null);
    } finally {
        f.close();
    }
});

test('stop, spawn, reconnect and explicit world change invalidate pending and hints', () => {
    const f = fixture('low-risk');
    try {
        f.memory.record(observation(0, 0));
        f.memory.record(tool(1));
        f.memory.record({ event: 'player_stop', time: new Date(base + 2e3).toISOString() });
        f.memory.record(observation(3, 2));
        assert.equal(f.memory.inspect().candidates.length, 0);
        f.memory.resetEpoch('world-a');
        f.memory.record(observation(3, 2));
        f.memory.record(tool(4));
        f.memory.record(observation(5, 3));
        f.tick(6);
        assert.ok(f.memory.context(fresh(6, 3)));
        f.memory.record({ event: 'spawn' });
        assert.equal(f.memory.context(fresh(6, 3)), null);
        f.memory.record(observation(7, 3));
        f.memory.record(tool(8));
        f.memory.record({ event: 'connection_error' });
        f.memory.record(observation(9, 4));
        assert.equal(f.memory.inspect().candidates.length, 1); // historical audit only
        f.memory.resetEpoch('world-b');
        assert.equal(f.memory.context(fresh(9, 4, 'world-a')), null);
        f.memory.record({ event: 'world_change' });
        assert.equal(f.memory.context(fresh(9, 4, 'world-b')), null);
    } finally {
        f.close();
    }
});

test('parallel tools are ambiguous and never independently verified by result or model claim', () => {
    const f = fixture();
    try {
        f.memory.record(observation(0, 0));
        f.memory.record(tool(1, 'gather', true, { result: 'success PRIVATE_CANARY' }));
        f.memory.record(tool(2, 'break_block'));
        f.memory.record({ event: 'dig', block: 'oak_log', position: { x: 1, y: 64, z: 2 }, raw: 'PRIVATE_CANARY' });
        f.memory.record(observation(3, 10));
        assert.equal(f.memory.inspect().candidates.length, 0);
        f.memory.record(tool(4));
        f.memory.record({ event: 'place', block: 'oak_log' });
        f.memory.record(observation(5, 11));
        assert.equal(f.memory.inspect().candidates[0].attribution, 'tentative');
        assert.equal(readFileSync(f.file, 'utf8').includes('PRIVATE_CANARY'), false);
    } finally {
        f.close();
    }
});

test('bounded newest candidates persist; restart does not reuse old epoch as current context', () => {
    const f = fixture('low-risk');
    try {
        f.memory.record(observation(0, 0));
        for (let i = 0; i < 100; i++) {
            f.memory.record(tool(1, 'gather'));
            f.memory.record(observation(2, i + 1));
        }
        assert.ok(f.memory.inspect().candidates.length <= 64);
        assert.ok(statSync(f.file).size < 65536);
        const restarted = createExperienceMemory({
            file: f.file,
            clock: () => base + 4000,
            enabled: true,
            epoch: 'world-a',
            mode: 'low-risk',
        });
        assert.equal(restarted.context(fresh(4, 100)), null);
    } finally {
        f.close();
    }
});

test('IO errors, getters and invalid options fail quiet, never interrupt gameplay', () => {
    const m = createExperienceMemory({
        file: '/dev/null/impossible',
        clock: () => base,
        enabled: true,
        epoch: 'world-a',
    });
    assert.doesNotThrow(() => {
        m.record(observation(0, 0));
        m.record(tool(1));
        m.record(observation(2, 2));
    });
    assert.equal(m.context(fresh(3, 2)), null);
    assert.doesNotThrow(() =>
        m.record({
            get event() {
                throw Error('PRIVATE_CANARY');
            },
        }),
    );
});
