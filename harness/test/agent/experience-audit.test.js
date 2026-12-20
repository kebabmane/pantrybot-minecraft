import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as agent from '../../src/agent.js';

test('experience audit is resident opt-in and never a model context provider', () => {
    assert.equal(typeof agent.createExperienceAudit, 'function');
    const root = mkdtempSync(path.join(tmpdir(), 'experience-audit-'));
    try {
        const before = {
            event: 'observation',
            health: 20,
            food: 20,
            position: { x: 1, y: 70, z: 1 },
            inventory: [],
        };
        const now = Date.now();
        const events = [
            { ...before, time: new Date(now).toISOString() },
            {
                event: 'tool',
                tool: 'gather',
                success: true,
                timeMs: 1,
                args: { secret: 'PRIVATE_CANARY' },
                result: 'PRIVATE_CANARY',
                time: new Date(now + 1).toISOString(),
            },
            {
                ...before,
                inventory: [{ name: 'oak_log', count: 1 }],
                time: new Date(now + 2).toISOString(),
            },
        ];
        for (const config of [
            { resident: false, enabled: '1' },
            { resident: true, enabled: '0' },
            { resident: true, enabled: 'yes' },
        ]) {
            const record = agent.createExperienceAudit({ root, ...config });
            events.forEach(record);
            assert.equal(existsSync(path.join(root, 'experience-memory.json')), false);
        }
        const record = agent.createExperienceAudit({
            root,
            resident: true,
            enabled: '1',
        });
        assert.equal(typeof record.context, 'undefined');
        events.forEach(record);
        const raw = readFileSync(path.join(root, 'experience-memory.json'), 'utf8');
        const data = JSON.parse(raw);
        assert.equal(data.candidates.length, 1);
        assert.equal(data.candidates[0].attribution, 'tentative');
        assert.equal(raw.includes('PRIVATE_CANARY'), false);
        assert.equal(statSync(path.join(root, 'experience-memory.json')).mode & 0o777, 0o600);
        assert.doesNotThrow(() => record(null));
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
