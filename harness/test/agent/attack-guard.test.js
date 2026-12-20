import test from 'node:test';
import assert from 'node:assert/strict';
import { protectedEntity, residentAttackRefusal } from '../../src/agent.js';

test('attack refuses only players and pets; hostile, wild, village and named mobs are allowed', () => {
    assert.match(protectedEntity({ type: 'player', username: 'AlexCraft' }), /player/);
    for (const name of ['wolf', 'cat', 'horse', 'parrot', 'donkey', 'camel'])
        assert.match(protectedEntity({ type: 'mob', name }), /pet/, name);
    for (const name of ['zombie', 'skeleton', 'creeper', 'cow', 'pig', 'villager', 'iron_golem', 'fox'])
        assert.equal(protectedEntity({ type: 'mob', name, metadata: {} }), null, name);
    assert.equal(
        protectedEntity({ type: 'mob', name: 'cow', metadata: { 2: '"Daisy"' } }),
        null,
        'named animals are allowed',
    );
    assert.equal(protectedEntity(undefined), null);
});

test('sword strikes refuse only when a player or pet is right next to the target', () => {
    const position = x => ({ distanceTo: p => Math.abs(x - p.x), x });
    const target = { name: 'zombie', position: position(0), metadata: {} };
    const pet = { name: 'cat', position: position(1.5) };
    const bot = { heldItem: { name: 'stone_sword' }, entities: { 1: target, 2: pet } };
    assert.match(residentAttackRefusal(bot, target), /equip an axe/);
    pet.position = position(3);
    assert.equal(residentAttackRefusal(bot, target), null, 'beyond sweep reach');
    pet.position = position(1);
    bot.heldItem.name = 'stone_axe';
    assert.equal(residentAttackRefusal(bot, target), null, 'axes do not sweep');
});
