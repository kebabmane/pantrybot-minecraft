import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeWorld, resultOf, toolsFor } from './fake-world.js';

function cave() {
    const b = fakeWorld({ start: [0.5, 20, 0.5] });
    // A small cave: a 3-long air pocket east of the bot.
    for (const x of [0, 1, 2, 3]) {
        b.set(x, 20, 0, 'air');
        b.set(x, 21, 0, 'air');
    }
    b.set(4, 20, 0, 'iron_ore'); // cave wall: visible
    b.set(2, 22, 0, 'deepslate_iron_ore'); // cave roof: visible
    b.set(2, 19, 0, 'coal_ore'); // cave floor: visible
    b.set(-5, 20, 5, 'iron_ore'); // sealed in stone: not reported
    b.set(0, 20, 30, 'diamond_ore'); // out of range
    return b;
}

test('find_ore reports only ore that touches air, grouped by kind, nearest first', async () => {
    const r = resultOf(await toolsFor(cave())('find_ore', { radius: 8 }));
    assert.deepEqual(Object.keys(r.ores).sort(), ['coal', 'iron']);
    assert.equal(r.ores.iron.count, 2);
    assert.deepEqual(r.ores.iron.nearest[0], { x: 2, y: 22, z: 0, distance: 3, dy: 2 });
    assert.deepEqual(r.ores.iron.nearest[1], { x: 4, y: 20, z: 0, distance: 4, dy: 0 });
    assert.equal(r.ores.coal.count, 1);
    assert.equal(r.note, undefined);
});

test('find_ore points a bot high above the iron band toward y 16', async () => {
    const b = fakeWorld({ start: [0.5, 100, 0.5] });
    b.set(0, 100, 0, 'air');
    b.set(0, 101, 0, 'air');
    b.set(1, 100, 0, 'air');
    b.set(2, 100, 0, 'coal_ore');
    const r = resultOf(await toolsFor(b)('find_ore', { radius: 8 }));
    assert.equal(r.ores.coal.count, 1);
    assert.match(r.note, /No iron in sight at y 100; iron is most common near y 16/);

    const bare = fakeWorld({ start: [0.5, 100, 0.5] });
    const none = resultOf(await toolsFor(bare)('find_ore', { radius: 8 }));
    assert.deepEqual(none.ores, {});
    assert.match(none.note, /No ore visible within 8 blocks.*mine_tunnel down toward y 16/);
});

test('mine_tunnel and find_ore carry the ore heights in their descriptions', async () => {
    const { createGameTools } = await import('../../../src/tools/game-tools.js');
    const tools = createGameTools({ bot: fakeWorld(), perception: {}, skills: {}, observe: async () => ({}) });
    for (const n of ['mine_tunnel', 'find_ore'])
        assert.match(tools.find(t => t.name === n).description, /iron is most common near y 16/);
});

test('mine_tunnel tells a bot that tunnelled high and found no iron where iron is', async () => {
    const b = fakeWorld({ start: [0.5, 96, 0.5], items: [['stone_pickaxe', 1]] });
    b.set(0, 96, 0, 'air');
    b.set(0, 97, 0, 'air');
    b.set(0, 95, 0, 'stone');
    const r = resultOf(await toolsFor(b)('mine_tunnel', { direction: 'east', length: 10, target_y: 96 }));
    assert.equal(r.stoppedBecause, 'done');
    assert.equal(r.depthFact, 'You tunnelled at y 96, where iron is scarce; it is most common near y 16.');

    const deep = fakeWorld({ start: [0.5, 16, 0.5], items: [['stone_pickaxe', 1]] });
    deep.set(0, 16, 0, 'air');
    deep.set(0, 17, 0, 'air');
    const d = resultOf(await toolsFor(deep)('mine_tunnel', { direction: 'east', length: 10, target_y: 16 }));
    assert.equal(d.depthFact, undefined);
});

test('find_ore sees ore beside lichen or grass, but not ore whose only open side is lava', async () => {
    const b = fakeWorld({ start: [0.5, 20, 0.5] });
    b.set(0, 20, 0, 'air');
    b.set(0, 21, 0, 'air');
    b.set(3, 20, 0, 'short_grass');
    b.set(4, 20, 0, 'iron_ore');
    b.set(-3, 20, 0, 'lava');
    b.set(-4, 20, 0, 'gold_ore');
    const r = resultOf(await toolsFor(b)('find_ore', { radius: 8 }));
    assert.deepEqual(Object.keys(r.ores), ['iron']);
});
