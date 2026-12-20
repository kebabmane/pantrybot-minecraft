import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fakeWorld, resultOf, toolsFor } from './fake-world.js';

const require = createRequire(import.meta.url);
const registry = require('minecraft-data')('26.3');
const ask = async args => {
    const b = fakeWorld();
    b.registry = registry;
    return resultOf(await toolsFor(b)('lookup', args));
};

test('lookup finds white wool from string, sheep and shearing', async () => {
    const r = await ask({ name: 'white wool' });
    assert.equal(r.name, 'white_wool');
    assert.ok(
        r.craft.some(c => c.from.string === 4 && c.makes === 1),
        JSON.stringify(r.craft),
    );
    assert.ok(r.otherWays.some(w => /4 string/.test(w)));
    assert.ok(r.otherWays.some(w => /Shear a white sheep/.test(w)));
});

test('lookup says where string comes from and what a spider drops', async () => {
    const s = await ask({ name: 'string' });
    assert.ok(s.droppedByMobs.includes('spider'));
    const spider = await ask({ name: 'spider' });
    assert.ok(spider.mobDrops.includes('string'));
});

test('lookup knows what animals follow and breed on', async () => {
    const pig = await ask({ name: 'pig' });
    assert.deepEqual(pig.followsAndBreedsOn, ['carrot', 'potato', 'beetroot']);
    assert.match(pig.breeding, /5 minutes/);
    assert.ok(pig.mobDrops.includes('porkchop'));
    const sheep = await ask({ name: 'sheep' });
    assert.ok(sheep.mobDrops.some(d => /wool/.test(d)));
    const b = await ask({ topic: 'breeding' });
    assert.deepEqual(b.foods.cow, ['wheat']);
});

test('lookup gives recipes with table needs, furnace inputs and food value', async () => {
    const pick = await ask({ name: 'stone_pickaxe' });
    const cobble = pick.craft.find(c => c.from.cobblestone);
    assert.deepEqual(cobble.from, { cobblestone: 3, stick: 2 });
    assert.equal(cobble.needs, 'crafting_table');
    // With cobblestone in hand, that variant comes first.
    const b = fakeWorld({ items: [['cobblestone', 3]] });
    b.registry = registry;
    const mine = resultOf(await toolsFor(b)('lookup', { name: 'stone_pickaxe' }));
    assert.deepEqual(mine.craft[0].from, { cobblestone: 3, stick: 2 });
    const planks = await ask({ name: 'oak_planks' });
    assert.notEqual(planks.craft[0].needs, 'crafting_table');
    const iron = await ask({ name: 'iron_ingot' });
    assert.ok(iron.smeltFrom.includes('raw_iron'));
    const bread = await ask({ name: 'bread' });
    assert.equal(bread.food.hunger, 5);
    const ore = await ask({ name: 'iron_ore' });
    assert.ok(ore.blockDrops.includes('raw_iron'));
    assert.ok(ore.harvestWith.includes('stone_pickaxe'));
    assert.match((await ask({ topic: 'ores' })).facts, /near y 16/);
    assert.match((await ask({ topic: 'smelting' })).facts, /coal or charcoal smelts 8/);
    const both = await ask({ name: 'white_wool', topic: 'breeding' });
    assert.equal(both.name, 'white_wool', 'a name wins over a topic sent alongside it');
    assert.ok(both.otherWays?.length);
});

test('lookup suggests close names for an unknown one', async () => {
    const r = await ask({ name: 'iron sword thing' });
    assert.equal(r.known, false);
    const w = await ask({ name: 'wool' });
    assert.ok(w.otherWays.length);
    const none = await ask({ name: 'chestplate' });
    assert.match(none.note, /iron_chestplate/);
});
