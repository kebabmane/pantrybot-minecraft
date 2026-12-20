import { abortError, failWith } from './failures.js';
import { NATURAL_TERRAIN, SAFE_DROP, openDropBelow, suffocatingCells } from './guards.js';
import { isHostileName } from './hostiles.js';
import { untilAbort } from './runtime.js';
import { choice, coords, integer } from './schema.js';

const DIRV = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] };
const PICKS = [
    'netherite_pickaxe',
    'diamond_pickaxe',
    'iron_pickaxe',
    'stone_pickaxe',
    'golden_pickaxe',
    'wooden_pickaxe',
];
const PICK_TIER = { netherite: 4, diamond: 3, iron: 2, stone: 1, golden: 0, wooden: 0 };
const ORE = /^(?:deepslate_)?(iron|coal|copper|gold|redstone|lapis|diamond|emerald)_ore$/;
const ORE_TIER = { coal: 0, copper: 1, iron: 1, lapis: 1, gold: 2, redstone: 2, diamond: 2, emerald: 2 };
// Where each ore is most common in the overworld (Java 1.18+ generation). Facts for the model, not rules.
export const ORE_HEIGHTS =
    'Ore heights: iron is most common near y 16 (from about y -24 to 56) and scarce between y 72 and mountain peaks; copper near y 48; coal near y 96; lapis near y 0; gold near y -16; redstone and diamond near y -58. Below y 0 the stone is deepslate, slower to dig. Stone pickaxes mine iron, copper and lapis; gold, redstone and diamond need iron.';
// Iron generates mostly below this height; a tunnel above it is unlikely to find any.
const IRON_TOP = 56;
// Pickaxe uses kept back beyond one per block of depth, for the climb home.
const CLIMB_MARGIN = 12;
const AIR_OR_WATER = /^(air|cave_air|void_air|water)$/;
const FILLERS = ['cobblestone', 'cobbled_deepslate', 'dirt', 'netherrack'];
// Natural-looking blocks a tunnel must still never take: farm ground and paths, crops, and ice (melts into water).
const KEEP = /^(farmland|dirt_path|sugar_cane|ice|packed_ice|blue_ice|frosted_ice)$/;
// Cobblestone underground is usually the bot's own seal, a dungeon or a mineshaft: fine to dig away from home.
const MINE_OK = /^(cobblestone|cobbled_deepslate|mossy_cobblestone)$/;
// When the inventory fills, drop surplus common blocks (keeping some filler) rather than stopping.
const JUNK = {
    dirt: 0,
    gravel: 0,
    andesite: 0,
    diorite: 0,
    granite: 0,
    tuff: 0,
    calcite: 0,
    cobbled_deepslate: 16,
    cobblestone: 64,
};
// Branch mining turns right between parallel tunnels, 3 blocks apart.
const RIGHT = { north: 'east', east: 'south', south: 'west', west: 'north' };
const OPPOSITE = { north: 'south', south: 'north', east: 'west', west: 'east' };
// No digging this close (horizontally) to home, the farm or the shared chests.
const HOME_CLEARANCE = 16;
const FALLING = /^(gravel|sand|red_sand|suspicious_sand|suspicious_gravel|.*_concrete_powder)$/;
const EMPTY = /^(air|cave_air|void_air)$/;
const LIQUID = /^(water|lava|flowing_water|flowing_lava|bubble_column|kelp|kelp_plant|seagrass|tall_seagrass)$/;
const LIGHT = /^(?:.*torch|.*lantern|glowstone|campfire|soul_campfire|shroomlight|.*froglight|end_rod|jack_o_lantern)$/;
const CROP =
    /^(farmland|wheat|carrots|potatoes|beetroots|melon_stem|pumpkin_stem|attached_melon_stem|attached_pumpkin_stem|sweet_berry_bush|torchflower_crop|pitcher_crop|cocoa)$/;
const NEIGHBOURS = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
];

export function createMining(ctx) {
    const {
        add,
        at,
        body,
        invCount,
        pathfinderModule,
        perception,
        pickupDrops,
        placeOne,
        replaceable,
        sleepAbortable,
        withDeadline,
    } = ctx;
    const tally = (m, k, n = 1) => {
        m[k] = (m[k] ?? 0) + n;
    };
    const counts = active => {
        const m = {};
        for (const it of active.inventory?.items?.() ?? []) tally(m, it.name, it.count);
        return m;
    };
    const delta = (before, after) =>
        Object.fromEntries(
            Object.entries(after)
                .filter(([k, n]) => n > (before[k] ?? 0))
                .map(([k, n]) => [k, n - (before[k] ?? 0)]),
        );
    const isLiquid = b => Boolean(b && (LIQUID.test(b.name) || b.getProperties?.()?.waterlogged === true));
    // Open for walking: air, or something without a collision box that is not a liquid (torch, grass, lichen).
    const clear = b => Boolean(b && (EMPTY.test(b.name) || (b.boundingBox === 'empty' && !isLiquid(b))));
    const xyz = c => ({ x: c.x, y: c.y, z: c.z });
    const feet = active => {
        const p = active.entity.position;
        return { x: Math.floor(p.x), y: Math.floor(p.y + 0.01), z: Math.floor(p.z) };
    };
    // Nothing solid above the head, up to the build limit.
    const underSky = (active, f) => {
        for (let y = f.y + 2; y < 320; y++) {
            const b = at(active, f.x, y, f.z);
            if (!b) return y > f.y + 2;
            if (b.boundingBox === 'block') return false;
        }
        return true;
    };
    const hostileNear = (active, r) => {
        const me = active.entity.position;
        const sees = perception?.isEntityVisible ? e => perception.isEntityVisible(active, e, r) : () => true;
        return Object.values(active.entities ?? {}).find(
            e =>
                e &&
                e !== active.entity &&
                e.isValid !== false &&
                e.position &&
                !e.username &&
                isHostileName(active, e.name) &&
                e.position.distanceTo(me) <= r &&
                sees(e),
        );
    };
    const noDigMovements = (active, Movements) => {
        try {
            const mv = new Movements(active);
            mv.canDig = false;
            mv.allow1by1towers = false;
            mv.scafoldingBlocks = [];
            active.pathfinder.setMovements(mv);
        } catch {}
    };
    const stopPath = active => {
        try {
            active.pathfinder.setGoal(null);
        } catch {}
    };

    add(
        'mine_tunnel',
        'Mine safely underground and collect ore. If your feet are above target_y (default 16), first digs a 1-wide, 3-high staircase in `direction` (one forward, one down per step) down to target_y, then a 1-wide, 2-high tunnel `length` blocks (default 16, max 32) forward. rounds (1-6, default 1) branch-mines: after each tunnel it side-steps 3 blocks to the right and tunnels back, for up to ~9 minutes. Mines iron, coal, copper, gold, redstone, lapis, diamond and emerald ore (and deepslate variants) exposed beside, above or below the tunnel, with a pickaxe that can harvest it, and picks up the drops; places a torch every `torch_every` blocks (default 8) if you carry torches. Never breaks a block touching lava or water: it seals any opening with cobblestone/cobbled_deepslate/dirt/netherrack if carried and stops. Never digs under you, never steps off a drop of more than 3, re-digs falling gravel and sand and waits for it to land before stepping in, digs out anything that falls into your own space, and stops at built blocks (planks, rails...), farmland and ice; cobblestone is dug only away from home. Never starts within 16 blocks of home, the farm or the shared chests. Stops early when health <= 10, food <= 6, a hostile is within 6 blocks, the pickaxe is about to break (or is nearly worn and you are about to go deep without a spare, or your only pickaxe has just enough uses left to climb back out), the inventory is full even after dropping surplus dirt, gravel and stone (it keeps 64 cobblestone), or after ~4 minutes (~9 with rounds); `stoppedBecause` says which. ' +
            ORE_HEIGHTS,
        {
            direction: choice(Object.keys(DIRV)),
            length: integer(1, 32),
            target_y: integer(-64, 319),
            torch_every: integer(4, 16),
            rounds: integer(1, 6),
        },
        async (a, { bot: active, signal }) => {
            let heading = a.direction,
                [dx, dz] = DIRV[heading];
            const length = a.length ?? 16,
                targetY = a.target_y ?? 16,
                torchEvery = a.torch_every ?? 8,
                rounds = a.rounds ?? 1,
                limitMs = rounds > 1 ? 540000 : 240000;
            // Branch mining: tunnel `length`, side-step 3 blocks to the right, tunnel back, and so on.
            let phase = 'tunnel',
                segLeft = length,
                roundsDone = 0,
                tunnelHeading = heading;
            // Always step to the same side, so every tunnel is new ground.
            const side = RIGHT[a.direction];
            const { Movements, goals } = await pathfinderModule();
            const started = Date.now(),
                before = counts(active),
                oresMined = {},
                hazards = [],
                skipped = [],
                tossed = {};
            let dug = 0,
                stairs = 0,
                steps = 0,
                torchesPlaced = 0,
                redigs = 0,
                connectors = 0,
                descendedTo = null,
                stoppedBecause = null,
                detail = null,
                prevTunnelY = null;
            const cancelled = () => signal?.reason ?? abortError('mine_tunnel cancelled');
            const onAbort = () => stopPath(active);
            signal?.addEventListener('abort', onAbort, { once: true });
            const stop = (why, more) => {
                stoppedBecause = why;
                detail = more ?? null;
            };
            // Uses left before a tool breaks (Infinity when unknown).
            const usesLeft = it => {
                const max = it?.maxDurability ?? active.registry?.items?.[it?.type]?.maxDurability;
                const used = Number.isFinite(it?.durabilityUsed) ? it.durabilityUsed : 0;
                return Number.isFinite(max) && max > 0 ? max - used : Infinity;
            };
            const picks = () =>
                (active.inventory?.items?.() ?? [])
                    .filter(i => PICKS.includes(i.name) && usesLeft(i) > 2)
                    .sort((p, q) => PICKS.indexOf(p.name) - PICKS.indexOf(q.name));
            const pick = () => picks()[0] ?? null;
            // Depth is measured from where the bot last went in from open sky, across calls.
            const startY = feet(active).y;
            if (underSky(active, feet(active))) active.pi_mineEntryY = startY;
            const entryY = Math.max(startY, active.pi_mineEntryY ?? startY);
            const climbReserve = y => (entryY > y ? entryY - y + CLIMB_MARGIN : 0);
            const picksWorn = () =>
                (active.inventory?.items?.() ?? []).some(i => PICKS.includes(i.name) && usesLeft(i) <= 2);
            // Drop surplus common blocks to make room; true when a slot was freed.
            const makeRoom = async () => {
                let freed = false;
                for (const [name, keep] of Object.entries(JUNK)) {
                    const extra = invCount(active, name) - keep;
                    const item = (active.inventory?.items?.() ?? []).find(i => i.name === name);
                    if (extra > 0 && item && typeof active.toss === 'function') {
                        // Throw back along the tunnel, not ahead where the bot would pick it straight up again.
                        const at0 = active.entity?.position;
                        if (at0 && typeof active.lookAt === 'function' && !freed)
                            await untilAbort(active.lookAt(at0.offset(-dx * 4, 1.2, -dz * 4), true), signal);
                        await untilAbort(active.toss(item.type, null, Math.min(extra, item.count)), signal);
                        tossed[name] = (tossed[name] ?? 0) + Math.min(extra, item.count);
                        freed = true;
                    }
                    if (freed && active.inventory?.emptySlotCount?.() > 0) break;
                }
                return freed && active.inventory?.emptySlotCount?.() !== 0;
            };
            // ctx.homeZones lists home, the farm cells and the shared chests; tunnels keep their distance.
            const zones = (() => {
                try {
                    return (ctx.homeZones?.() ?? []).filter(z => Number.isFinite(z?.x) && Number.isFinite(z?.z));
                } catch {
                    return [];
                }
            })();
            const nearHome = c => zones.some(z => Math.hypot(c.x - z.x, c.z - z.z) < HOME_CLEARANCE);
            const here0 = feet(active);
            if (nearHome(here0))
                throw failWith(
                    'validation',
                    `Too close to home, the farm or the shared chests to dig (within ${HOME_CLEARANCE} blocks). Walk at least ${HOME_CLEARANCE} blocks away from them, onto open ground, and start there.`,
                    { position: xyz(here0) },
                );
            const underMe = c => {
                const f = feet(active);
                return c.x === f.x && c.z === f.z && c.y < f.y;
            };
            // Liquid in or touching any of these cells (the faces breaking them would expose).
            const liquidAround = cells => {
                const found = [],
                    seen = new Set();
                for (const c of cells)
                    for (const [ox, oy, oz] of [[0, 0, 0], ...NEIGHBOURS]) {
                        const q = { x: c.x + ox, y: c.y + oy, z: c.z + oz },
                            k = `${q.x},${q.y},${q.z}`;
                        if (seen.has(k)) continue;
                        seen.add(k);
                        const b = at(active, q.x, q.y, q.z);
                        if (isLiquid(b)) found.push({ ...q, block: b.name });
                    }
                return found;
            };
            // Fill liquid that is already open to the tunnel (or sits in a cell we wanted to dig).
            const seal = async (found, cells) => {
                const sealed = [];
                const isTarget = h => cells.some(c => c.x === h.x && c.y === h.y && c.z === h.z);
                const open = h => NEIGHBOURS.some(([ox, oy, oz]) => clear(at(active, h.x + ox, h.y + oy, h.z + oz)));
                for (const h of found.filter(h => isTarget(h) || open(h)).slice(0, 4)) {
                    const filler = FILLERS.find(n => invCount(active, n) > 0);
                    if (!filler) break;
                    try {
                        await placeOne(active, { block: filler, x: h.x, y: h.y, z: h.z });
                        sealed.push({ ...xyz(h), with: filler });
                    } catch {
                        if (signal?.aborted) throw cancelled();
                    }
                }
                return sealed;
            };
            // Break one cell with the best pickaxe. Returns null when done, or a stop reason.
            const breakCell = async c => {
                const b = at(active, c.x, c.y, c.z);
                if (!b || clear(b)) return null;
                if (underMe(c)) return { why: 'blocked', block: b.name, reason: 'the block under you' };
                if (b.diggable === false || b.name === 'bedrock') return { why: 'blocked', block: b.name };
                // Below the start only: near the surface cobblestone may be someone's path or wall.
                const ownSeal = MINE_OK.test(b.name) && zones.length > 0 && !nearHome(c) && c.y <= here0.y - 3;
                if ((!NATURAL_TERRAIN.test(b.name) && !ownSeal) || KEEP.test(b.name))
                    return { why: 'built_block', block: b.name };
                if (nearHome(c)) return { why: 'near_home', block: b.name };
                const p = pick();
                if (!p) return { why: picksWorn() ? 'pickaxe_worn' : 'no_pickaxe' };
                // Compare slots too: a worn pickaxe in hand must be swapped for a fresh one of the same kind.
                if (active.heldItem !== p && (active.heldItem?.name !== p.name || active.heldItem?.slot !== p.slot))
                    await active.equip(p, 'hand');
                const ore = ORE.exec(b.name)?.[1];
                const ok = b.canHarvest
                    ? b.canHarvest(p.type)
                    : !ore || PICK_TIER[p.name.split('_')[0]] >= ORE_TIER[ore];
                if (!ok) return { why: ore ? 'pickaxe_too_weak' : 'blocked', block: b.name };
                await untilAbort(active.dig(b, true), signal);
                if (ore) tally(oresMined, b.name);
                return null;
            };
            // Gravel or sand mid-fall is an entity, not a block: the cells under it look like air until it lands.
            const fallingOver = c =>
                Object.values(active.entities ?? {}).some(
                    e =>
                        e?.name === 'falling_block' &&
                        e.position &&
                        Math.floor(e.position.x) === c.x &&
                        Math.floor(e.position.z) === c.z &&
                        e.position.y >= c.y - 1 &&
                        e.position.y <= c.y + 12,
                );
            // Something landed in your own space: a full block over your eyes suffocates (dig it out first), and
            // gravel or sand at your feet comes next. A ladder, slab or path you stand in or on is not burial.
            const buriedCells = () => {
                const p = active.entity.position,
                    foot = { x: Math.floor(p.x), y: Math.floor(p.y + 0.01), z: Math.floor(p.z) },
                    fb = at(active, foot.x, foot.y, foot.z);
                return [
                    ...suffocatingCells(active).filter(c => !isLiquid(at(active, c.x, c.y, c.z))),
                    ...(fb && FALLING.test(fb.name) ? [foot] : []),
                ];
            };
            const unbury = async () => {
                for (let tries = 0; tries < 8; tries++) {
                    const c = buriedCells()[0];
                    if (!c) return null;
                    const b = at(active, c.x, c.y, c.z);
                    if (liquidAround([c]).some(h => /lava/.test(h.block)))
                        return { why: 'buried', block: b?.name, reason: 'lava beside the block' };
                    const r = await breakCell(c);
                    if (r) return { why: 'buried', block: b?.name, reason: r.why };
                    if (FALLING.test(b?.name ?? '')) await sleepAbortable(300, signal);
                }
                return { why: 'buried', reason: 'it kept refilling' };
            };
            const walkInto = async c => {
                noDigMovements(active, Movements);
                try {
                    await untilAbort(
                        withDeadline(active, active.pathfinder.goto(new goals.GoalBlock(c.x, c.y, c.z)), 8000),
                        signal,
                    );
                } catch {
                    if (signal?.aborted) throw cancelled();
                }
                const f = feet(active);
                return f.x === c.x && f.z === c.z;
            };
            const mineOres = async (f, prev) => {
                const [px, pz] = [dz, -dx];
                const around = [];
                for (const s of [1, -1])
                    for (const y of [f.y, f.y + 1]) around.push({ x: f.x + px * s, y, z: f.z + pz * s });
                around.push({ x: f.x, y: f.y + 2, z: f.z });
                // Below: the floor of the column behind you (never your own), and only over solid ground.
                if (prev && prev.y === f.y && at(active, prev.x, prev.y - 2, prev.z)?.boundingBox === 'block')
                    around.push({ x: prev.x, y: prev.y - 1, z: prev.z });
                let any = false;
                for (const c of around) {
                    if (signal?.aborted) throw cancelled();
                    const b = at(active, c.x, c.y, c.z);
                    if (!b || !ORE.test(b.name) || underMe(c)) continue;
                    const wet = liquidAround([c]);
                    if (wet.length) {
                        skipped.push({ ...c, block: b.name, reason: 'liquid next to it' });
                        hazards.push(...wet.map(h => ({ ...h, near: 'ore' })));
                        continue;
                    }
                    const r = await breakCell(c);
                    if (r) {
                        skipped.push({ ...c, block: b.name, reason: r.why });
                        continue;
                    }
                    any = true;
                }
                if (any)
                    await pickupDrops(active, active.entity.position, goals, signal, { radius: 3, ms: 2500, max: 4 });
            };
            try {
                for (;;) {
                    if (signal?.aborted) throw cancelled();
                    // Before anything else, low health included: stopping while buried is how a miner died.
                    const buried = await unbury();
                    if (buried) {
                        stop('buried', { at: feet(active), block: buried.block, reason: buried.reason });
                        break;
                    }
                    const f = feet(active);
                    const descending = f.y > targetY;
                    if (!descending && descendedTo === null) descendedTo = f.y;
                    if (!descending && segLeft <= 0) {
                        if (phase === 'tunnel' && roundsDone + 1 >= rounds) {
                            stop('done');
                            break;
                        }
                        if (phase === 'tunnel') {
                            phase = 'connector';
                            heading = side;
                            segLeft = 3;
                        } else {
                            phase = 'tunnel';
                            tunnelHeading = OPPOSITE[tunnelHeading];
                            heading = tunnelHeading;
                            segLeft = length;
                            roundsDone++;
                        }
                        [dx, dz] = DIRV[heading];
                    }
                    if (Date.now() - started > limitMs) {
                        stop('time_limit');
                        break;
                    }
                    if ((active.health ?? 20) <= 10) {
                        stop('low_health');
                        break;
                    }
                    if ((active.food ?? 20) <= 6) {
                        stop('hungry');
                        break;
                    }
                    const mob = hostileNear(active, 6);
                    if (mob) {
                        stop('hostile', { mob: mob.name, id: mob.id });
                        break;
                    }
                    if (!pick()) {
                        stop(picksWorn() ? 'pickaxe_worn' : 'no_pickaxe');
                        break;
                    }
                    // Going deep on a nearly worn pickaxe with no spare strands the bot underground.
                    if (descending && picks().length === 1 && usesLeft(pick()) < 20) {
                        stop('pickaxe_worn', { usesLeft: usesLeft(pick()) });
                        break;
                    }
                    // Climbing back out digs too: keep enough uses for the way up from here.
                    const reserve = climbReserve(f.y);
                    if (picks().length === 1 && usesLeft(pick()) < reserve) {
                        stop('pickaxe_worn', { usesLeft: usesLeft(pick()), climbReserve: reserve });
                        break;
                    }
                    if (active.inventory?.emptySlotCount?.() === 0 && !(await makeRoom())) {
                        stop('inventory_full');
                        break;
                    }
                    const C = { x: f.x + dx, z: f.z + dz },
                        standY = descending ? f.y - 1 : f.y;
                    const cells = (descending ? [f.y + 1, f.y, f.y - 1] : [f.y + 1, f.y]).map(y => ({
                        x: C.x,
                        y,
                        z: C.z,
                    }));
                    const wet = liquidAround(cells);
                    if (wet.length) {
                        hazards.push(...wet.map(h => ({ ...h, near: 'tunnel' })));
                        const sealed = await seal(wet, cells);
                        stop('liquid', { at: xyz(wet[0]), block: wet[0].block, sealed });
                        break;
                    }
                    const floorOpen = !at(active, C.x, standY - 1, C.z) || clear(at(active, C.x, standY - 1, C.z));
                    if (
                        floorOpen &&
                        openDropBelow(active, C.x, standY, C.z) > SAFE_DROP &&
                        !FILLERS.some(n => invCount(active, n) > 0)
                    ) {
                        stop('drop', { at: { x: C.x, y: standY - 1, z: C.z } });
                        break;
                    }
                    let blocked = null;
                    for (const c of cells) if ((blocked = await breakCell(c))) break;
                    // Gravel and sand fall into the gap: wait for them to land and dig again, a bounded number of times.
                    const redigStart = redigs;
                    for (let settle = 0; !blocked && redigs - redigStart < 12;) {
                        const above = at(active, C.x, cells[0].y + 1, C.z);
                        const falling = Boolean(above && FALLING.test(above.name)) || fallingOver(cells.at(-1));
                        if (falling) await sleepAbortable(400, signal);
                        const left = cells.find(c => !clear(at(active, c.x, c.y, c.z)));
                        if (!left) {
                            if (falling && settle++ < 3) continue;
                            break;
                        }
                        redigs++;
                        // Falling blocks can uncover water or lava above: check again before every re-dig.
                        const wetAgain = liquidAround([left]);
                        if (wetAgain.length) {
                            hazards.push(...wetAgain);
                            blocked = { why: 'liquid', block: wetAgain[0].block };
                            break;
                        }
                        blocked = await breakCell(left);
                    }
                    if (!blocked && (cells.some(c => !clear(at(active, c.x, c.y, c.z))) || fallingOver(cells.at(-1))))
                        blocked = { why: 'falling_blocks', block: at(active, C.x, cells[0].y, C.z)?.name };
                    if (blocked) {
                        stop(blocked.why, {
                            at: { x: C.x, y: cells.find(c => !clear(at(active, c.x, c.y, c.z)))?.y ?? standY, z: C.z },
                            ...(blocked.block ? { block: blocked.block } : {}),
                            ...(blocked.reason ? { reason: blocked.reason } : {}),
                        });
                        break;
                    }
                    // A missing floor: bridge it with a filler, else step down only if the drop is at most 3.
                    if (clear(at(active, C.x, standY - 1, C.z))) {
                        const filler = FILLERS.find(n => invCount(active, n) > 0);
                        if (filler)
                            try {
                                await placeOne(active, { block: filler, x: C.x, y: standY - 1, z: C.z });
                            } catch {
                                if (signal?.aborted) throw cancelled();
                            }
                        if (openDropBelow(active, C.x, standY, C.z) > SAFE_DROP) {
                            stop('drop', { at: { x: C.x, y: standY - 1, z: C.z } });
                            break;
                        }
                    }
                    const walked = await walkInto({ x: C.x, y: standY, z: C.z });
                    // Gravel that was still falling can land on you as you step in (and stop the step).
                    const buriedHere = await unbury();
                    if (buriedHere) {
                        stop('buried', { at: feet(active), block: buriedHere.block, reason: buriedHere.reason });
                        break;
                    }
                    if (!walked) {
                        stop('stuck', { at: { x: C.x, y: standY, z: C.z } });
                        break;
                    }
                    steps++;
                    if (descending) stairs++;
                    else {
                        dug++;
                        segLeft--;
                        if (phase === 'connector') connectors++;
                    }
                    const now = feet(active);
                    await mineOres(now, !descending && prevTunnelY === now.y ? f : null);
                    if (steps % torchEvery === 0 && invCount(active, 'torch') > 0) {
                        // On the floor (or a wall) of the cell you just left, so it never blocks the way on.
                        try {
                            await placeOne(active, { block: 'torch', x: f.x, y: f.y, z: f.z });
                            torchesPlaced++;
                        } catch {
                            if (signal?.aborted) throw cancelled();
                        }
                    }
                    prevTunnelY = descending ? null : now.y;
                }
            } finally {
                signal?.removeEventListener('abort', onAbort);
                stopPath(active);
            }
            const p = active.entity.position;
            const out = {
                dug,
                stairs,
                descendedTo: descendedTo ?? feet(active).y,
                position: { x: Math.floor(p.x), y: Math.floor(p.y + 0.01), z: Math.floor(p.z) },
                oresMined,
                picked: delta(before, counts(active)),
                torchesPlaced,
                ...(rounds > 1
                    ? { rounds: roundsDone + (phase === 'tunnel' && segLeft <= 0 ? 1 : 0), connectors }
                    : {}),
                ...(Object.keys(tossed).length ? { dropped: tossed } : {}),
                ...(pick() ? { pickaxeUsesLeft: Number.isFinite(usesLeft(pick())) ? usesLeft(pick()) : null } : {}),
                stoppedBecause,
                ...(detail ? { detail } : {}),
                hazards: hazards.slice(0, 8),
                ...(skipped.length ? { skipped: skipped.slice(0, 8) } : {}),
            };
            const level = out.descendedTo;
            if (!oresMined.iron_ore && !oresMined.deepslate_iron_ore && level > IRON_TOP && dug >= 8)
                out.depthFact = `You tunnelled at y ${level}, where iron is scarce; it is most common near y 16.`;
            if (stoppedBecause !== 'done')
                out.note =
                    {
                        liquid: 'Stopped before breaking into lava or water; dig around it in another direction.',
                        near_home:
                            'Too close to home, the farm or the shared chests; tunnel in another direction or start further away.',
                        low_health: 'Health is low: eat and rest before mining on.',
                        hungry: 'Food is low: eat before mining on.',
                        hostile: 'A hostile mob is close; deal with it, then call mine_tunnel again.',
                        no_pickaxe: 'You have no pickaxe; craft one.',
                        pickaxe_worn: detail?.climbReserve
                            ? `Your only pickaxe has ${detail.usesLeft} uses left, about what climbing back up from here takes: return_to_surface now while it still works, then craft a spare (a stone pickaxe is 3 cobblestone and 2 sticks at a crafting table) before coming back down.`
                            : 'Your pickaxe is nearly worn out and you have no spare: craft another (a stone pickaxe is 3 cobblestone and 2 sticks at a crafting table) before going on; carrying a spare lets you go deep.',
                        inventory_full: 'Inventory is full; store or drop items first.',
                        time_limit: 'Ran for its time limit; call again to continue.',
                        drop: 'An open drop of more than 3 blocks is ahead; carry cobblestone or dirt to bridge it, or turn.',
                        built_block: 'A built block is in the way (a mineshaft or someone’s build); turn or go around.',
                        blocked: 'An unbreakable block is in the way; turn.',
                        pickaxe_too_weak: 'Your pickaxe cannot harvest the ore in the way; upgrade it.',
                        falling_blocks: 'Gravel or sand kept falling in; try another direction.',
                        buried: 'Something fell into your own space and could not be dug out: break the block at your head, or step back the way you came.',
                        stuck: 'Could not step into the dug cell.',
                    }[stoppedBecause] ?? undefined;
            active.emit?.('pi_tool_result', 'mine_tunnel', out);
            return out;
        },
        { ...body, required: ['direction'] },
    );

    add(
        'find_ore',
        'Look for ore you could see from here: ore blocks within `radius` (default 32, max 48) that touch air or water, such as in cave walls, ravines and cliff faces. Ore sealed inside solid stone is not reported. Returns counts per ore and the nearest few spots, each with its distance and whether it is above or below you. Instant; does not move. ' +
            ORE_HEIGHTS,
        { radius: integer(8, 48) },
        async (a, { bot: active }) => {
            const r = a.radius ?? 32;
            const me = feet(active);
            const reg = active.registry?.blocksByName ?? {};
            const ids = Object.values(reg)
                .filter(b => ORE.test(b.name))
                .map(b => b.id);
            let spots = [];
            if (ids.length && typeof active.findBlocks === 'function')
                spots = active.findBlocks({ matching: ids, maxDistance: r, count: 20000 });
            else
                for (let x = me.x - r; x <= me.x + r; x++)
                    for (let y = me.y - r; y <= me.y + r; y++)
                        for (let z = me.z - r; z <= me.z + r; z++) {
                            const b = at(active, x, y, z);
                            if (b && ORE.test(b.name)) spots.push({ x, y, z });
                        }
            const SIDES = [
                [1, 0, 0],
                [-1, 0, 0],
                [0, 1, 0],
                [0, -1, 0],
                [0, 0, 1],
                [0, 0, -1],
            ];
            const ores = {};
            for (const s of spots) {
                const d = Math.hypot(s.x - me.x, s.y - me.y, s.z - me.z);
                if (d > r) continue;
                // Open to see from: air, water, or something with no collision box (lichen, grass, torches); not lava.
                const open = b =>
                    Boolean(b && (AIR_OR_WATER.test(b.name) || (b.boundingBox === 'empty' && b.name !== 'lava')));
                if (!SIDES.some(([dx, dy, dz]) => open(at(active, s.x + dx, s.y + dy, s.z + dz)))) continue;
                const kind = ORE.exec(at(active, s.x, s.y, s.z)?.name ?? '')?.[1];
                if (!kind) continue;
                (ores[kind] ??= []).push({ x: s.x, y: s.y, z: s.z, distance: Math.round(d), dy: s.y - me.y });
            }
            const out = { radius: r, you: me, ores: {} };
            for (const [kind, list] of Object.entries(ores)) {
                list.sort((p, q) => p.distance - q.distance);
                out.ores[kind] = { count: list.length, nearest: list.slice(0, 4) };
            }
            if (!Object.keys(out.ores).length)
                out.note = `No ore visible within ${r} blocks. ${me.y > IRON_TOP ? `You are at y ${me.y}; for iron, mine_tunnel down toward y 16 or look in caves there.` : 'Try a cave, or mine_tunnel to open new walls.'}`;
            else if (!out.ores.iron && me.y > IRON_TOP)
                out.note = `No iron in sight at y ${me.y}; iron is most common near y 16.`;
            return out;
        },
        { required: [] },
    );

    add(
        'light_area',
        'Light up an area with torches so hostile mobs stop spawning there (base defence). Places torches on a grid `spacing` blocks apart (default 7) inside a circle of `radius` (default 16) around x,z (default: where you stand), on the top of the highest solid block of each grid column within 8 blocks up or down, nearest spot first, walking within reach without digging. Skips spots near existing light (torches, lanterns, glowstone, campfires...), water and lava, leaves and built tops (planks, bricks, glass...: it never decorates a roof); on farmland or crops it uses the ground beside them instead. Stops after `max` torches (default 32), when torches run out, or after ~3 minutes.',
        { x: coords.x, z: coords.z, radius: integer(4, 32), spacing: integer(5, 12), max: integer(1, 64) },
        async (a, { bot: active, signal }) => {
            const radius = a.radius ?? 16,
                spacing = a.spacing ?? 7,
                max = a.max ?? 32;
            const me0 = feet(active);
            const cx = a.x ?? me0.x,
                cz = a.z ?? me0.z,
                cy = me0.y;
            if (Math.hypot(cx - me0.x, cz - me0.z) > 48)
                throw failWith(
                    'too_far',
                    `The centre ${cx},${cz} is more than 48 blocks from you; go_to near it first.`,
                    { centre: { x: cx, z: cz } },
                );
            const { Movements, goals } = await pathfinderModule();
            const started = Date.now(),
                skipped = {},
                positions = [],
                lights = [];
            const half = spacing / 2;
            // Existing light within the area (plus a margin), scanned once; torches we place are added as we go.
            for (let x = cx - radius - spacing; x <= cx + radius + spacing; x++)
                for (let z = cz - radius - spacing; z <= cz + radius + spacing; z++)
                    for (let y = cy - 9; y <= cy + 10; y++) {
                        const b = at(active, x, y, z);
                        if (b && LIGHT.test(b.name)) lights.push({ x, z });
                    }
            const lit = (x, z) => lights.some(l => Math.hypot(l.x - x, l.z - z) <= half);
            const full = b =>
                b?.boundingBox === 'block' &&
                (!b.shapes || (b.shapes.length === 1 && b.shapes[0].join() === '0,0,0,1,1,1'));
            // The block a torch would stand on at this column, or why there is none.
            const topOf = (x, z) => {
                for (let y = cy + 8; y >= cy - 8; y--) {
                    const b = at(active, x, y, z);
                    if (!b) return { why: 'unloaded' };
                    if (EMPTY.test(b.name) || (replaceable.includes(b.name) && !isLiquid(b))) continue;
                    if (isLiquid(b)) return { why: 'liquid' };
                    if (CROP.test(b.name)) return { why: 'farmland' };
                    if (/leaves$/.test(b.name)) return { why: 'leaves' };
                    if (LIGHT.test(b.name)) return { why: 'lit' };
                    if (!full(b))
                        return { why: b.boundingBox === 'empty' ? 'plant_or_decoration' : 'not_a_full_block' };
                    if (!NATURAL_TERRAIN.test(b.name)) return { why: 'built' };
                    return { y };
                }
                return { why: 'no_ground' };
            };
            const spots = [];
            const steps = Math.floor(radius / spacing);
            for (let i = -steps; i <= steps; i++)
                for (let j = -steps; j <= steps; j++) {
                    const x = cx + i * spacing,
                        z = cz + j * spacing;
                    if (Math.hypot(x - cx, z - cz) > radius) continue;
                    spots.push({ x, z });
                }
            let stoppedBecause = null;
            const onAbort = () => stopPath(active);
            signal?.addEventListener('abort', onAbort, { once: true });
            try {
                while (spots.length) {
                    if (signal?.aborted) throw signal.reason ?? abortError('light_area cancelled');
                    if (positions.length >= max) {
                        stoppedBecause = 'max';
                        break;
                    }
                    if (Date.now() - started > 180000) {
                        stoppedBecause = 'time_limit';
                        break;
                    }
                    if (invCount(active, 'torch') <= 0) {
                        stoppedBecause = 'no_torches';
                        break;
                    }
                    const p = active.entity.position;
                    spots.sort(
                        (s, t) =>
                            Math.hypot(s.x + 0.5 - p.x, s.z + 0.5 - p.z) - Math.hypot(t.x + 0.5 - p.x, t.z + 0.5 - p.z),
                    );
                    const s = spots.shift();
                    if (lit(s.x, s.z)) {
                        tally(skipped, 'near_light');
                        continue;
                    }
                    let spot = { ...s, ...topOf(s.x, s.z) };
                    if (spot.why === 'farmland') {
                        // Beside the field, never on it.
                        const side = [
                            [1, 0],
                            [-1, 0],
                            [0, 1],
                            [0, -1],
                            [2, 0],
                            [-2, 0],
                            [0, 2],
                            [0, -2],
                        ]
                            .map(([ox, oz]) => ({ x: s.x + ox, z: s.z + oz, ...topOf(s.x + ox, s.z + oz) }))
                            .find(c => c.why === undefined && !lit(c.x, c.z));
                        if (side) spot = side;
                    }
                    if (spot.why !== undefined) {
                        tally(skipped, spot.why);
                        continue;
                    }
                    const cell = { x: spot.x, y: spot.y + 1, z: spot.z };
                    const eye = active.entity.position.offset(0, active.entity.eyeHeight ?? 1.62, 0);
                    if (Math.hypot(cell.x + 0.5 - eye.x, cell.y + 0.5 - eye.y, cell.z + 0.5 - eye.z) > 4) {
                        noDigMovements(active, Movements);
                        try {
                            await withDeadline(
                                active,
                                active.pathfinder.goto(new goals.GoalNear(cell.x, cell.y, cell.z, 2)),
                                20000,
                            );
                        } catch {
                            if (signal?.aborted) throw signal.reason ?? abortError('light_area cancelled');
                        }
                        const e2 = active.entity.position.offset(0, active.entity.eyeHeight ?? 1.62, 0);
                        if (Math.hypot(cell.x + 0.5 - e2.x, cell.y + 0.5 - e2.y, cell.z + 0.5 - e2.z) > 4.5) {
                            tally(skipped, 'unreachable');
                            continue;
                        }
                    }
                    try {
                        await placeOne(active, { block: 'torch', ...cell });
                        positions.push(cell);
                        lights.push({ x: cell.x, z: cell.z });
                    } catch {
                        if (signal?.aborted) throw signal.reason ?? abortError('light_area cancelled');
                        tally(skipped, 'place_failed');
                    }
                }
            } finally {
                signal?.removeEventListener('abort', onAbort);
                stopPath(active);
            }
            const out = {
                placed: positions.length,
                skipped,
                positions: positions.slice(0, 20),
                stoppedBecause: stoppedBecause ?? 'done',
                torchesLeft: invCount(active, 'torch'),
            };
            active.emit?.('pi_tool_result', 'light_area', out);
            return out;
        },
        { ...body, required: [] },
    );
}
