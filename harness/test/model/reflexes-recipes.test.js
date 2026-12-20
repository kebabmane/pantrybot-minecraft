import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Vec3 } from 'vec3';
import { createReflexes } from '../../src/model/reflexes.js';
import { createRecipeBook, createRecipeTools } from '../../src/model/recipes.js';

function reflexWorld({
    mobs = [],
    health = 20,
    food = 20,
    items = [],
    active = null,
    paused = false,
    refuse = () => null,
    timeOfDay = 18000,
    onInvoke,
} = {}) {
    const calls = [];
    const interrupts = [];
    const notes = [];
    const bot = {
        entity: { position: new Vec3(0, 64, 0) },
        health,
        food,
        heldItem: null,
        time: { timeOfDay },
        listeners: {},
        on(event, fn) {
            bot.listeners[event] = fn;
        },
        off(event) {
            delete bot.listeners[event];
        },
        entities: Object.fromEntries(
            mobs.map(([name, x], i) => [i + 10, { id: i + 10, name, position: new Vec3(x, 64, 0) }]),
        ),
        inventory: { items: () => items.map(name => ({ name, count: 1 })) },
    };
    const state = { active };
    const reflexes = createReflexes({
        bot,
        status: () => state.active,
        interrupt: reason => interrupts.push(reason),
        invoke: async (tool, args) => {
            calls.push([tool, args]);
            await onInvoke?.(tool, bot);
            return { result: tool === 'attack' ? { targetDied: true } : tool === 'flee' ? { safe: true } : true };
        },
        visible: () => true,
        paused: () => paused,
        refuse,
        record: data => notes.push(data),
        now: () => 0,
    });
    return { bot, reflexes, calls, interrupts, state };
}

test('a single nearby melee mob is fought with the best weapon, interrupting the current action', async () => {
    const w = reflexWorld({ mobs: [['zombie', 4]], items: ['wooden_sword', 'stone_sword'], active: 'go_to' });
    await w.reflexes.tick();
    assert.deepEqual(w.interrupts, ['Reflex: a zombie came within 4 blocks']);
    assert.deepEqual(w.calls[0], ['equip', { item: 'stone_sword' }]);
    assert.deepEqual(w.calls[1], ['attack', { id: 10, seconds: 20, max_distance: 12 }]);
    assert.match(w.reflexes.takeNotes(), /Defended: a zombie came within 4 blocks; it died/);
    assert.equal(w.reflexes.takeNotes(), null, 'notes are reported once');
});

test('creepers, crowds, very low health and shooters while badly hurt mean flee; pairs are fought when healthy', () => {
    const { reflexes } = reflexWorld();
    const d = (mobs, health) =>
        reflexes.combatDecision(
            mobs.map(([name, dist], i) => ({ e: { id: i, name }, d: dist })),
            health,
        );
    assert.equal(d([['creeper', 5]], 20).tool, 'flee');
    const pair = [
        ['zombie', 3],
        ['skeleton', 9],
    ];
    assert.equal(d(pair, 20).tool, 'attack', 'a healthy bot fights two');
    assert.equal(d(pair, 12).tool, 'flee');
    assert.equal(d([...pair, ['husk', 5]], 20).tool, 'flee', 'three is a crowd');
    assert.equal(d([['zombie', 3]], 7).tool, 'attack');
    assert.equal(d([['zombie', 3]], 6).tool, 'flee');
    assert.equal(d([['skeleton', 10]], 12).tool, 'attack');
    assert.equal(d([['skeleton', 10]], 10).tool, 'flee');
    assert.equal(d([['zombie', 8]], 20).tool, 'attack', 'melee mobs are met at 8 blocks');
    assert.equal(d([['skeleton', 10]], 20).tool, 'attack');
    assert.equal(d([['zombie', 9]], 20), null, 'a distant melee mob is left alone');
    assert.equal(d([['warden', 7]], 20).tool, 'flee');
});

test('a shooter still a few blocks off is shot back at given a bow and arrows; up close it is met with the sword', () => {
    const decide = (items, dist) =>
        reflexWorld({ items }).reflexes.combatDecision([{ e: { id: 7, name: 'pillager' }, d: dist }], 20);
    assert.deepEqual(decide(['stone_sword', 'bow', 'arrow'], 10), {
        tool: 'shoot',
        args: { id: 7, shots: 8, seconds: 20 },
        target: 7,
        reason: 'a pillager was shooting from 10 blocks',
    });
    assert.equal(decide(['stone_sword', 'crossbow', 'arrow'], 12).tool, 'shoot');
    assert.equal(decide(['stone_sword', 'bow', 'arrow'], 4).tool, 'attack', 'too close to draw a bow');
    assert.equal(decide(['stone_sword', 'bow'], 10).tool, 'attack', 'no arrows');
    assert.equal(
        reflexWorld({ items: ['bow', 'arrow'] }).reflexes.combatDecision([{ e: { id: 7, name: 'zombie' }, d: 7 }], 20)
            .tool,
        'attack',
        'melee mobs are not shot by reflex',
    );
});

test('reflexes respect a player STOP and do not override the model already fighting or fleeing', async () => {
    const stopped = reflexWorld({ mobs: [['zombie', 3]], paused: true });
    await stopped.reflexes.tick();
    assert.deepEqual(stopped.calls, []);
    const fighting = reflexWorld({ mobs: [['zombie', 3]], active: 'attack' });
    await fighting.reflexes.tick();
    assert.deepEqual(fighting.calls, []);
});

test('hunger is handled between steps with the best safe food, and mid-action only when starving', async () => {
    const between = reflexWorld({ food: 12, items: ['rotten_flesh', 'beef', 'bread'] });
    await between.reflexes.tick();
    assert.deepEqual(between.calls, [['eat', { item: 'bread' }]]);
    const busy = reflexWorld({ food: 12, items: ['bread'], active: 'go_to' });
    await busy.reflexes.tick();
    assert.deepEqual(busy.calls, [], 'not hungry enough to interrupt work');
    const starving = reflexWorld({ food: 5, items: ['bread'], active: 'go_to' });
    await starving.reflexes.tick();
    assert.deepEqual(starving.calls, [['eat', { item: 'bread' }]]);
    const nothing = reflexWorld({ food: 10, items: ['rotten_flesh'] });
    await nothing.reflexes.tick();
    assert.deepEqual(nothing.calls, [], 'never eats rotten flesh by reflex');
});

async function temporaryBook(run) {
    const dir = mkdtempSync(path.join(tmpdir(), 'recipes-'));
    try {
        return await run(path.join(dir, 'recipes.json'));
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

const planTool = executed => ({
    parameters: {
        properties: {
            steps: {
                type: 'array',
                minItems: 1,
                maxItems: 10,
                items: {
                    type: 'object',
                    properties: { tool: { type: 'string' }, args: { type: 'object', additionalProperties: true } },
                    required: ['tool', 'args'],
                    additionalProperties: false,
                },
            },
        },
    },
    async execute(_id, args) {
        executed.push(args.steps);
        return { details: { completed: true, completedSteps: args.steps.length } };
    },
});

test('recipes save, list, replay through execute_plan and survive a restart', () =>
    temporaryBook(async file => {
        const executed = [];
        const book = createRecipeBook(file, { now: () => 1 });
        const [save, run, remove] = createRecipeTools(book, planTool(executed));
        const steps = [
            { tool: 'harvest_wheat', args: { x: 20, y: 160, z: -28 } },
            { tool: 'craft', args: { item: 'bread', count: 1 } },
        ];
        await save.execute('a', { name: 'bake_bread', description: 'Harvest a crop and bake bread', steps });
        const response = await run.execute('b', { name: 'bake_bread' });
        assert.equal(response.details.completed, true);
        assert.deepEqual(executed, [steps]);
        const reopened = createRecipeBook(file);
        assert.match(
            reopened.context(),
            /bake_bread — Harvest a crop and bake bread \(2 steps, ran 1x, last completed\)/,
        );
        await assert.rejects(run.execute('c', { name: 'missing_one' }), /No recipe named missing_one/);
        await remove.execute('d', { name: 'bake_bread' });
        assert.equal(createRecipeBook(file).context(), '');
    }));

test('recipes only hold plain game steps, within the same limits as execute_plan', () =>
    temporaryBook(file => {
        const book = createRecipeBook(file);
        assert.throws(
            () => book.put('send_hello', 'chat', [{ tool: 'send_dm', args: { to: 'a', text: 'b' } }]),
            /not allowed/,
        );
        assert.throws(() => book.put('Bad-Name', 'x', [{ tool: 'eat', args: { item: 'bread' } }]), /snake_case/);
        assert.throws(
            () =>
                book.put(
                    'too_long',
                    'x',
                    Array.from({ length: 11 }, () => ({ tool: 'eat', args: {} })),
                ),
            /1 to 10/,
        );
        for (let i = 0; i < 24; i++) book.put(`routine_${i}`, 'x', [{ tool: 'eat', args: { item: 'bread' } }]);
        assert.throws(() => book.put('one_more', 'x', [{ tool: 'eat', args: { item: 'bread' } }]), /At most 24/);
    }));

test('no interruption when the attack would be refused, and a tried target is left alone for a while', async () => {
    const nearFamily = reflexWorld({
        mobs: [['zombie', 3]],
        active: 'go_to',
        refuse: () => 'a player is near the target',
    });
    await nearFamily.reflexes.tick();
    assert.deepEqual([nearFamily.interrupts, nearFamily.calls], [[], []]);
    const w = reflexWorld({ mobs: [['zombie', 3]] });
    await w.reflexes.tick();
    w.calls.length = 0;
    assert.equal(
        w.reflexes.combatDecision([{ e: { id: 10, name: 'zombie' }, d: 3 }], 20),
        null,
        'the same zombie is not retried at once',
    );
});

test('spiders are left alone in daylight; creakings and creepers are fled without placing blocks', () => {
    const day = reflexWorld({ mobs: [['spider', 3]], timeOfDay: 6000 });
    return day.reflexes.tick().then(() => {
        assert.deepEqual(day.calls, []);
        const d = (name, dist) => day.reflexes.combatDecision([{ e: { id: 1, name }, d: dist }], 20);
        assert.deepEqual(d('creaking', 5), {
            tool: 'flee',
            args: { id: 1, distance: 12, seconds: 10, wall: false },
            reason: 'a creaking came close',
        });
        assert.equal(d('creeper', 6).args.wall, false);
    });
});

test('a reflex fight breaks off when health drops low', async () => {
    const w = reflexWorld({
        mobs: [['zombie', 3]],
        onInvoke: (tool, bot) => {
            if (tool !== 'attack') return;
            bot.health = 5;
            bot.listeners.health?.();
        },
    });
    await w.reflexes.tick();
    assert.ok(w.interrupts.includes('Reflex: health low, breaking off the fight'));
});

test('the refusal is judged with the weapon the reflex would equip', async () => {
    const seen = [];
    const w = reflexWorld({
        mobs: [['zombie', 3]],
        items: ['iron_sword'],
        refuse: (_target, weapon) => (seen.push(weapon), weapon?.endsWith('_sword') ? 'player near' : null),
    });
    await w.reflexes.tick();
    assert.deepEqual(seen, ['iron_sword', null], 'the sword is refused, so the bare hand is checked next');
    assert.deepEqual(
        w.calls.map(c => c[0]),
        ['attack'],
    );
});

test('a sword sweep near a player or pet falls back to an axe, then the bare hand', async () => {
    const swordRefused = (_t, weapon) => (weapon?.endsWith('_sword') ? 'pet next to the target' : null);
    const axe = reflexWorld({ mobs: [['zombie', 3]], items: ['iron_sword', 'stone_axe'], refuse: swordRefused });
    await axe.reflexes.tick();
    assert.deepEqual(axe.calls[0], ['equip', { item: 'stone_axe' }]);
    const hand = reflexWorld({ mobs: [['zombie', 3]], items: ['iron_sword'], refuse: swordRefused });
    hand.bot.heldItem = { name: 'iron_sword' };
    await hand.reflexes.tick();
    assert.deepEqual(
        hand.calls.map(c => c[0]),
        ['equip', 'attack'],
    );
    assert.deepEqual(hand.calls[0][1], { item: 'hand' });
});

test('a cornered retreat away from home walls itself in; near home it never places blocks', async () => {
    const cornered = async (home, x) => {
        const calls = [];
        const w = reflexWorld({ mobs: [['creeper', 4]] });
        w.bot.entity.position = new Vec3(x, 64, 0);
        const reflexes = createReflexes({
            bot: w.bot,
            status: () => null,
            interrupt: () => {},
            invoke: async (tool, args) => (calls.push([tool, args]), { result: { cornered: !args.wall } }),
            visible: () => true,
            home: () => home,
            now: () => 0,
        });
        w.bot.entities[10].position = new Vec3(x + 4, 64, 0);
        await reflexes.tick();
        return calls.map(([, a]) => a.wall);
    };
    assert.deepEqual(await cornered({ x: 0, y: 64, z: 0 }, 100), [false, true]);
    assert.deepEqual(await cornered({ x: 0, y: 64, z: 0 }, 5), [false]);
});

test('reflexes leave a running guard patrol alone', async () => {
    const w = reflexWorld({ mobs: [['zombie', 3]], active: 'guard', food: 5, items: ['bread'] });
    await w.reflexes.tick();
    assert.deepEqual([w.calls, w.interrupts], [[], []]);
});

test('a mob that survives a reflex fight is left to the model for a minute; an unknown home never walls in', async () => {
    let t = 0;
    const calls = [];
    const w = reflexWorld({ mobs: [['zombie', 3]] });
    const reflexes = createReflexes({
        bot: w.bot,
        status: () => null,
        interrupt: () => {},
        invoke: async (tool, args) => (
            calls.push([tool, args]),
            { result: { targetDied: false, stoppedBecause: 'too_far' } }
        ),
        visible: () => true,
        now: () => t,
    });
    await reflexes.tick();
    t += 25000; // the fight lasted 20 s, plus the 3 s pause
    assert.equal(reflexes.combatDecision([{ e: { id: 10, name: 'zombie' }, d: 3 }], 20), null);
    t += 61000;
    assert.equal(reflexes.combatDecision([{ e: { id: 10, name: 'zombie' }, d: 3 }], 20).tool, 'attack');
    const walls = [];
    const noHome = reflexWorld({ mobs: [['creeper', 4]] });
    const r2 = createReflexes({
        bot: noHome.bot,
        status: () => null,
        interrupt: () => {},
        invoke: async (tool, args) => (walls.push(args.wall), { result: { cornered: true } }),
        visible: () => true,
        home: () => null,
        now: () => 0,
    });
    await r2.tick();
    assert.deepEqual(walls, [false]);
});

test('at night an idle bot near home walks to the nearest configured bed and sleeps; by day, busy, far or with no beds it does not', async () => {
    const bedWorld = ({
        timeOfDay = 18000,
        active = null,
        home = { x: 0, y: 64, z: 0 },
        at = () => 60000,
        beds,
    } = {}) => {
        const calls = [];
        const w = reflexWorld({ timeOfDay, active });
        w.bot.time.day = 3;
        w.bot.findBlocks = () => (calls.push(['search']), [new Vec3(1, 64, 0)]);
        const reflexes = createReflexes({
            bot: w.bot,
            status: () => active,
            interrupt: () => {},
            invoke: async (tool, args) => (
                calls.push([tool, args]),
                { result: tool === 'sleep' ? { sleeping: true } : true }
            ),
            visible: () => true,
            home: () => home,
            beds: () =>
                beds ?? [
                    { x: 20, y: 64, z: 0 },
                    { x: 10, y: 64, z: 0 },
                ],
            now: at,
        });
        return { reflexes, calls };
    };
    const night = bedWorld();
    await night.reflexes.tick();
    assert.deepEqual(night.calls, [
        ['go_to', { x: 10, y: 64, z: 0, distance: 2 }],
        ['sleep', { x: 10, y: 64, z: 0 }],
    ]);
    assert.match(night.reflexes.takeNotes(), /Went to bed: it is night.*asleep/);
    for (const opts of [
        { timeOfDay: 6000 },
        { active: 'go_to' },
        { home: { x: 500, y: 64, z: 0 } },
        { at: () => 10000 },
        { beds: [] },
    ]) {
        const w = bedWorld(opts);
        await w.reflexes.tick();
        assert.deepEqual(w.calls, [], `${JSON.stringify(opts)}: never searches for other beds`);
    }
});

test('once the model gets a bot out of bed, bedtime leaves it alone until the next night', async () => {
    let t = 60000;
    const calls = [];
    const w = reflexWorld({ timeOfDay: 18000 });
    w.bot.time.day = 3;
    const reflexes = createReflexes({
        bot: w.bot,
        status: () => null,
        interrupt: () => {},
        invoke: async (tool, args) => {
            calls.push(tool);
            if (tool === 'sleep') w.bot.isSleeping = true;
            return { result: { sleeping: true } };
        },
        visible: () => true,
        home: () => ({ x: 0, y: 64, z: 0 }),
        beds: () => [{ x: 1, y: 64, z: 0 }],
        now: () => t,
    });
    await reflexes.tick();
    w.bot.isSleeping = false; // the model got up
    t += 120000;
    await reflexes.tick();
    assert.deepEqual(calls, ['sleep']);
    w.bot.time.day = 4; // the next night
    t += 120000;
    await reflexes.tick();
    assert.deepEqual(calls, ['sleep', 'sleep']);
});

test('bedtime skips a bed another bot is in, and after losing a race tries the other bed within seconds', async () => {
    let t = 60000;
    const calls = [];
    const w = reflexWorld({ timeOfDay: 18000 });
    w.bot.time.day = 3;
    const occupied = new Set(['10,64,0']);
    w.bot.blockAt = v => ({
        name: 'red_bed',
        getProperties: () => ({ occupied: occupied.has(`${v.x},${v.y},${v.z}`) }),
    });
    let raceLost = true,
        active = null;
    const reflexes = createReflexes({
        bot: w.bot,
        // As live: the reflex's own walk and sleep run through the action runner and show as busy.
        status: () => active,
        interrupt: () => {},
        invoke: async (tool, args) => {
            calls.push([tool, args.x]);
            active = tool;
            try {
                if (tool !== 'sleep') return { result: true };
                if (raceLost) {
                    raceLost = false;
                    // Another bot clicked the same bed first.
                    throw new Error('{"error":"bot is not sleeping","cancelled":false}');
                }
                return { result: { sleeping: true } };
            } finally {
                await reflexes.tick(); // a tick lands while the tool runs
                active = null;
            }
        },
        visible: () => true,
        home: () => ({ x: 0, y: 64, z: 0 }),
        beds: () => [
            { x: 10, y: 64, z: 0 },
            { x: 20, y: 64, z: 0 },
        ],
        now: () => t,
    });
    await reflexes.tick();
    assert.deepEqual(
        calls.filter(c => c[0] === 'sleep'),
        [['sleep', 20]],
        'the occupied nearer bed is skipped',
    );
    // Someone else took the free bed first; it frees up, and the retry comes seconds later, not a minute.
    occupied.clear();
    t += 3000;
    await reflexes.tick();
    assert.deepEqual(
        calls.filter(c => c[0] === 'sleep'),
        [
            ['sleep', 20],
            ['sleep', 10],
        ],
    );
});

test('all clear: idle far from home in daylight with no danger for five minutes, and only then', async () => {
    let t = 1_000_000;
    const w = reflexWorld({ timeOfDay: 6000 });
    let active = null;
    const reflexes = createReflexes({
        bot: w.bot,
        status: () => active,
        interrupt: () => {},
        invoke: async () => true,
        visible: () => false,
        home: () => ({ x: 170, y: 160, z: 0 }),
        now: () => t,
    });
    await reflexes.tick();
    assert.equal(reflexes.allClear(), null, 'not before five quiet minutes');
    t += 4 * 60000;
    await reflexes.tick();
    // A pillager in range, even unseen behind stone, resets the clock.
    w.bot.entities[99] = { id: 99, name: 'pillager', position: new Vec3(20, 64, 0) };
    await reflexes.tick();
    delete w.bot.entities[99];
    t += 4 * 60000;
    await reflexes.tick();
    assert.equal(reflexes.allClear(), null);
    t += 2 * 60000;
    await reflexes.tick();
    assert.deepEqual(reflexes.allClear(), { distance: 170, minutes: 6, home: { x: 170, y: 160, z: 0 } });
    // Lost health resets it too.
    w.bot.health = 15;
    await reflexes.tick();
    assert.equal(reflexes.allClear(), null);
    t += 6 * 60000;
    await reflexes.tick();
    assert.ok(reflexes.allClear());
    // Not at night, not near home, and not while the bot is working (a miner far away is not hiding).
    w.bot.time.timeOfDay = 18000;
    assert.equal(reflexes.allClear(), null, 'night');
    w.bot.time.timeOfDay = 6000;
    active = 'mine_tunnel';
    await reflexes.tick();
    active = null;
    t += 3 * 60000;
    await reflexes.tick();
    assert.equal(reflexes.allClear(), null, 'busy three minutes ago');
    w.bot.entity.position = new Vec3(150, 64, 0);
    t += 20 * 60000;
    await reflexes.tick();
    assert.equal(reflexes.allClear(), null, 'within 48 blocks of home, and no mob hurt it');
});

test('all clear at home: said after being hurt, once whatever did it has gone, never while it is still near', async () => {
    let t = 1_000_000;
    const w = reflexWorld({ timeOfDay: 6000 });
    const reflexes = createReflexes({
        bot: w.bot,
        status: () => null,
        interrupt: () => {},
        invoke: async () => true,
        visible: () => false,
        home: () => ({ x: 4, y: 64, z: 0 }),
        now: () => t,
    });
    await reflexes.tick();
    t += 10 * 60000;
    await reflexes.tick();
    assert.equal(reflexes.allClear(), null, 'never hurt: nothing to be clear of');
    // A fall or hunger with no mob about is not something to shelter from.
    w.bot.health = 15;
    await reflexes.tick();
    t += 10 * 60000;
    await reflexes.tick();
    assert.equal(reflexes.allClear(), null, 'hurt with no hostile near');
    // Shot at the gate; the pillager then stands outside, unseen behind the wall, for twenty minutes.
    w.bot.entities[99] = { id: 99, name: 'pillager', position: new Vec3(12, 64, 0) };
    w.bot.health = 8;
    await reflexes.tick();
    for (let i = 0; i < 20; i++) {
        t += 60000;
        await reflexes.tick();
        assert.equal(reflexes.allClear(), null, 'still outside');
    }
    delete w.bot.entities[99];
    t += 4 * 60000;
    await reflexes.tick();
    assert.equal(reflexes.allClear(), null, 'not before five quiet minutes');
    t += 60000;
    await reflexes.tick();
    assert.deepEqual(reflexes.allClear(), { distance: 4, minutes: 5, home: { x: 4, y: 64, z: 0 }, atHome: true });
    w.bot.time.timeOfDay = 18000;
    assert.equal(reflexes.allClear(), null, 'not at night');
    w.bot.time.timeOfDay = 6000;
    t += 40 * 60000;
    await reflexes.tick();
    assert.equal(reflexes.allClear(), null, 'over an hour since it was hurt');
});

test('buried: natural ground over the eyes is dug out after a moment; never a ladder, a build or beside lava', async () => {
    let t = 1000,
        active = 'go_to',
        breaks = true;
    const blocks = new Map([['0,65,0', 'gravel']]);
    const shapes = { stone_slab: [[0, 0.5, 0, 1, 1, 1]], ladder: [[0, 0, 0.8125, 1, 1, 1]] };
    const bot = {
        entity: { position: new Vec3(0.5, 64, 0.5) },
        health: 20,
        food: 20,
        time: { timeOfDay: 6000 },
        entities: {},
        inventory: { items: () => [] },
        on() {},
        off() {},
        blockAt: v => {
            const name = blocks.get(`${v.x},${v.y},${v.z}`) ?? 'air';
            return {
                name,
                boundingBox: name === 'air' ? 'empty' : 'block',
                shapes: name === 'air' ? [] : (shapes[name] ?? [[0, 0, 0, 1, 1, 1]]),
            };
        },
    };
    const calls = [],
        interrupts = [];
    const reflexes = createReflexes({
        bot,
        status: () => active,
        interrupt: reason => interrupts.push(reason),
        invoke: async (tool, args) => {
            calls.push([tool, args]);
            // As live: a false result from the tool comes back as an error.
            if (!breaks) throw new Error('Action failed; inspect the world before retrying.');
            blocks.delete(`${args.x},${args.y},${args.z}`);
            return { result: true };
        },
        visible: () => true,
        now: () => t,
    });
    const tickAfter = async ms => {
        t += ms;
        await reflexes.tick();
    };
    await tickAfter(0);
    assert.deepEqual(calls, [], 'a moment first');
    await tickAfter(800);
    assert.deepEqual(calls, [['break_block', { x: 0, y: 65, z: 0 }]]);
    assert.deepEqual(interrupts, ['Reflex: gravel over your head was suffocating you']);
    assert.match(reflexes.takeNotes(), /Dug out: gravel over your head was suffocating you; done/);

    // mine_tunnel digs itself out: three seconds before the reflex steps in.
    active = 'mine_tunnel';
    blocks.set('0,65,0', 'gravel');
    await tickAfter(5000);
    await tickAfter(1000);
    assert.equal(calls.length, 1);
    await tickAfter(2000);
    assert.equal(calls.length, 2);
    reflexes.takeNotes();

    // A block that will not break is said once and left for a while, not retried every second.
    active = null;
    breaks = false;
    blocks.set('0,65,0', 'stone');
    await tickAfter(5000);
    await tickAfter(800);
    assert.equal(calls.length, 3);
    assert.match(reflexes.takeNotes(), /break_block failed \(Action failed/);
    for (let i = 0; i < 5; i++) await tickAfter(1000);
    assert.equal(calls.length, 3);
    breaks = true;

    // Lava beside it, or a build: left alone, said once.
    blocks.set('0,66,0', 'lava');
    blocks.set('0,65,0', 'gravel');
    for (let i = 0; i < 3; i++) await tickAfter(1000);
    blocks.delete('0,66,0');
    blocks.set('0,65,0', 'oak_planks');
    for (let i = 0; i < 3; i++) await tickAfter(1000);
    assert.equal(calls.length, 3);
    const notes = reflexes.takeNotes();
    assert.match(notes, /Buried: gravel over your head \(lava beside it\)/);
    assert.match(notes, /Buried: oak_planks over your head \(not natural ground\)/);
    assert.equal(notes.match(/Buried:/g).length, 2);

    // Climbing a ladder, or under a top slab while standing on a bottom one: not suffocating.
    blocks.set('0,65,0', 'ladder');
    for (let i = 0; i < 3; i++) await tickAfter(1000);
    blocks.clear();
    blocks.set('0,66,0', 'stone_slab');
    bot.entity.position = new Vec3(0.5, 64.5, 0.5);
    for (let i = 0; i < 3; i++) await tickAfter(1000);
    assert.equal(calls.length, 3);
    assert.equal(reflexes.takeNotes(), null);

    // Off-centre: the eyes' box reaches into the next column, and that block counts too.
    blocks.clear();
    blocks.set('1,65,0', 'sand');
    bot.entity.position = new Vec3(0.8, 64, 0.5);
    await tickAfter(1000);
    await tickAfter(1000);
    assert.deepEqual(calls.at(-1), ['break_block', { x: 1, y: 65, z: 0 }]);
});

test('buried: no fight while waiting out the grace, then the dig-out; a player stop still holds', async () => {
    let t = 1000,
        paused = false;
    const blocks = new Map([['0,65,0', 'gravel']]);
    const w = reflexWorld({ mobs: [['zombie', 4]], items: ['stone_sword'] });
    w.bot.blockAt = v => {
        const name = blocks.get(`${v.x},${v.y},${v.z}`) ?? 'air';
        return {
            name,
            boundingBox: name === 'air' ? 'empty' : 'block',
            shapes: name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]],
        };
    };
    const calls = [];
    const reflexes = createReflexes({
        bot: w.bot,
        status: () => null,
        interrupt: () => {},
        invoke: async (tool, args) => {
            calls.push(tool);
            if (tool === 'break_block') blocks.delete(`${args.x},${args.y},${args.z}`);
            return { result: tool === 'attack' ? { targetDied: true } : true };
        },
        visible: () => true,
        paused: () => paused,
        now: () => t,
    });
    await reflexes.tick();
    assert.deepEqual(calls, [], 'no fight during the grace');
    t += 800;
    await reflexes.tick();
    assert.deepEqual(calls, ['break_block']);
    t += 100;
    await reflexes.tick();
    assert.deepEqual(calls.slice(1, 2), ['equip'], 'dug out, the zombie is fought');

    // A player stop: no reflex at all, digging out included (the tools refuse while paused).
    paused = true;
    calls.length = 0;
    blocks.set('0,65,0', 'gravel');
    for (let i = 0; i < 4; i++) {
        t += 1000;
        await reflexes.tick();
    }
    assert.deepEqual(calls, []);
});

test('bedtime says once a night when a home bed has gone, and still uses a bed that is there', async () => {
    let t = 60000;
    const w = reflexWorld({ timeOfDay: 18000 });
    w.bot.time.day = 3;
    // The bed at 10 was taken away; the one at 20 is still there.
    const blocks = { '10,64,0': 'stone', '20,64,0': 'blue_bed' };
    w.bot.blockAt = v => ({ name: blocks[`${v.x},${v.y},${v.z}`] ?? 'air', getProperties: () => ({}) });
    const calls = [];
    const reflexes = createReflexes({
        bot: w.bot,
        status: () => null,
        interrupt: () => {},
        invoke: async (tool, args) => (calls.push([tool, args.x]), { result: { sleeping: false } }),
        visible: () => true,
        home: () => ({ x: 0, y: 64, z: 0 }),
        beds: () => [
            { x: 10, y: 64, z: 0 },
            { x: 20, y: 64, z: 0 },
        ],
        now: () => t,
    });
    await reflexes.tick();
    assert.deepEqual(
        calls.filter(c => c[0] === 'sleep'),
        [['sleep', 20]],
    );
    const notes = reflexes.takeNotes();
    assert.match(notes, /Bedtime: no bed at the home bed spot 10,64,0 any more \(moved or broken\)/);
    // Both gone: still said, but only once this night.
    blocks['20,64,0'] = 'air';
    for (let i = 0; i < 3; i++) {
        t += 61000;
        await reflexes.tick();
    }
    assert.equal(reflexes.takeNotes(), null, 'once a night');
    // The next night it is said again, with both spots.
    w.bot.time.day = 4;
    t += 61000;
    await reflexes.tick();
    assert.match(reflexes.takeNotes(), /home bed spots 10,64,0 and 20,64,0/);
    assert.equal(calls.filter(c => c[0] === 'sleep').length, 1);
});
