import { Vec3 } from 'vec3';
import { loadPathfinder } from './animals.js';
import { settleInventory, untilAbort } from '../tools/game/runtime.js';

// Each configured cell is an explicit authorization; never infer ownership from nearby wheat.
export function validateApprovedWheat(value) {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > 8)
        throw new Error('approvedWheat must contain at most eight exact crop cells');
    const seen = new Set();
    return value.map(p => {
        if (!p || Object.keys(p).sort().join(',') !== 'x,y,z' || ![p.x, p.y, p.z].every(Number.isSafeInteger))
            throw new Error('approvedWheat entries must be exact integer x,y,z crop cells');
        const key = `${p.x},${p.y},${p.z}`;
        if (seen.has(key)) throw new Error('approvedWheat has duplicate crop cells');
        seen.add(key);
        return { x: p.x, y: p.y, z: p.z };
    });
}

// Any farm may be harvested; the configured home cells are only watched for ripeness.
export function createWheatHarvestTool({ visible, pathfinderModule = loadPathfinder }) {
    const checkStop = (bot, signal) => {
        if (bot.interrupt_code || signal?.aborted)
            throw new Error('Wheat harvest interrupted; no further changes made');
    };
    const interruptible = (promise, signal) => (signal ? untilAbort(promise, signal) : promise);
    const waitForBlock = async (bot, pos, predicate, signal) => {
        for (let i = 0; i < 30; i++) {
            checkStop(bot, signal);
            const block = bot.blockAt(pos);
            if (predicate(block)) return block;
            await interruptible(new Promise(resolve => setTimeout(resolve, 50)), signal);
        }
        return bot.blockAt(pos);
    };
    const wheatCount = bot =>
        bot.inventory
            .items()
            .filter(i => i.name === 'wheat')
            .reduce((n, i) => n + i.count, 0);
    async function collectAfterReplant(bot, pos, before, signal) {
        // Native dig completion precedes item spawn/pickup. Replant before moving,
        // then give the item entity a short opportunity to appear.
        if (wheatCount(bot) > before) return;
        await interruptible(new Promise(resolve => setTimeout(resolve, 600)), signal);
        checkStop(bot, signal);
        if (wheatCount(bot) > before) return;
        const { Movements, goals } = await interruptible(pathfinderModule(), signal);
        checkStop(bot, signal);
        const movements = new Movements(bot);
        movements.canDig = false;
        movements.scafoldingBlocks = [];
        movements.allow1by1towers = false;
        movements.allowParkour = false;
        movements.canOpenDoors = false;
        movements.allowSprinting = false;
        // Walking across farmland does not trample it in Java Edition; landing on it does. Allow level
        // steps onto farmland (drops often land mid-field) but refuse any move that jumps up or drops
        // onto it. Some native moves can also carry toPlace without a scaffolding item; reject those too.
        const onFarmland = move => bot.blockAt(new Vec3(move.x, move.y - 1, move.z))?.name === 'farmland';
        const getNeighbors = movements.getNeighbors.bind(movements);
        // Diagonals onto farmland too: the walk-jump fallback can hop if a corner clips the straight walk.
        const risky = (node, move) => move.y !== node.y || (move.x !== node.x && move.z !== node.z);
        movements.getNeighbors = node =>
            getNeighbors(node).filter(move => move.toPlace.length === 0 && !(risky(node, move) && onFarmland(move)));
        bot.pathfinder.setMovements(movements);
        let timer,
            route = 'pathfinder did not finish';
        try {
            const deadline = new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('Safe wheat pickup approach timed out')), 8000);
            });
            // Stand in the crop cell itself (the drop lands there); fall back to a neighbouring tile.
            try {
                await interruptible(
                    Promise.race([bot.pathfinder.goto(new goals.GoalBlock(pos.x, pos.y, pos.z)), deadline]),
                    signal,
                );
            } catch (error) {
                if (signal?.aborted || bot.interrupt_code || /timed out/.test(error?.message)) throw error;
                route = `crop cell: ${String(error?.message ?? error).slice(0, 80)}`;
                checkStop(bot, signal);
                await interruptible(
                    Promise.race([bot.pathfinder.goto(new goals.GoalNear(pos.x, pos.y, pos.z, 1)), deadline]),
                    signal,
                );
            }
            route = 'reached';
        } catch (error) {
            if (signal?.aborted || bot.interrupt_code) throw error;
            route = `${route === 'pathfinder did not finish' ? 'route' : `${route}; neighbour`}: ${String(error?.message ?? error).slice(0, 80)}`;
        } finally {
            clearTimeout(timer);
            try {
                if (!signal?.aborted) bot.pathfinder.setGoal(null);
            } finally {
                bot.pathfinder.stop();
            }
        }
        checkStop(bot, signal);
        await interruptible(settleInventory(bot, { quietMs: 250, maxMs: 1500 }), signal);
        if (wheatCount(bot) > before) return route;
        // Live, the pathfinder often refused this short trip from inside a field (the bot never moved).
        // Walk straight at the dropped item instead: no jumping, no sprinting, and stop at any ledge.
        const walked = await walkToDrop(bot, pos, before, signal);
        return `${route}; direct walk: ${walked}`;
    }
    // Hazards the direct walk must never step into or stand on.
    const HAZARD = /water|lava|cactus|magma|fire|snow|sweet_berry/;
    const flat = v => new Vec3(v.x, 0, v.z);
    // Margin for a stalled tick or two: the bot only falls once its centre is 0.3 past an edge.
    const LOOK_AHEAD = 0.9;
    async function walkToDrop(bot, pos, before, signal) {
        const centre = pos.offset(0.5, 0, 0.5);
        const drop = Object.values(bot.entities ?? {})
            .filter(
                e =>
                    e?.name === 'item' &&
                    e.position &&
                    e.position.distanceTo(centre) <= 2.5 &&
                    e.getDroppedItem?.()?.name === 'wheat',
            )
            .sort((a, b) => a.position.distanceTo(centre) - b.position.distanceTo(centre))[0];
        if (!drop) return 'no dropped wheat seen';
        const start = bot.entity.position.clone();
        // Only on the same level: a drop below means a ledge, and landing on farmland tramples it.
        if (Math.abs(drop.position.y - start.y) > 0.25) return 'drop is not on your level';
        const limit = flat(drop.position).distanceTo(flat(start)) + 0.5;
        // Check the ground just ahead before every step: solid support at the same height, nothing hazardous.
        const safeAhead = () => {
            const here = bot.entity.position;
            const toward = flat(drop.position).minus(flat(here));
            const length = toward.norm();
            if (length < 0.05) return true;
            const ahead = here.plus(toward.scaled(Math.min(LOOK_AHEAD, length) / length));
            const supportY = Math.floor(here.y - 0.07);
            const support = bot.blockAt(new Vec3(Math.floor(ahead.x), supportY, Math.floor(ahead.z)));
            const feet = bot.blockAt(new Vec3(Math.floor(ahead.x), supportY + 1, Math.floor(ahead.z)));
            return (
                support?.boundingBox === 'block' &&
                !HAZARD.test(support.name) &&
                feet?.boundingBox !== 'block' &&
                !HAZARD.test(feet?.name ?? '')
            );
        };
        const until = Date.now() + 2500;
        let outcome = 'not collected';
        try {
            bot.setControlState('sprint', false);
            bot.setControlState('jump', false);
            while (Date.now() < until && wheatCount(bot) <= before) {
                checkStop(bot, signal);
                if (drop.isValid === false || flat(bot.entity.position).distanceTo(flat(drop.position)) < 0.5) break;
                if (flat(bot.entity.position).distanceTo(flat(start)) > limit) {
                    outcome = 'stopped: walked past the drop';
                    break;
                }
                if (!safeAhead()) {
                    outcome = 'stopped before an edge or hazard';
                    break;
                }
                // Re-aim each step so a small error never becomes a long straight walk.
                await interruptible(bot.lookAt(drop.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0), true), signal);
                bot.setControlState('forward', true);
                await interruptible(new Promise(resolve => setTimeout(resolve, 50)), signal);
            }
        } finally {
            // After a cancel the runner's stop releases every control; the guarded bot refuses changes then.
            if (!signal?.aborted && !bot.interrupt_code) bot.setControlState('forward', false);
        }
        await interruptible(settleInventory(bot, { quietMs: 250, maxMs: 1000 }), signal);
        return wheatCount(bot) > before ? 'collected' : outcome;
    }
    return {
        name: 'harvest_wheat',
        description:
            'Harvest one mature wheat crop on farmland, in any farm, and immediately replant it. Walk within reach first. Inventory wheat gain is separately observed, not assumed. If a drop remains, collect it safely before reporting food acquired.',
        properties: { x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' } },
        required: ['x', 'y', 'z'],
        body: true,
        async run({ x, y, z }, { bot, signal }) {
            const pos = new Vec3(x, y, z);
            checkStop(bot, signal);
            const crop = bot.blockAt(pos);
            if (
                crop?.name !== 'wheat' ||
                ![7, '7'].includes(crop.getProperties?.().age) ||
                crop.position?.x !== x ||
                crop.position?.y !== y ||
                crop.position?.z !== z
            )
                throw new Error('No mature wheat at that cell');
            const farmland = bot.blockAt(pos.offset(0, -1, 0));
            if (farmland?.name !== 'farmland') throw new Error('Wheat must grow over farmland to harvest and replant');
            if (bot.entity.position.distanceTo(crop.position) > 4.5 || !visible(bot, crop, 4.5))
                throw new Error('Mature wheat is not visible within reach');
            let seeds = bot.inventory.items().find(i => i.name === 'wheat_seeds' && i.count > 0);
            if (!seeds) throw new Error('No wheat seeds available for immediate replant');
            checkStop(bot, signal);
            const wheatBefore = wheatCount(bot);
            await interruptible(bot.dig(crop, true), signal);
            checkStop(bot, signal);
            // Re-observe after digging: do not overwrite a crop/block another actor placed.
            const empty = await waitForBlock(bot, pos, b => b?.name === 'air', signal);
            const support = bot.blockAt(pos.offset(0, -1, 0));
            if (empty?.name !== 'air' || support?.name !== 'farmland')
                throw new Error('Wheat harvested but cell changed; replant withheld');
            seeds = bot.inventory.items().find(i => i.name === 'wheat_seeds' && i.count > 0);
            if (!seeds) throw new Error('Wheat harvested but no seeds remain for replant');
            await interruptible(bot.equip(seeds, 'hand'), signal);
            checkStop(bot, signal);
            await interruptible(bot.placeBlock(support, new Vec3(0, 1, 0)), signal);
            const planted = await waitForBlock(
                bot,
                pos,
                b => b?.name === 'wheat' && [0, '0'].includes(b.getProperties?.().age),
                signal,
            );
            if (planted?.name !== 'wheat' || ![0, '0'].includes(planted.getProperties?.().age))
                throw new Error('Wheat harvested but replant not observed');
            checkStop(bot, signal);
            const pickup = await collectAfterReplant(bot, pos, wheatBefore, signal);
            checkStop(bot, signal);
            const wheatCollected = Math.max(0, wheatCount(bot) - wheatBefore);
            if (!wheatCollected)
                throw new Error(
                    `Wheat harvested and replanted, but no wheat collected (${pickup ?? 'no pickup attempt'}); check nearby drops safely`,
                );
            return {
                harvested: { x, y, z },
                replanted: true,
                wheatCollected,
            };
        },
    };
}
