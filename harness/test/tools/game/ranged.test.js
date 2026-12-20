import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { fakeWorld, resultOf, toolsFor } from './fake-world.js';
import { ARROW_SPEED, aimPitch, arrowAt, isBystander, lineOfFireBlocked } from '../../../src/tools/game/ranged.js';

test('the aim lands the arrow at the target height, allowing for drop; out of reach is null', () => {
    for (const [h, dy] of [
        [8, 0],
        [20, -3],
        [30, 4],
        [40, 0],
    ]) {
        const sol = aimPitch(ARROW_SPEED.bow, h, dy);
        assert.ok(sol, `${h},${dy}`);
        assert.ok(Math.abs(arrowAt(ARROW_SPEED.bow, sol.pitch, h).y - dy) < 0.05, `${h},${dy}`);
        assert.ok(sol.ticks > h / 3 && sol.ticks < h / 2, 'flight time in ticks');
    }
    assert.ok(aimPitch(ARROW_SPEED.bow, 40, 0).pitch > aimPitch(ARROW_SPEED.bow, 10, 0).pitch, 'further means higher');
    assert.equal(aimPitch(ARROW_SPEED.bow, 300, 0), null);
});

test('players, pets, villagers and farm animals near the line of fire hold it; hostiles do not', () => {
    const me = { position: new Vec3(0, 64, 0) };
    const target = { id: 1, name: 'pillager', position: new Vec3(20, 64, 0), height: 1.95 };
    const bot = { entity: me, entities: { 0: me, 1: target } };
    const from = new Vec3(0, 65.5, 0),
        to = new Vec3(20, 65, 0);
    assert.equal(lineOfFireBlocked(bot, from, to, target), null);
    bot.entities[2] = { id: 2, name: 'zombie', position: new Vec3(10, 64, 0.5) };
    assert.equal(lineOfFireBlocked(bot, from, to, target), null, 'another hostile in the way is fine');
    bot.entities[3] = { id: 3, name: 'player', type: 'player', username: 'Ada', position: new Vec3(10, 64, 1) };
    assert.equal(lineOfFireBlocked(bot, from, to, target), 'Ada');
    bot.entities[3].position = new Vec3(10, 64, 6);
    assert.equal(lineOfFireBlocked(bot, from, to, target), null, 'well clear of the line');
    bot.entities[4] = { id: 4, name: 'wolf', position: new Vec3(21.5, 64, 0) };
    assert.equal(lineOfFireBlocked(bot, from, to, target), 'wolf', 'next to the target counts too');
    delete bot.entities[4];
    bot.entities[5] = { id: 5, name: 'player', type: 'player', username: 'Ben', position: new Vec3(28, 64, 0.5) };
    assert.equal(lineOfFireBlocked(bot, from, to, target), 'Ben', 'behind the target, where a miss flies on');
    bot.entities[5].position = new Vec3(40, 64, 0.5);
    assert.equal(lineOfFireBlocked(bot, from, to, target), null, 'far enough behind');
    assert.equal(isBystander({ name: 'sheep' }), true);
    assert.equal(isBystander({ name: 'skeleton' }), false);
});

function range(items) {
    const b = fakeWorld({ ground: (_x, y) => (y <= 63 ? 'grass_block' : 'air'), items });
    let drawn = false;
    b.quickBarSlot = 0;
    b.setQuickBarSlot = s => {
        b.calls.push(['slot', s]);
        b.quickBarSlot = s;
        drawn = false;
    };
    b.look = async (yaw, pitch) => {
        b.entity.yaw = yaw;
        b.entity.pitch = pitch;
    };
    b.activateItem = offHand => {
        b.calls.push(['use', offHand]);
        drawn = true;
    };
    // Releasing a drawn bow looses one arrow; each one hits for 6.
    b.deactivateItem = () => {
        b.calls.push(['release']);
        if (!drawn) return;
        drawn = false;
        b.take('arrow');
        const t = b.entities[1];
        if (!t) return;
        t.health -= 6;
        if (t.health <= 0) delete b.entities[1];
    };
    return b;
}

test('shoot equips the bow, draws, aims and fires until the target dies', async () => {
    const b = range([
        ['bow', 1],
        ['arrow', 16],
    ]);
    b.entities = { 1: { id: 1, name: 'skeleton', position: new Vec3(15.5, 64, 0.5), height: 1.99, health: 12 } };
    const r = resultOf(await toolsFor(b)('shoot', { id: 1 }));
    assert.equal(b.heldItem.name, 'bow');
    assert.equal(r.shots, 2);
    assert.equal(r.targetDied, true);
    assert.equal(r.stoppedBecause, 'killed');
    assert.equal(r.arrowsLeft, 14);
    assert.ok(Math.abs(b.entity.yaw + Math.PI / 2) < 0.01, 'faced the target, east');
    assert.ok(Math.abs(b.entity.pitch) < 0.1, 'a near-flat shot at 15 blocks');
    // Each shot draws then releases; the action runner's own cleanup may release once more afterwards.
    assert.deepEqual(
        b.calls
            .filter(c => c[0] === 'use' || c[0] === 'release')
            .map(c => c[0])
            .slice(0, 4),
        ['use', 'release', 'use', 'release'],
    );
    assert.equal(b.calls.filter(c => c[0] === 'use').length, 2);
});

test('shoot stops after the requested shots, and refuses players, pets, no bow and no arrows', async () => {
    const b = range([
        ['bow', 1],
        ['arrow', 3],
    ]);
    b.entities = { 1: { id: 1, name: 'pillager', position: new Vec3(12.5, 64, 0.5), height: 1.95, health: 24 } };
    const r = resultOf(await toolsFor(b)('shoot', { id: 1, shots: 1 }));
    assert.equal(r.shots, 1);
    assert.equal(r.stoppedBecause, 'shots');
    assert.equal(r.targetHealth, 18);
    b.entities[2] = { id: 2, name: 'player', type: 'player', username: 'Ada', position: new Vec3(5, 64, 5) };
    b.entities[3] = { id: 3, name: 'cat', position: new Vec3(5, 64, -5) };
    for (const id of [2, 3]) assert.match(JSON.stringify(await toolsFor(b)('shoot', { id })), /Refused/);
    const unarmed = range([['arrow', 3]]);
    unarmed.entities = b.entities;
    assert.match(JSON.stringify(await toolsFor(unarmed)('shoot', { id: 1 })), /no bow or crossbow/);
    const empty = range([['bow', 1]]);
    empty.entities = b.entities;
    assert.match(JSON.stringify(await toolsFor(empty)('shoot', { id: 1 })), /no arrows/);
});

// A fake crossbow: the first use loads (consuming an arrow), the next use fires.
function crossbowRange(items) {
    const b = range(items);
    let loading = false;
    b.crossbow = { loaded: false };
    b.activateItem = offHand => {
        b.calls.push(['use', offHand]);
        if (b.crossbow.loaded) {
            b.crossbow.loaded = false;
            b.calls.push(['fired']);
            const t = b.entities[1];
            if (t) {
                t.health -= 9;
                if (t.health <= 0) delete b.entities[1];
            }
        } else loading = true;
    };
    b.deactivateItem = () => {
        b.calls.push(['release']);
        if (!loading) return;
        loading = false;
        b.crossbow.loaded = true;
        b.take('arrow');
    };
    return b;
}

test('a crossbow loads, then fires on its next use', async () => {
    const b = crossbowRange([
        ['crossbow', 1],
        ['arrow', 8],
    ]);
    b.entities = { 1: { id: 1, name: 'pillager', position: new Vec3(14.5, 64, 0.5), height: 1.95, health: 24 } };
    const r = resultOf(await toolsFor(b)('shoot', { id: 1 }));
    assert.equal(r.weapon, 'crossbow');
    assert.equal(r.targetDied, true);
    assert.equal(b.calls.filter(c => c[0] === 'fired').length, 3);
    assert.equal(r.crossbowLoaded, undefined);
});

test('a crossbow never fires while a bystander is in the line, and stays loaded for later', async () => {
    const b = crossbowRange([
        ['crossbow', 1],
        ['arrow', 8],
    ]);
    b.crossbow.loaded = true;
    b.pi_crossbowLoaded = true;
    b.entities = {
        1: { id: 1, name: 'pillager', position: new Vec3(14.5, 64, 0.5), height: 1.95, health: 24 },
        2: { id: 2, name: 'villager', position: new Vec3(7.5, 64, 0.5), height: 1.95 },
    };
    const r = resultOf(await toolsFor(b)('shoot', { id: 1, seconds: 15 }));
    assert.equal(b.calls.filter(c => c[0] === 'fired' || c[0] === 'use').length, 0, 'never used while blocked');
    assert.equal(r.shots, 0);
    assert.equal(r.stoppedBecause, 'line_of_fire_blocked');
    assert.equal(r.crossbowLoaded, true);
    // The villager walks off: the loaded crossbow fires without loading again.
    b.entities[2].position = new Vec3(7.5, 64, 9);
    const r2 = resultOf(await toolsFor(b)('shoot', { id: 1, shots: 1 }));
    assert.equal(r2.shots, 1);
    assert.deepEqual(
        b.calls.filter(c => c[0] === 'use' || c[0] === 'fired').map(c => c[0]),
        ['use', 'fired'],
    );
});

// Through guard: it shares attack's melee loop and runs in the fake world (attack needs a block registry).
test('the melee loop raises an off-hand shield while closing in and lowers it to strike', async () => {
    const fight = async (shield, name) => {
        const b = fakeWorld({ ground: (_x, y) => (y <= 63 ? 'grass_block' : 'air'), items: [['iron_sword', 1]] });
        if (shield) b.inventory.slots[45] = { name: 'shield' };
        b.activateItem = offHand => b.calls.push(['raise', offHand]);
        b.deactivateItem = () => b.calls.push(['lower']);
        b.attack = e => {
            b.calls.push(['attack', e.id]);
            delete b.entities[e.id];
            b.health = 8; // ends the guard run after this fight
        };
        b.onGoal = g => {
            if (g?.entity) b.entity.position = g.entity.position.offset(-1, 0, 0);
        };
        b.entities = { 1: { id: 1, name, position: new Vec3(10.5, 64, 0.5), height: 1.95 } };
        const r = resultOf(await toolsFor(b)('guard', { mode: 'area', radius: 16 }));
        assert.deepEqual(r.kills, { [name]: 1 }, JSON.stringify(r));
        return b.calls.filter(c => ['raise', 'lower', 'attack'].includes(c[0]));
    };
    const shielded = await fight(true, 'pillager');
    assert.deepEqual(shielded.slice(0, 3), [['raise', true], ['lower'], ['attack', 1]]);
    assert.equal(shielded.filter(c => c[0] === 'raise').length, 1);
    assert.deepEqual(
        (await fight(false, 'zombie')).filter(c => c[0] !== 'lower'),
        [['attack', 1]],
        'no shield, nothing raised',
    );
});
