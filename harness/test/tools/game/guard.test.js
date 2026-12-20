import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Vec3 } from 'vec3';
import { fakeWorld, resultOf, shiftClock, toolsFor } from './fake-world.js';
import { createActionRunner, interruptsOnHit } from '../../../src/tools/game-tools.js';
import { GAME_TOOLS } from '../../../src/model/action-plan.js';
import { AVOID, MELEE, NIGHT_MELEE, RANGED } from '../../../src/tools/game/hostiles.js';

const attacks = b => b.calls.filter(c => c[0] === 'attack').map(c => c[1]);
const mob = (id, name, x, z = 0.5, extra = {}) => ({ id, name, position: new Vec3(x, 64, z), height: 1.95, ...extra });

// Open flat ground; each hit kills, and following an entity puts the bot next to it.
function arena(items = [['iron_sword', 1]]) {
    const b = fakeWorld({ ground: (_x, y) => (y <= 63 ? 'grass_block' : 'air'), items });
    b.attack = e => {
        b.calls.push(['attack', e.id]);
        delete b.entities[e.id];
    };
    b.onGoal = g => {
        if (g?.entity) b.entity.position = g.entity.position.offset(-1, 0, 0);
        else if (g && 'x' in g && 'z' in g) b.entity.position = new Vec3(g.x + 0.5, 64, g.z + 0.5);
    };
    return b;
}
// Stop a run cleanly by dropping health once a condition holds.
const lowWhen = (b, pred) => {
    const attack = b.attack;
    b.attack = e => {
        attack(e);
        if (pred()) b.health = 8;
    };
};

test('guard area mode fights the nearest hostile first with the best weapon, and counts kills', async () => {
    const b = arena([
        ['wooden_sword', 1],
        ['iron_sword', 1],
    ]);
    b.entities = { 1: mob(1, 'husk', 5.5), 2: mob(2, 'zombie', 1.5), 3: mob(3, 'zombie', 40.5) };
    lowWhen(b, () => attacks(b).length >= 2);
    const r = resultOf(await toolsFor(b)('guard', { mode: 'area', radius: 16 }));
    assert.deepEqual(attacks(b), [2, 1], 'nearest first; the zombie 40 blocks out is outside the area');
    assert.deepEqual(r.kills, { zombie: 1, husk: 1 });
    assert.equal(r.engagements, 2);
    assert.equal(r.stoppedBecause, 'low_health');
    assert.equal(b.heldItem.name, 'iron_sword');
});

test('guard skips refused targets and never attacks a player, a warden or a creeper', async () => {
    const b = arena();
    b.entities = {
        1: mob(1, 'player', 1.5, 0.5, { type: 'player', username: 'Ada' }),
        2: mob(2, 'zombie', 1.5, 1.5, { type: 'player', username: 'zombie' }),
        3: mob(3, 'zombie', 2.5),
        4: mob(4, 'warden', 0.5, 2.5),
        5: mob(5, 'creeper', 12.5, 2.5),
        6: mob(6, 'skeleton', 6.5),
    };
    const refusal = (_bot, e) => (e.id === 3 ? 'that zombie is named' : null);
    lowWhen(b, () => attacks(b).includes(6));
    const r = resultOf(await toolsFor(b, { attackRefusal: refusal })('guard', { mode: 'area' }));
    assert.deepEqual(attacks(b), [6]);
    assert.equal(r.refusedTargets, 1);
    assert.deepEqual(r.kills, { skeleton: 1 });
});

test('guard rechecks the refusal before every strike', async () => {
    const b = arena();
    b.entities = { 1: mob(1, 'zombie', 1.5) };
    b.attack = e => b.calls.push(['attack', e.id]); // survives the first hit
    let strikes = 0;
    // Checked once before engaging and again before each strike: allow the first strike only.
    const refusal = () => (strikes++ >= 2 ? 'a player walked up' : null);
    const clock = shiftClock();
    const timer = setTimeout(() => clock.advance(11 * 60000), 1500);
    try {
        const r = resultOf(await toolsFor(b, { attackRefusal: refusal })('guard', { mode: 'area', minutes: 1 }));
        assert.deepEqual(attacks(b), [1], 'one strike, then the refusal stops it and the target is left alone');
        assert.equal(r.refusedTargets, 1);
        assert.equal(r.stoppedBecause, 'time_limit');
    } finally {
        clearTimeout(timer);
        clock.restore();
    }
});

test('guard stops at low health before engaging', async () => {
    const b = arena();
    b.health = 8;
    b.entities = { 1: mob(1, 'zombie', 1.5) };
    const r = resultOf(await toolsFor(b)('guard', { mode: 'area' }));
    assert.equal(r.stoppedBecause, 'low_health');
    assert.equal(r.engagements, 0);
    assert.deepEqual(attacks(b), []);
});

test('guard escort needs a peer and stops when the peer has been out of sight for 10 s', async () => {
    const b = arena();
    const missing = await toolsFor(b)('guard', { mode: 'escort' });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /needs `peer`/);

    const clock = shiftClock();
    const timer = setTimeout(() => clock.advance(11000), 300);
    try {
        const r = resultOf(await toolsFor(b)('guard', { mode: 'escort', peer: 'QuarryBot' }));
        assert.equal(r.stoppedBecause, 'peer_not_visible');
        assert.equal(r.peer, 'QuarryBot');
    } finally {
        clearTimeout(timer);
        clock.restore();
    }
});

test('guard escort follows the peer and defends it', async () => {
    const b = arena();
    const peer = { id: 9, type: 'player', username: 'QuarryBot', position: new Vec3(12.5, 64, 0.5) };
    b.players = { QuarryBot: { entity: peer } };
    b.entities = { 9: peer };
    b.onGoal = g => {
        if (g?.entity === peer) {
            b.entity.position = new Vec3(8.5, 64, 0.5);
            b.entities[1] = mob(1, 'zombie', 14.5);
        } else if (g?.entity) b.entity.position = g.entity.position.offset(-1, 0, 0);
    };
    lowWhen(b, () => attacks(b).includes(1));
    const r = resultOf(await toolsFor(b)('guard', { mode: 'escort', peer: 'QuarryBot' }));
    assert.deepEqual(attacks(b), [1], 'the zombie near the peer, never the peer');
    assert.deepEqual(r.kills, { zombie: 1 });
});

test('guard patrols four waypoints around the centre when nothing is in range', async () => {
    const b = arena();
    const visited = [];
    b.onGoal = g => {
        if (!g || !('x' in g)) return;
        visited.push([g.x, g.z]);
        b.entity.position = new Vec3(g.x + 0.5, 64, g.z + 0.5);
        if (visited.length >= 5) b.health = 8;
    };
    const r = resultOf(await toolsFor(b)('guard', { mode: 'area', x: 100, z: 50, radius: 10 }));
    assert.deepEqual(visited.slice(0, 4), [
        [106, 50],
        [100, 56],
        [94, 50],
        [100, 44],
    ]);
    assert.ok(r.waypointsVisited >= 4);
    assert.equal(r.stoppedBecause, 'low_health');
    assert.deepEqual(r.centre, { x: 100, z: 50 });
});

test('the shared hostile sets match the reflex layer', () => {
    // Until reflexes.js imports hostiles.js, its own copies must not drift from the shared ones.
    const src = readFileSync(new URL('../../../src/model/reflexes.js', import.meta.url), 'utf8');
    if (/from '\.\.\/tools\/game\/hostiles\.js'/.test(src)) return;
    const local = name => {
        const m = new RegExp(`const ${name} = new Set\\(\\[([^\\]]*)\\]`).exec(src);
        return new Set([...m[1].matchAll(/'([a-z_]+)'/g)].map(x => x[1]));
    };
    assert.deepEqual(local('MELEE'), MELEE);
    assert.deepEqual(local('NIGHT_MELEE'), NIGHT_MELEE);
    assert.deepEqual(local('RANGED'), RANGED);
    assert.deepEqual(local('AVOID'), AVOID);
});

test('a hit does not cancel guard, the runner accepts its 10.5 minute deadline, and plans cannot batch it', async () => {
    assert.equal(interruptsOnHit('guard', true), false);
    assert.equal(interruptsOnHit('mine_tunnel', true), true);
    const runner = createActionRunner(fakeWorld());
    assert.equal(await runner.run('guard', async () => 'ran', { timeoutMs: 630000 }), 'ran');
    assert.ok(GAME_TOOLS.has('mine_tunnel') && GAME_TOOLS.has('light_area'));
    assert.ok(!GAME_TOOLS.has('guard'));
});

test('a creeper within 4 blocks ends the patrol so the flee reflex can act', async () => {
    const b = arena();
    b.entities = { 1: mob(1, 'creeper', 3.5), 2: mob(2, 'zombie', 5.5) };
    const r = resultOf(await toolsFor(b)('guard', { mode: 'area' }));
    assert.equal(r.stoppedBecause, 'creeper');
    assert.deepEqual(attacks(b), []);
});

test('a model-supplied timeout_ms never cuts a self-limited tool short', async () => {
    const b = arena();
    let waypoints = 0;
    b.onGoal = g => {
        if (!g || !('x' in g)) return;
        const until = Date.now() + 20;
        while (Date.now() < until); // each walk takes real time
        b.entity.position = new Vec3(g.x + 0.5, 64, g.z + 0.5);
        if (++waypoints >= 5) b.health = 8;
    };
    const r = await toolsFor(b)('guard', { mode: 'area', x: 100, z: 50, radius: 10, timeout_ms: 10 });
    assert.equal(r.isError, undefined, JSON.stringify(r.content?.[0]?.text));
    assert.equal(resultOf(r).stoppedBecause, 'low_health');
});
