import { Vec3 } from 'vec3';
import { untilAbort } from '../tools/game/runtime.js';

const abortable = (promise, signal) => (signal ? untilAbort(promise, signal) : promise);

// mineflayer-pathfinder is CommonJS: a dynamic import exposes Movements but not goals as named exports,
// so always take the CommonJS object (default) when present.
export async function loadPathfinder() {
    const module = await import('mineflayer-pathfinder');
    return module.default ?? module;
}

// Food an animal follows when a nearby player holds it.
export const LURES = {
    cow: ['wheat'],
    mooshroom: ['wheat'],
    sheep: ['wheat'],
    goat: ['wheat'],
    pig: ['carrot', 'potato', 'beetroot'],
    chicken: ['wheat_seeds', 'beetroot_seeds', 'melon_seeds', 'pumpkin_seeds', 'torchflower_seeds'],
    rabbit: ['carrot', 'golden_carrot', 'dandelion'],
    llama: ['hay_block'],
    camel: ['cactus'],
    turtle: ['seagrass'],
    armadillo: ['spider_eye'],
};
const FOLLOW = 3; // close enough to keep walking
const LAG = 5; // pause and let it catch up
const LOST = 10; // tempted animals lose interest beyond this
const ARRIVED = 2.5;
const OVERSHOOT = 2;
const AT_SPOT = 2.1; // GoalNear(range 1) on a rounded cell can finish up to ~2 blocks from the exact point

/**
 * Lead one animal to a spot in a single action: hold its food, walk in short stretches, pause while it
 * catches up and go back for it if it wanders. Replaces a model decision after every few blocks.
 */
export function createLeadAnimalTool({
    pathfinderModule = loadPathfinder,
    pollMs = 100,
    clock = { now: () => Date.now(), sleep: ms => new Promise(resolve => setTimeout(resolve, ms)) },
} = {}) {
    return {
        name: 'lead_animal',
        description:
            'Lead one animal (cow, sheep, goat, pig, chicken, rabbit, llama, camel, turtle, armadillo) to x,y,z by holding its food: walks in short stretches, waits while it catches up and goes back if it wanders. Picks a food you carry unless item is given. Ends when the animal is within 2.5 blocks of the target, with the food put away; you finish a couple of blocks past the target, so aim just inside an open pen gate, then step out and close the gate. Never sprints, digs or places blocks.',
        properties: {
            id: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
            x: { type: 'integer', minimum: -30000000, maximum: 30000000 },
            y: { type: 'integer', minimum: -64, maximum: 320 },
            z: { type: 'integer', minimum: -30000000, maximum: 30000000 },
            item: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[a-z0-9_]+$' },
            seconds: { type: 'integer', minimum: 10, maximum: 290 },
        },
        required: ['id', 'x', 'y', 'z'],
        body: true,
        async run({ id, x, y, z, item, seconds = 120 }, { bot, signal }) {
            const stop = () => {
                if (signal?.aborted || bot.interrupt_code) throw new Error('Leading interrupted');
            };
            const animal = () => bot.entities?.[id];
            const first = animal();
            if (!first?.position) throw new Error('No entity with that id is loaded; observe again for a current id.');
            const lures = LURES[first.name];
            if (!lures) throw new Error(`${first.name ?? 'That entity'} cannot be led with food.`);
            const carried = name => bot.inventory.items().find(i => i.name === name && i.count > 0);
            const food = item ? (lures.includes(item) ? carried(item) : null) : lures.map(carried).find(Boolean);
            if (!food)
                throw new Error(
                    item && !lures.includes(item)
                        ? `${first.name} does not follow ${item}; use ${lures.join(', ')}.`
                        : `Carry ${lures.join(' or ')} to lead a ${first.name}.`,
                );
            if (bot.heldItem?.name !== food.name) await abortable(bot.equip(food, 'hand'), signal);
            stop();
            const { Movements, goals } = await abortable(pathfinderModule(), signal);
            const movements = new Movements(bot);
            movements.canDig = false;
            movements.allowSprinting = false;
            movements.allowParkour = false;
            movements.allow1by1towers = false;
            movements.scafoldingBlocks = [];
            bot.pathfinder.setMovements(movements);
            const target = new Vec3(x, y, z);
            const started = clock.now();
            const deadline = started + seconds * 1000;
            let walking = null,
                returns = 0,
                waitingSince = null,
                beyond = null,
                goalSetAt = started,
                lastMoveAt = started,
                lastPos = bot.entity.position.clone();
            // A tempted animal stops about two blocks short of the player, so aim a little past the target on the
            // line from the animal through it (e.g. through the gate into the pen); the animal then ends up on it.
            const aimPast = () => {
                const along = target.minus(animal().position);
                along.y = 0;
                const length = along.norm();
                return length > 0.5 ? target.plus(along.scaled(OVERSHOOT / length)) : target;
            };
            const walk = (goal, again = false) => {
                if (walking === goal && !again) return;
                // The no-movement clock restarts when a different walk starts, never for a pause or a re-aim.
                if (goal && goal !== walking) lastMoveAt = clock.now();
                if (goal === 'target') {
                    beyond = aimPast();
                    bot.pathfinder.setGoal(new goals.GoalNear(Math.round(beyond.x), y, Math.round(beyond.z), 1));
                } else if (goal === 'animal') bot.pathfinder.setGoal(new goals.GoalFollow(animal(), FOLLOW), true);
                else bot.pathfinder.setGoal(null);
                walking = goal;
                goalSetAt = clock.now();
            };
            const facts = reached => {
                const a = animal()?.position;
                return {
                    led: first.name,
                    reached,
                    lure: food.name,
                    animalAt: a ? { x: Math.round(a.x), y: Math.round(a.y), z: Math.round(a.z) } : null,
                    animalToTarget: a ? Math.round(a.distanceTo(target) * 10) / 10 : null,
                    seconds: Math.round((clock.now() - started) / 1000),
                };
            };
            try {
                for (;;) {
                    stop();
                    const a = animal();
                    if (!a?.position || a.isValid === false) throw new Error(`Lost sight of the ${first.name}.`);
                    if (a.position.distanceTo(target) <= ARRIVED) return facts(true);
                    if (clock.now() > deadline) {
                        const result = facts(false);
                        throw new Error(
                            `Ran out of time leading the ${first.name}; it is ${result.animalToTarget} blocks from the target.`,
                        );
                    }
                    if (bot.entity.position.distanceTo(lastPos) > 0.5) {
                        lastPos = bot.entity.position.clone();
                        lastMoveAt = clock.now();
                    } else if (walking && clock.now() - lastMoveAt > 15000) {
                        const result = facts(false);
                        throw new Error(
                            `Could not find a walkable route while leading the ${first.name}; it is ${result.animalToTarget} blocks from the target.`,
                        );
                    }
                    // The pathfinder drops a goal it reached or could not path to; aim again rather than freeze.
                    if (walking === 'target' && !bot.pathfinder.isMoving?.() && clock.now() - goalSetAt > 1000)
                        walk('target', true);
                    const gap = bot.entity.position.distanceTo(a.position);
                    if (gap > LOST) {
                        // Too far to stay tempted: walk back to it.
                        if (walking !== 'animal' && ++returns > 4)
                            throw new Error(
                                `The ${first.name} keeps wandering off; try again from closer or with a pen nearer.`,
                            );
                        walk('animal');
                        waitingSince = null;
                    } else if (gap > LAG || (walking === 'animal' && gap > FOLLOW)) {
                        // Let it catch up; a walking player outpaces most animals.
                        if (walking !== 'animal') walk(null);
                        waitingSince ??= clock.now();
                        if (clock.now() - waitingSince > 6000) walk('animal');
                        await bot.lookAt?.(a.position.offset(0, a.height ?? 1, 0)).catch?.(() => {});
                    } else {
                        waitingSince = null;
                        if (!beyond || bot.entity.position.distanceTo(beyond) > AT_SPOT) walk('target');
                        else walk(null); // Past the target: hold still so it comes the last few blocks.
                    }
                    await abortable(clock.sleep(pollMs), signal);
                }
            } finally {
                try {
                    if (!signal?.aborted) bot.pathfinder.setGoal(null);
                } finally {
                    bot.pathfinder.stop?.();
                }
                // Put the food away so the animal does not follow you back out of the pen.
                // Skip after a cancel (mutations are refused) and when unequipping would toss the food on the ground.
                if (!signal?.aborted && !bot.interrupt_code && bot.inventory.firstEmptyInventorySlot?.() !== null) {
                    try {
                        await bot.unequip?.('hand');
                    } catch {
                        // Holding the food is harmless; the result already reports the animal's position.
                    }
                }
            }
        },
    };
}
