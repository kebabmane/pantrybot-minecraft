import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { digs, fakeWorld, places, resultOf, shiftClock, toolsFor } from './fake-world.js';

// Solid stone everywhere except the two cells the bot stands in.
function underground(y = 18, items = [['stone_pickaxe', 1]]) {
    const b = fakeWorld({ start: [0.5, y, 0.5], items });
    b.set(0, y, 0, 'air');
    b.set(0, y + 1, 0, 'air');
    return b;
}

test('mine_tunnel descends by a 3-high staircase to target_y, then digs a 2-high tunnel', async () => {
    const b = underground(20);
    const r = resultOf(await toolsFor(b)('mine_tunnel', { direction: 'east', length: 3, target_y: 18 }));
    assert.deepEqual(digs(b), [
        '1,21,0',
        '1,20,0',
        '1,19,0',
        '2,20,0',
        '2,19,0',
        '2,18,0',
        '3,19,0',
        '3,18,0',
        '4,19,0',
        '4,18,0',
        '5,19,0',
        '5,18,0',
    ]);
    assert.equal(r.stoppedBecause, 'done');
    assert.equal(r.dug, 3);
    assert.equal(r.stairs, 2);
    assert.equal(r.descendedTo, 18);
    assert.deepEqual(r.position, { x: 5, y: 18, z: 0 });
    assert.deepEqual(r.hazards, []);
    assert.ok(b.calls.some(c => c[0] === 'equip' && c[1] === 'stone_pickaxe'));
});

test('mine_tunnel never breaks next to lava, and seals lava that is already open to the tunnel', async () => {
    const hidden = underground(18, [
        ['stone_pickaxe', 1],
        ['cobblestone', 4],
    ]);
    hidden.set(2, 18, 0, 'lava');
    const r = resultOf(await toolsFor(hidden)('mine_tunnel', { direction: 'east', target_y: 18 }));
    assert.equal(r.stoppedBecause, 'liquid');
    assert.deepEqual(digs(hidden), [], 'the stone in front of the lava stays');
    assert.deepEqual(r.hazards[0], { x: 2, y: 18, z: 0, block: 'lava', near: 'tunnel' });
    assert.deepEqual(r.detail.sealed, [], 'nothing was open, so nothing needed sealing');

    const near = underground(18, [
        ['stone_pickaxe', 1],
        ['cobblestone', 4],
    ]);
    near.set(1, 19, 0, 'lava');
    const u = resultOf(await toolsFor(near)('mine_tunnel', { direction: 'east', target_y: 18 }));
    assert.equal(u.stoppedBecause, 'liquid');
    assert.deepEqual(digs(near), []);
    assert.deepEqual(u.detail.sealed, [{ x: 1, y: 19, z: 0, with: 'cobblestone' }]);
    assert.deepEqual(places(near), ['cobblestone@1,19,0']);
    assert.equal(near.nameAt(1, 19, 0), 'cobblestone');
});

test('mine_tunnel places a torch every torch_every blocks in the cell it just left', async () => {
    const b = underground(18, [
        ['stone_pickaxe', 1],
        ['torch', 5],
    ]);
    const r = resultOf(
        await toolsFor(b)('mine_tunnel', { target_y: 18, direction: 'south', length: 8, torch_every: 4 }),
    );
    assert.equal(r.stoppedBecause, 'done');
    assert.equal(r.torchesPlaced, 2);
    assert.deepEqual(places(b), ['torch@0,18,3', 'torch@0,18,7']);
});

test('mine_tunnel mines exposed iron ore with a good enough pickaxe, never ore beside liquid', async () => {
    const b = underground(18);
    b.set(1, 18, 1, 'iron_ore');
    b.set(1, 19, -1, 'deepslate_iron_ore');
    b.set(1, 19, -2, 'water');
    b.set(2, 20, 0, 'coal_ore');
    b.onDig = blk => {
        if (blk.name.endsWith('iron_ore')) b.give('raw_iron');
        if (blk.name === 'coal_ore') b.give('coal');
    };
    const r = resultOf(await toolsFor(b)('mine_tunnel', { target_y: 18, direction: 'east', length: 2 }));
    assert.equal(r.stoppedBecause, 'done');
    assert.deepEqual(r.oresMined, { iron_ore: 1, coal_ore: 1 });
    assert.deepEqual(r.picked, { raw_iron: 1, coal: 1 });
    assert.ok(digs(b).includes('1,18,1'));
    assert.ok(!digs(b).includes('1,19,-1'), 'ore touching water is left alone');
    assert.equal(r.skipped[0].reason, 'liquid next to it');
    assert.ok(!digs(b).some(d => d.endsWith(',17,0')), 'never digs below the tunnel floor under you');

    const weak = underground(18, [['wooden_pickaxe', 1]]);
    weak.set(1, 18, 1, 'iron_ore');
    const w = resultOf(await toolsFor(weak)('mine_tunnel', { target_y: 18, direction: 'east', length: 1 }));
    assert.deepEqual(w.oresMined, {});
    assert.equal(w.skipped[0].reason, 'pickaxe_too_weak');

    // Emeralds count as ore too; like diamonds they need an iron pickaxe, which the report says.
    const gem = underground(18);
    gem.set(1, 18, 1, 'emerald_ore');
    const g = resultOf(await toolsFor(gem)('mine_tunnel', { target_y: 18, direction: 'east', length: 1 }));
    assert.deepEqual(
        g.skipped.map(s => [s.block, s.reason]),
        [['emerald_ore', 'pickaxe_too_weak']],
    );
    const rich = underground(18, [['iron_pickaxe', 1]]);
    rich.set(1, 18, 1, 'deepslate_emerald_ore');
    const e = resultOf(await toolsFor(rich)('mine_tunnel', { target_y: 18, direction: 'east', length: 1 }));
    assert.deepEqual(e.oresMined, { deepslate_emerald_ore: 1 });
});

test('mine_tunnel re-digs gravel that falls into the tunnel', async () => {
    const b = underground(18);
    let refills = 2;
    b.set(1, 20, 0, 'gravel');
    b.onDig = blk => {
        if (blk.position.x === 1 && blk.position.y === 19 && refills-- > 0) b.set(1, 19, 0, 'gravel');
    };
    const r = resultOf(await toolsFor(b)('mine_tunnel', { target_y: 18, direction: 'east', length: 1 }));
    assert.equal(r.stoppedBecause, 'done');
    assert.equal(digs(b).filter(d => d === '1,19,0').length, 3);
});

test('mine_tunnel stops before an open drop of more than 3 when it has nothing to bridge with', async () => {
    const b = underground(18);
    for (let y = 0; y <= 17; y++) b.set(1, y, 0, 'air');
    const r = resultOf(await toolsFor(b)('mine_tunnel', { target_y: 18, direction: 'east', length: 4 }));
    assert.equal(r.stoppedBecause, 'drop');
    assert.deepEqual(digs(b), []);
    assert.deepEqual(r.position, { x: 0, y: 18, z: 0 });
});

test('mine_tunnel stops early for health, food, hostiles, pickaxe, a full inventory and the time limit', async () => {
    const cases = {
        low_health: b => (b.health = 10),
        hungry: b => (b.food = 6),
        hostile: b => (b.entities[5] = { id: 5, name: 'zombie', position: new Vec3(3.5, 18, 0.5) }),
        no_pickaxe: b => b.take('stone_pickaxe'),
        inventory_full: b => (b.inventory.emptySlotCount = () => 0),
    };
    for (const [why, setup] of Object.entries(cases)) {
        const b = underground(18);
        setup(b);
        const r = resultOf(await toolsFor(b)('mine_tunnel', { target_y: 18, direction: 'north' }));
        assert.equal(r.stoppedBecause, why, why);
        assert.deepEqual(digs(b), [], why);
        assert.equal(r.dug, 0);
    }
    const far = underground(18);
    far.entities[5] = { id: 5, name: 'zombie', position: new Vec3(0.5, 18, 9.5) };
    far.entities[6] = { id: 6, name: 'cow', position: new Vec3(1.5, 18, 0.5) };
    const ok = resultOf(await toolsFor(far)('mine_tunnel', { target_y: 18, direction: 'north', length: 1 }));
    assert.equal(ok.stoppedBecause, 'done', 'a zombie 9 blocks away and a cow do not stop it');

    const clock = shiftClock();
    try {
        const b = underground(18);
        b.onDig = () => clock.advance(250000);
        const r = resultOf(await toolsFor(b)('mine_tunnel', { target_y: 18, direction: 'north' }));
        assert.equal(r.stoppedBecause, 'time_limit');
        assert.equal(r.dug, 1);
    } finally {
        clock.restore();
    }

    const b = underground(18);
    const ac = new AbortController();
    b.onDig = () => ac.abort();
    const r = await toolsFor(b)('mine_tunnel', { target_y: 18, direction: 'north' }, ac.signal);
    assert.equal(r.isError, true);
    assert.equal(JSON.parse(r.content[0].text).cancelled, true);
});

test('mine_tunnel keeps its distance from home and never digs farmland or ice', async () => {
    const near = underground(18);
    const refused = await toolsFor(near, { homeZones: () => [{ x: 6, z: 0 }] })('mine_tunnel', {
        direction: 'east',
        target_y: 18,
    });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /Too close to home/);
    assert.deepEqual(digs(near), []);
    const toward = underground(18);
    const r = resultOf(
        await toolsFor(toward, { homeZones: () => [{ x: 25, z: 0 }] })('mine_tunnel', {
            direction: 'east',
            length: 16,
            target_y: 18,
        }),
    );
    assert.equal(r.stoppedBecause, 'near_home');
    assert.ok(
        digs(toward).every(k => Number(k.split(',')[0]) < 10),
        'never inside the clearance',
    );
    const farm = underground(18);
    farm.set(1, 18, 0, 'farmland');
    const f = resultOf(await toolsFor(farm)('mine_tunnel', { direction: 'east', length: 4, target_y: 18 }));
    assert.equal(f.stoppedBecause, 'built_block');
    assert.ok(!digs(farm).includes('1,18,0'), 'the farmland stays');
});

test('mine_tunnel branch-mines: tunnel, side-step 3 to the right, tunnel back', async () => {
    const b = underground(18);
    const r = resultOf(await toolsFor(b)('mine_tunnel', { direction: 'east', length: 3, target_y: 18, rounds: 2 }));
    assert.equal(r.stoppedBecause, 'done');
    assert.deepEqual(r.position, { x: 0, y: 18, z: 3 });
    assert.equal(r.rounds, 2);
    assert.equal(r.connectors, 3);
    assert.equal(r.dug, 9);
});

test('mine_tunnel stops before a pickaxe breaks, and will not go deep on a worn one without a spare', async () => {
    const worn = underground(18);
    Object.assign(worn.inventory.items()[0], { maxDurability: 132, durabilityUsed: 130 });
    const r = resultOf(await toolsFor(worn)('mine_tunnel', { direction: 'east', target_y: 18 }));
    assert.equal(r.stoppedBecause, 'pickaxe_worn');
    assert.match(r.note, /craft another/);
    assert.deepEqual(digs(worn), []);
    const deep = underground(20);
    Object.assign(deep.inventory.items()[0], { maxDurability: 132, durabilityUsed: 120 });
    const d = resultOf(await toolsFor(deep)('mine_tunnel', { direction: 'east', target_y: 16 }));
    assert.equal(d.stoppedBecause, 'pickaxe_worn');
    assert.deepEqual(digs(deep), []);
});

test('mine_tunnel digs cobblestone away from home, and drops surplus dirt when the inventory is full', async () => {
    const away = underground(22, [
        ['stone_pickaxe', 1],
        ['dirt', 40],
    ]);
    away.set(6, 18, 0, 'cobblestone');
    let full = true;
    away.inventory.emptySlotCount = () => (full ? 0 : 5);
    away.toss = async (type, _m, n) => {
        away.calls.push(['toss', type, n]);
        full = false;
    };
    const r = resultOf(
        await toolsFor(away, { homeZones: () => [{ x: 500, z: 500 }] })('mine_tunnel', {
            direction: 'east',
            length: 2,
            target_y: 18,
        }),
    );
    assert.equal(r.stoppedBecause, 'done');
    assert.ok(digs(away).includes('6,18,0'), 'underground cobblestone, often its own seal, is not a build');
    assert.deepEqual(r.dropped, { dirt: 40 });
    const home = underground(18);
    home.set(1, 18, 0, 'cobblestone');
    const h = resultOf(await toolsFor(home)('mine_tunnel', { direction: 'east', length: 2, target_y: 18 }));
    assert.equal(h.stoppedBecause, 'built_block', 'with no home known, cobblestone may be a build');
});

test('mine_tunnel branch-mines new ground on every round, always stepping to the same side', async () => {
    const b = underground(18);
    const r = resultOf(await toolsFor(b)('mine_tunnel', { direction: 'east', length: 3, target_y: 18, rounds: 3 }));
    assert.equal(r.stoppedBecause, 'done');
    assert.deepEqual(r.position, { x: 3, y: 18, z: 6 });
    assert.equal(new Set(digs(b)).size, digs(b).length, 'no cell dug twice');
});

test('mine_tunnel waits for gravel still falling before stepping in, then digs it again', async () => {
    const b = underground(18);
    // Gravel above the cell ahead: once undermined it is a falling entity, and the cells under it look like air.
    b.set(1, 20, 0, 'gravel');
    let fell = false;
    b.onDig = blk => {
        if (fell || blk.position.x !== 1 || blk.position.y !== 18) return;
        fell = true;
        b.set(1, 20, 0, 'air');
        b.entities[7] = { id: 7, name: 'falling_block', position: new Vec3(1.5, 19.8, 0.5) };
        setTimeout(() => {
            delete b.entities[7];
            b.set(1, 18, 0, 'gravel');
        }, 150);
    };
    const r = resultOf(await toolsFor(b)('mine_tunnel', { target_y: 18, direction: 'east', length: 1 }));
    assert.equal(r.stoppedBecause, 'done');
    const order = b.calls.filter(c => c[0] === 'dig' || c[0] === 'goto').map(c => c.slice(0, 4).join(','));
    assert.deepEqual(order, ['dig,1,19,0', 'dig,1,18,0', 'dig,1,18,0', 'goto,1,18,0']);
});

test('mine_tunnel digs out gravel that lands on it, before stopping for anything else', async () => {
    const b = underground(18);
    const go = b.pathfinder.goto;
    b.pathfinder.goto = async g => {
        await go(g);
        // Landed on the bot as it stepped in, and the suffocation took its health down.
        if (g.x === 1) {
            b.set(1, 19, 0, 'gravel');
            b.set(1, 18, 0, 'gravel');
            b.health = 10;
        }
    };
    const r = resultOf(await toolsFor(b)('mine_tunnel', { target_y: 18, direction: 'east', length: 4 }));
    assert.equal(r.stoppedBecause, 'low_health');
    assert.deepEqual(digs(b), ['1,19,0', '1,18,0', '1,19,0', '1,18,0']);
    assert.equal(b.nameAt(1, 19, 0), 'air');
});

test('mine_tunnel will not dig itself out next to lava; a ladder or a block it stands on is not burial', async () => {
    const b = underground(18);
    b.set(0, 19, 0, 'gravel');
    b.set(0, 20, 0, 'lava');
    const r = resultOf(await toolsFor(b)('mine_tunnel', { target_y: 18, direction: 'east', length: 1 }));
    assert.equal(r.stoppedBecause, 'buried');
    assert.equal(r.detail.reason, 'lava beside the block');
    assert.deepEqual(digs(b), []);

    // A ladder at eye height is not a full block: not burial, and left alone.
    const l = underground(18);
    l.set(0, 19, 0, 'ladder');
    const climb = resultOf(await toolsFor(l)('mine_tunnel', { target_y: 18, direction: 'east', length: 1 }));
    assert.equal(climb.stoppedBecause, 'done');
    assert.ok(!digs(l).includes('0,19,0'));

    // Standing on farmland (15/16 high): its cell is the feet cell, but nothing is over the eyes.
    const f = fakeWorld({ start: [0.5, 18.9375, 0.5], items: [['stone_pickaxe', 1]] });
    f.set(0, 18, 0, 'farmland');
    f.set(0, 19, 0, 'air');
    f.set(0, 20, 0, 'air');
    const ok = resultOf(await toolsFor(f)('mine_tunnel', { target_y: 18, direction: 'east', length: 1 }));
    assert.equal(ok.stoppedBecause, 'done');
    assert.ok(!digs(f).includes('0,18,0'));
});

test('mine_tunnel keeps enough pickaxe for the climb home from where it is', async () => {
    const b = underground(40);
    // 30 uses: enough to start down, not enough to go 19 blocks deeper and climb back.
    Object.assign(b.inventory.items()[0], { maxDurability: 132, durabilityUsed: 102 });
    const r = resultOf(await toolsFor(b)('mine_tunnel', { direction: 'east', target_y: 16 }));
    assert.equal(r.stoppedBecause, 'pickaxe_worn');
    assert.equal(r.detail.climbReserve, 31);
    assert.equal(r.position.y, 21);
    assert.match(r.note, /return_to_surface now while it still works/);

    const spare = underground(40, [
        ['stone_pickaxe', 1],
        ['stone_pickaxe', 1],
    ]);
    for (const it of spare.inventory.items()) Object.assign(it, { maxDurability: 132, durabilityUsed: 102 });
    const s = resultOf(await toolsFor(spare)('mine_tunnel', { direction: 'east', target_y: 30, length: 2 }));
    assert.equal(s.stoppedBecause, 'done', 'a spare pickaxe needs no reserve');
});

test('the climb reserve never stops a bot that has not gone down, and counts depth across calls', async () => {
    // 8 uses, tunnelling level: nothing to climb, so it mines on.
    const level = underground(40);
    Object.assign(level.inventory.items()[0], { maxDurability: 132, durabilityUsed: 124 });
    const r = resultOf(await toolsFor(level)('mine_tunnel', { direction: 'east', target_y: 40, length: 2 }));
    assert.equal(r.stoppedBecause, 'done');

    // A second call starting at y 20, after going in from the sky at y 60: 40 deep needs 52 uses.
    const deep = underground(20);
    deep.pi_mineEntryY = 60;
    Object.assign(deep.inventory.items()[0], { maxDurability: 132, durabilityUsed: 90 });
    const d = resultOf(await toolsFor(deep)('mine_tunnel', { direction: 'east', target_y: 20, length: 2 }));
    assert.equal(d.stoppedBecause, 'pickaxe_worn');
    assert.equal(d.detail.climbReserve, 52);
    assert.deepEqual(digs(deep), []);
});
