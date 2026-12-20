import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { createLeadAnimalTool, LURES } from '../../src/model/animals.js';
import { interactEntity } from '../../src/skills/survival.js';
import { trimOldToolResults } from '../../src/model/session.js';

// A tiny world: the bot walks one block per tick toward its pathfinder goal; a tempted animal
// walks toward the bot while within 10 blocks and more than 2 blocks away.
function world({ animal = 'sheep', at = new Vec3(10, 64, 0), carry = ['wheat'], follows = true, stuck = false } = {}) {
    let t = 0;
    let goal = null;
    const equipped = [];
    const bot = {
        entity: { position: new Vec3(8, 64, 0) },
        entities: { 7: { id: 7, name: animal, position: at.clone(), height: 1 } },
        inventory: { items: () => carry.map(name => ({ name, count: 3 })) },
        heldItem: null,
        interrupt_code: null,
        async equip(item) {
            equipped.push(item.name);
            bot.heldItem = item;
        },
        lookAt: async () => {},
        async unequip(where) {
            equipped.push(`unequip:${where}`);
            bot.heldItem = null;
        },
        pathfinder: {
            setMovements(m) {
                bot.movements = m;
            },
            setGoal(g) {
                goal = g;
            },
            isMoving: () => goal !== null,
            stop() {},
        },
    };
    const step = (from, to, speed) => {
        const d = to.minus(from);
        const n = d.norm();
        return n <= speed ? to.clone() : from.plus(d.scaled(speed / n));
    };
    const clock = {
        now: () => t,
        sleep: async ms => {
            t += ms;
            if (goal && !stuck) {
                const to = goal.entity ? goal.entity.position : new Vec3(...goal.args);
                bot.entity.position = step(bot.entity.position, to, 0.4);
            }
            const a = bot.entities[7];
            const gap = a.position.distanceTo(bot.entity.position);
            if (follows && gap < 10 && gap > 2 && carry.some(i => LURES[animal]?.includes(i)))
                a.position = step(a.position, bot.entity.position, 0.3);
        },
    };
    const goals = {
        GoalNear: class {
            constructor(...args) {
                this.args = args;
            }
        },
        GoalFollow: class {
            constructor(entity, range) {
                this.entity = entity;
                this.range = range;
            }
        },
    };
    const Movements = class {};
    const tool = createLeadAnimalTool({ pathfinderModule: async () => ({ Movements, goals }), clock });
    return { bot, tool, equipped, clock };
}

test('lead_animal brings a following animal to the target in one action without sprinting or digging', async () => {
    const w = world();
    const result = await w.tool.run({ id: 7, x: -10, y: 64, z: 0 }, { bot: w.bot });
    assert.equal(result.reached, true);
    assert.equal(result.lure, 'wheat');
    assert.ok(result.animalToTarget <= 2.5);
    assert.deepEqual(w.equipped, ['wheat', 'unequip:hand'], 'food is put away so the animal stays in the pen');
    assert.equal(w.bot.movements.allowSprinting, false);
    assert.equal(w.bot.movements.canDig, false);
    assert.deepEqual(w.bot.movements.scafoldingBlocks, []);
});

test('lead_animal picks the right food and refuses animals or items that cannot work', async () => {
    const pig = world({ animal: 'pig', carry: ['wheat', 'carrot'] });
    assert.equal((await pig.tool.run({ id: 7, x: -10, y: 64, z: 0 }, { bot: pig.bot })).lure, 'carrot');
    const noWheat = world({ carry: ['carrot'] });
    await assert.rejects(noWheat.tool.run({ id: 7, x: 0, y: 64, z: 0 }, { bot: noWheat.bot }), /Carry wheat/);
    const w = world({ animal: 'wolf' });
    await assert.rejects(w.tool.run({ id: 7, x: 0, y: 64, z: 0 }, { bot: w.bot }), /cannot be led/);
    const s = world();
    await assert.rejects(
        s.tool.run({ id: 7, x: 0, y: 64, z: 0, item: 'carrot' }, { bot: s.bot }),
        /does not follow carrot/,
    );
    await assert.rejects(s.tool.run({ id: 99, x: 0, y: 64, z: 0 }, { bot: s.bot }), /observe again/);
});

test('an animal that will not follow ends the action with its distance, not a silent loop', async () => {
    const w = world({ follows: false });
    await assert.rejects(
        w.tool.run({ id: 7, x: -40, y: 64, z: 0, seconds: 10 }, { bot: w.bot }),
        /Ran out of time|wandering/,
    );
});

test('the food stays in hand rather than being tossed when the inventory is full', async () => {
    const w = world();
    w.bot.inventory.firstEmptyInventorySlot = () => null;
    await w.tool.run({ id: 7, x: -10, y: 64, z: 0 }, { bot: w.bot });
    assert.deepEqual(w.equipped, ['wheat']);
});

test('a route that never moves ends with a clear error instead of freezing until the deadline', async () => {
    const w = world({ stuck: true });
    await assert.rejects(w.tool.run({ id: 7, x: -40, y: 64, z: 0, seconds: 120 }, { bot: w.bot }), /walkable route/);
});

test('STOP interrupts leading', async () => {
    const w = world();
    w.bot.interrupt_code = 'stop';
    await assert.rejects(w.tool.run({ id: 7, x: -10, y: 64, z: 0 }, { bot: w.bot }), /interrupted/);
});

test('interact_entity walks into reach before feeding, within 32 blocks', async () => {
    const activated = [];
    const approached = [];
    const bot = {
        game: { gameMode: 'survival' },
        modes: { isOn: () => false },
        output: '',
        entity: { id: 1, position: new Vec3(0, 64, 0), eyeHeight: 1.62 },
        world: { getBlock: () => null },
        entities: {
            5: { id: 5, position: new Vec3(10, 64, 0), height: 1 },
            6: { id: 6, position: new Vec3(60, 64, 0), height: 1 },
        },
        interrupt_code: null,
        activateEntity: async e => activated.push(e.id),
    };
    const approach = async (_bot, entity) => {
        approached.push(entity.id);
        bot.entity.position = entity.position.offset(-2, 0, 0);
    };
    await interactEntity(bot, 5, { approach });
    assert.deepEqual(approached, [5]);
    assert.deepEqual(activated, [5]);
    await assert.rejects(interactEntity(bot, 6, { approach }), /more than 32 blocks/);
    await assert.rejects(interactEntity(bot, 9, { approach }), /observe again/);
});

test('old tool results are shortened in whole blocks so the request prefix stays cache-stable', () => {
    const long = 'x'.repeat(2000);
    const history = n =>
        Array.from({ length: n }, (_, i) => [
            { role: 'assistant', content: [{ type: 'toolCall', id: `c${i}` }] },
            { role: 'toolResult', toolCallId: `c${i}`, content: [{ type: 'text', text: `${i}:${long}` }] },
        ]).flat();
    const text = m => m.content[0].text;
    assert.equal(
        trimOldToolResults(history(19)).filter(m => m.role === 'toolResult' && text(m).length < 500).length,
        0,
    );
    const a = trimOldToolResults(history(20));
    const b = trimOldToolResults(history(31));
    const shortA = a.filter(m => m.role === 'toolResult' && text(m).length < 500);
    assert.equal(shortA.length, 12, 'first 12 of 20 trimmed; last 8 kept');
    assert.match(text(shortA[0]), /^0:x+… \[older result shortened/);
    assert.deepEqual(b.slice(0, 40), a.slice(0, 40), 'the trimmed prefix is identical until the next block');
    const original = history(20);
    trimOldToolResults(original);
    assert.equal(text(original[1]).length, long.length + 2, 'the saved history is not modified');
});

test('the default pathfinder loader exposes goals and Movements from the real CommonJS module', async () => {
    const { loadPathfinder } = await import('../../src/model/animals.js');
    const pf = await loadPathfinder();
    for (const goal of ['GoalNear', 'GoalBlock', 'GoalFollow']) assert.equal(typeof pf.goals?.[goal], 'function', goal);
    assert.equal(typeof pf.Movements, 'function');
});
