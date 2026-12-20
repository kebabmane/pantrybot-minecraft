import test from 'node:test';
import assert from 'node:assert/strict';
import { ingest } from './learning.mjs';
const t = (event, sec, fields = {}) => ({ event, time: new Date(Date.parse('2026-10-31T00:00:00Z') + sec * 1000).toISOString(), ...fields });
const obs = (sec, count) => t('observation', sec, { health: 20, food: 20, position: { x: 0, y: 64, z: 0 }, inventory: [{ name: 'oak_log', count, displayName: 'PRIVATE_CANARY' }] });
test('offline replay uses actual native tool names, tentative deltas and no reward claims', () => {
    const r = ingest([obs(0, 0), t('tool', 1, { tool: 'gather', success: true, result: 'PRIVATE_CANARY' }), obs(2, 2)]);
    assert.equal(r.candidates.length, 1);
    assert.equal(r.candidates[0].attribution, 'tentative');
    assert.equal(r.rewardValidated, false);
    assert.equal(JSON.stringify(r).includes('PRIVATE_CANARY'), false);
});
test('recent window, interruption, backwards time and unsupported aliases cannot claim candidates', () => {
    assert.equal(ingest([obs(0, 0), t('tool', 1, { tool: 'collect_block', success: true }), obs(2, 2)]).candidates.length, 0);
    assert.equal(ingest([obs(0, 0), t('tool', 1, { tool: 'gather', success: true }), t('player_stop', 2), obs(3, 2)]).candidates.length, 0);
    assert.equal(ingest([obs(0, 0), t('tool', 2, { tool: 'gather', success: true }), obs(1, 2)]).candidates.length, 0);
    const history = Array.from({ length: 2000 }, (_, i) => t('message_received', i + 10, { text: 'PRIVATE_CANARY' }));
    assert.equal(ingest([obs(0, 0), t('tool', 1, { tool: 'gather', success: true }), obs(2, 2), ...history]).candidates.length, 0);
});
