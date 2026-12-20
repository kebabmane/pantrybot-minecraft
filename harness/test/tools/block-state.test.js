import test from 'node:test';
import assert from 'node:assert/strict';
import { blockProperties, observeApprovedCrops } from '../../src/tools/game/block-state.js';
import { createObservation } from '../../src/tools/game/observation.js';

test('block observations expose bounded properties without inventing missing state', () => {
    assert.deepEqual(
        blockProperties({ getProperties: () => ({ age: 6, open: false, axis: 'y', nested: {}, bad: Infinity }) }),
        { age: 6, open: false, axis: 'y' },
    );
    assert.deepEqual(
        blockProperties({
            getProperties: () => {
                throw new Error('unavailable');
            },
        }),
        {},
    );
    const bot = { blockAt: pos => (pos.x === 1 ? { name: 'wheat', getProperties: () => ({ age: 6 }) } : null) };
    const cells = observeApprovedCrops(bot, [
        { x: 1, y: 64, z: 2 },
        { x: 3, y: 64, z: 2 },
    ]);
    assert.equal(cells[0].properties.age, 6);
    assert.equal(cells[1].loaded, false);
    assert.equal('properties' in cells[1], false);
    assert.equal(cells[0].source, 'loaded_block_cache');
});

test('configured crop observations survive per-call observation options and include immature ages', async () => {
    const pos = { x: 1, y: 64, z: 2 };
    const crop = { name: 'wheat', position: pos, getProperties: () => ({ age: 5 }) };
    const bot = {
        username: 'T',
        entity: { position: pos },
        inventory: { items: () => [], slots: [] },
        blockAt: () => crop,
    };
    const observe = createObservation({
        bot,
        approvedWheat: [pos],
        perception: { isBlockVisible: () => true, isEntityVisible: () => false },
        world: { getNearestBlocks: () => [crop] },
    });
    bot.entities = {};
    const { state } = await observe({ image: false, signal: new AbortController().signal });
    assert.equal(state.blocks[0].properties.age, 5);
    assert.equal(state.homeCrops[0].properties.age, 5);
    assert.equal(state.homeCrops[0].loaded, true);
});
