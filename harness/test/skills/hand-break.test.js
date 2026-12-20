import test from 'node:test';
import assert from 'node:assert/strict';
import { HAND_DIG_MAX_MS, handBreak, handDigMs } from '../../src/skills/skills.js';

const bot = ms => ({ digTime: () => ms });

test('stone and deepslate can be broken by hand; nothing slower than the limit', () => {
    assert.deepEqual(handBreak(bot(7500), { name: 'stone' }), { ok: true, ms: 7500 });
    assert.equal(handBreak(bot(15000), { name: 'deepslate' }).ok, true);
    const slow = handBreak(bot(25000), { name: 'deepslate' });
    assert.equal(slow.ok, false);
    assert.match(slow.why, /by hand it would take ~25s/);
    assert.equal(handBreak(bot(HAND_DIG_MAX_MS + 1), { name: 'stone' }).ok, false);
});

test('ore is never broken by hand, where it would drop nothing and be lost', () => {
    for (const name of ['iron_ore', 'deepslate_diamond_ore', 'ancient_debris']) {
        const r = handBreak(bot(1000), { name });
        assert.equal(r.ok, false);
        assert.match(r.why, /would drop nothing and be lost/);
    }
});

test('built and crafted blocks are never thrown away by hand, however quick', () => {
    for (const name of ['furnace', 'gold_block', 'stone_bricks', 'brewing_stand', 'cobblestone', 'obsidian'])
        assert.equal(handBreak(bot(2500), { name }).ok, false, name);
});

test('unbreakable or unknown dig times are refused', () => {
    assert.equal(handDigMs(bot(5000), { name: 'bedrock', diggable: false }), Infinity);
    assert.equal(handBreak(bot(Infinity), { name: 'barrier' }).ok, false);
    assert.equal(
        handBreak(
            {
                digTime() {
                    throw new Error('no data');
                },
            },
            { name: 'stone' },
        ).ok,
        false,
    );
});
