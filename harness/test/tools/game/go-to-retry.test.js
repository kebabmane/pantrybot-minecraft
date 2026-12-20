import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { fakeWorld, resultOf } from './fake-world.js';
import { createGameTools } from '../../../src/tools/game-tools.js';
import { avoidStep, avoidedStep, guardBuiltBlocks } from '../../../src/tools/game/guards.js';
import { nextStep } from '../../../src/tools/game/movement.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));

// A bot whose first walk jumps in place in front of a step, and whose second walk arrives.
function jumper({ secondAlsoStuck = false, sheepOnStep = false } = {}) {
    const b = fakeWorld({ start: [0.5, 64, 0.5], ground: (_x, y) => (y < 64 ? 'stone' : 'air') });
    const listeners = {};
    if (sheepOnStep) b.entities = { 7: { id: 7, name: 'sheep', position: new Vec3(1.5, 65, 0.5) } };
    b.on = (ev, fn) => (listeners[ev] ??= []).push(fn);
    b.removeListener = (ev, fn) => (listeners[ev] = (listeners[ev] ?? []).filter(f => f !== fn));
    let stopped = false;
    b.pathfinder.stop = () => (stopped = true);
    b.pathfinder.setGoal = () => {};
    const walks = [];
    const goToPosition = async (bot, x, y, z) => {
        const mv = { exclusionAreasStep: [], blocksCantBreak: new Set() };
        guardBuiltBlocks(bot, mv);
        walks.push(mv);
        if (walks.length === 1 || secondAlsoStuck) {
            for (const fn of listeners.path_update ?? [])
                fn({ path: [new Vec3(0, 64, 0), new Vec3(1, 65, 0), new Vec3(2, 65, 0)] });
            stopped = false;
            for (let i = 0; !stopped && i < 100; i++) {
                bot.entity.position = new Vec3(0.5, 64 + (i % 2 ? 0.6 : 0), 0.5);
                await sleep(100);
            }
            bot.entity.position = new Vec3(0.5, 64, 0.5);
            return false;
        }
        bot.entity.position = new Vec3(x + 0.5, y, z + 0.5);
        return true;
    };
    const tools = createGameTools({
        bot: b,
        perception: { isBlockVisible: () => true, isEntityVisible: () => true },
        skills: { goToPosition },
        observe: async () => ({ state: {}, frame: null }),
    });
    const go = args => tools.find(t => t.name === 'go_to').execute('id', args, new AbortController().signal);
    return { b, go, walks };
}

test('nextStep finds the step after the one the bot stands on', () => {
    const bot = { entity: { position: new Vec3(0.5, 64, 0.5) } };
    const path = [new Vec3(0.5, 64, 0.5), new Vec3(1.5, 65, 0.5), new Vec3(2.5, 65, 0.5)];
    assert.deepEqual(nextStep(bot, path), { x: 1, y: 65, z: 0 });
    // The pathfinder already dropped the node the bot stands on.
    assert.deepEqual(nextStep(bot, path.slice(1)), { x: 1, y: 65, z: 0 });
    assert.equal(nextStep(bot, []), null);
    // Mid-jump, a block above its own cell, the bot is still on its own step.
    const jumping = { entity: { position: new Vec3(0.5, 65.1, 0.5) } };
    assert.deepEqual(nextStep(jumping, path), { x: 1, y: 65, z: 0 });
});

test('an avoided step is a wall to the pathfinder until it expires', () => {
    const bot = {};
    const mv = { exclusionAreasStep: [], blocksCantBreak: new Set() };
    guardBuiltBlocks(bot, mv);
    guardBuiltBlocks(bot, mv);
    assert.equal(mv.exclusionAreasStep.length, 1, 'added once per movements object');
    const cost = pos => mv.exclusionAreasStep[0]({ position: pos });
    assert.equal(cost({ x: 1, y: 65, z: 0 }), 0);
    avoidStep(bot, { x: 1, y: 65, z: 0 });
    assert.equal(cost({ x: 1, y: 65, z: 0 }), Infinity);
    assert.equal(cost({ x: 2, y: 65, z: 0 }), 0);
    assert.equal(avoidedStep(bot, { x: 1, y: 65, z: 0 }, Date.now() + 21 * 60000), false, 'expired');
    assert.equal(bot.pi_avoidSteps.size, 0);
});

test('go_to walls off a step it keeps jumping at and finds another way', async () => {
    const { go, walks } = jumper();
    const r = resultOf(await go({ x: 4, y: 64, z: 0, distance: 1 }));
    assert.equal(r.reached, true);
    assert.equal(walks.length, 2);
    assert.deepEqual({ x: r.reroutedAround.x, y: r.reroutedAround.y, z: r.reroutedAround.z }, { x: 1, y: 65, z: 0 });
    assert.equal(walks[1].exclusionAreasStep[0]({ position: { x: 1, y: 65, z: 0 } }), Infinity);
});

test('go_to retries only once, then reports the step it avoided', async () => {
    const { go, walks } = jumper({ secondAlsoStuck: true });
    const r = JSON.parse((await go({ x: 4, y: 64, z: 0, distance: 1 })).content[0].text);
    assert.equal(walks.length, 2);
    assert.match(r.error, /jumping in place.*A route avoiding the step at 1,65,0 also got stuck/);
});

test('go_to does not wall off a step that a mob was standing on', async () => {
    const { b, go, walks } = jumper({ sheepOnStep: true });
    const r = JSON.parse((await go({ x: 4, y: 64, z: 0, distance: 1 })).content[0].text);
    assert.equal(walks.length, 1);
    assert.match(r.error, /jumping in place/);
    assert.equal(b.pi_avoidSteps, undefined);
});
