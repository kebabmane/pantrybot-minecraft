import assert from 'node:assert/strict';
import test from 'node:test';
import { Vec3 } from 'vec3';
import { createThreatMemory, heardHostiles, surroundings } from '../../src/tools/game/observation.js';

test('heard hostiles: out-of-sight hostiles within hearing range, nearest first; never seen ones, animals or far ones', () => {
    const me = { position: new Vec3(0, 64, 0) };
    const mob = (id, name, x) => ({ id, name, position: new Vec3(x, 64, 0.4) });
    const pillager = mob(1, 'pillager', 5.4),
        zombie = mob(2, 'zombie', 12),
        cow = mob(3, 'cow', 3),
        far = mob(4, 'skeleton', 30),
        seen = mob(5, 'creeper', 4),
        spider = mob(6, 'spider', 6);
    const bot = {
        entity: me,
        time: { timeOfDay: 6000 },
        entities: { 0: me, 1: pillager, 2: zombie, 3: cow, 4: far, 5: seen, 6: spider },
    };
    assert.deepEqual(heardHostiles(bot, new Set([seen])), [
        { id: 1, name: 'pillager', near: { x: 5, y: 64, z: 0 }, distance: 5 },
        { id: 2, name: 'zombie', near: { x: 12, y: 64, z: 0 }, distance: 12 },
    ]);
    // At night a spider is hostile too.
    bot.time.timeOfDay = 18000;
    assert.deepEqual(
        heardHostiles(bot, new Set([seen])).map(h => h.name),
        ['pillager', 'spider', 'zombie'],
    );
    assert.deepEqual(heardHostiles({ entities: {} }, new Set()), []);
});

test('surroundings: counts every hostile within 32 blocks by kind, nearest first, plainly when none', () => {
    const me = { position: new Vec3(0, 64, 0) };
    const bot = { entity: me, time: { timeOfDay: 6000 }, entities: { 0: me } };
    const none = 'Around you now: no hostile mob seen or heard within 32 blocks.';
    assert.equal(
        surroundings(bot, () => false),
        none,
    );
    const zombie = { id: 2, name: 'zombie', position: new Vec3(10, 64, 0) };
    Object.assign(bot.entities, {
        1: { id: 1, name: 'pillager', position: new Vec3(4.4, 64, 0) },
        2: zombie,
        3: { id: 3, name: 'cow', position: new Vec3(2, 64, 0) },
        4: { id: 4, name: 'skeleton', position: new Vec3(15, 64, 0) },
        5: { id: 5, name: 'creeper', position: new Vec3(16, 64, 0) },
        6: { id: 6, name: 'witch', position: new Vec3(40, 64, 0) },
    });
    assert.equal(
        surroundings(bot, e => e === zombie),
        'Around you now: 1 pillager, 1 zombie, 1 skeleton and 1 other within 32 blocks, 4 of them within 16; nearest pillager heard 4 blocks away near (4,64,0).',
    );
    // A seen nearest mob needs no position; one mob alone gets no "of them".
    for (const id of [1, 4, 5]) delete bot.entities[id];
    zombie.position = new Vec3(30, 64, 0);
    assert.equal(
        surroundings(bot, e => e === zombie),
        'Around you now: 1 zombie within 32 blocks; nearest zombie seen 30 blocks away.',
    );
    assert.equal(
        surroundings({ entities: {} }, () => true),
        null,
    );
});

test('surroundings: a crowd is counted in full, with its captains and how long it has stayed put', () => {
    const me = { position: new Vec3(0, 64, 0) };
    const banner = [null, null, null, null, null, { name: 'white_banner' }];
    const entities = { 0: me };
    for (let i = 1; i <= 21; i++)
        entities[i] = {
            id: i,
            name: 'pillager',
            position: new Vec3(5 + (i % 4), 64, 5 + (i % 3)),
            ...(i <= 3 ? { equipment: banner } : {}),
        };
    entities[30] = { id: 30, name: 'zombie_villager', position: new Vec3(-20, 64, 0) };
    entities[31] = { id: 31, name: 'zombie_villager', position: new Vec3(-21, 64, 0) };
    const bot = { entity: me, time: { timeOfDay: 6000 }, entities };
    let t = 0;
    const memory = createThreatMemory({ now: () => t });
    const first = surroundings(bot, () => false, memory);
    assert.match(
        first,
        /^Around you now: 21 pillagers \(3 captains\), 2 zombie villagers within 32 blocks, 21 of them within 16; nearest pillager heard 7 blocks away near \(5,64,5\)\.$/,
    );
    assert.doesNotMatch(first, /stayed/);
    // 40 minutes later the pillagers have shuffled a block or two; the zombie villagers walked off and back.
    t = 40 * 60000;
    for (let i = 1; i <= 21; i++) entities[i].position = entities[i].position.offset(1, 0, -1);
    entities[30].position = new Vec3(-10, 64, 0);
    assert.match(
        surroundings(bot, () => false, memory),
        /; 22 of them have stayed in about the same spot for 40\+ min\.$/,
    );
    // When every one of them has stayed put, it says so.
    delete entities[30];
    delete entities[31];
    assert.match(
        surroundings(bot, () => false, memory),
        /; all of them have stayed in about the same spot for 40\+ min\.$/,
    );
    // Gone ones are forgotten.
    for (let i = 2; i <= 21; i++) delete entities[i];
    entities[1].position = new Vec3(5, 64, 0);
    t += 60000;
    assert.doesNotMatch(
        surroundings(bot, () => false, memory),
        /stayed/,
    );
});
