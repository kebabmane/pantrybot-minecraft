import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveConfig, toAgentOptions, fromEnv } from '../src/config.js';
import { readFileSync } from 'node:fs';

const options = { env: {}, cwd: '/synthetic', probeDocker: () => false };
const base = { objective: 'Help the family', sandbox: 'none', resident: true };

test('proactive work is explicit, validated and reaches the resident runtime', () => {
    assert.equal(toAgentOptions(resolveConfig([base], options)).proactive, false);
    assert.equal(toAgentOptions(resolveConfig([{ ...base, proactive: true }], options)).proactive, true);
    assert.equal(toAgentOptions(resolveConfig([{ ...base, proactive: 'false' }], options)).proactive, false);
    assert.throws(() => resolveConfig([{ ...base, proactive: 'yes' }], options), /proactive/);
    assert.throws(() => resolveConfig([{ ...base, resident: false, proactive: true }], options), /resident/);
});

test('idle check-in daily cap defaults, accepts env strings and rejects out-of-range values', () => {
    assert.equal(toAgentOptions(resolveConfig([base], options)).helperDailyCap, 480);
    assert.equal(toAgentOptions(resolveConfig([{ ...base, helperDailyCap: 0 }], options)).helperDailyCap, 0);
    const env = fromEnv({ AGENT_HELPER_DAILY_CAP: '150' });
    assert.equal(toAgentOptions(resolveConfig([base, env], options)).helperDailyCap, 150);
    for (const bad of [-1, 1441, 1.5, 'lots'])
        assert.throws(() => resolveConfig([{ ...base, helperDailyCap: bad }], options), /helperDailyCap/);
});

test('approved crop cells are explicitly validated and passed to runtime, never inferred', () => {
    const cells = [
        { x: 1, y: 64, z: 1 },
        { x: 2, y: 64, z: 2 },
        { x: 2, y: 64, z: 1 },
        { x: 3, y: 64, z: 1 },
    ];
    assert.deepEqual(toAgentOptions(resolveConfig([base], options)).approvedWheat, []);
    assert.deepEqual(toAgentOptions(resolveConfig([{ ...base, approvedWheat: cells }], options)).approvedWheat, cells);
    assert.throws(() => resolveConfig([{ ...base, approvedWheat: [...cells, cells[0]] }], options), /duplicate/);
});

test('packaged example resident config has no world coordinates and includes the wheat harvest tool', () => {
    const resident = JSON.parse(readFileSync('/pilot/resident/agent.json', 'utf8'));
    const config = resolveConfig([resident], options);
    assert.deepEqual(config.approvedWheat, []);
    assert.deepEqual(config.homeBeds, []);
    assert.equal(config.reserveChest, null);
    assert.equal(config.toolOptions.allowedTools.filter(t => t === 'harvest_wheat').length, 1);
    assert.equal(config.proactive, true);
    assert.equal(config.resident, true);
    assert.equal(config.model.id, 'gpt-6.1-terra');
});
