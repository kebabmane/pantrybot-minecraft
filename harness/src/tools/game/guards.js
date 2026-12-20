import { Vec3 } from 'vec3';
import { allowedGameMode } from './runtime.js';

export const SAFE_DROP = 3;

export const DOORISH = /(_door|_fence_gate|_trapdoor)$/;

export const doorOpen = b => {
    const v = (b?.getProperties?.() ?? b?._properties ?? {}).open;
    return v === true || v === 'true';
};

export const KEEP_MOVING_TOOLS = new Set(['go_to', 'move', 'flee', 'return_to_surface']);

// Fighting tools expect to be hit; a hit must not cancel them (guard stops itself at low health).
export const FIGHT_TOOLS = new Set(['attack', 'shoot', 'guard']);

export function interruptsOnHit(active, hasSource) {
    const act = String(active ?? '');
    return Boolean(hasSource && act && !FIGHT_TOOLS.has(act) && !KEEP_MOVING_TOOLS.has(act));
}

export function tossLandDistance(pitch, dy = 0) {
    let x = 0,
        y = 1.32,
        vx = Math.cos(pitch) * 0.3,
        vy = Math.sin(pitch) * 0.3 + 0.1;
    for (let t = 0; t < 200; t++) {
        vy -= 0.04;
        if (y + vy <= dy && vy < 0) {
            let v = vx * 0.588;
            while (Math.abs(v) > 0.003) {
                x += v;
                v *= 0.588;
            }
            return x;
        }
        y += vy;
        x += vx;
        vx *= 0.98;
        vy *= 0.98;
    }
    return x;
}

export function tossPitchFor(dist, dy = 0) {
    let best = -1.25,
        err = Infinity;
    for (let deg = dy > 0.5 ? 20 : -85; deg <= (dy > 0.5 ? 88 : 15); deg += 1) {
        const p = (deg * Math.PI) / 180,
            e = Math.abs(tossLandDistance(p, dy) - dist);
        if (e < err) {
            err = e;
            best = p;
        }
    }
    return best;
}

const cellAt = (bot, x, y, z) => {
    const p = bot.entity.position;
    return bot.blockAt?.(p.offset(x + 0.5 - p.x, y + 0.5 - p.y, z + 0.5 - p.z));
};

export function openDropBelow(bot, x, feetY, z, limit = 8) {
    for (let d = 1; d <= limit; d++) {
        const b = cellAt(bot, x, feetY - d, z);
        if (!b) return 0;
        if (b.name === 'water') return d - 1;
        if (b.name === 'lava') return Infinity;
        if (b.boundingBox === 'block') return d - 1;
    }
    return Infinity;
}

export const fmtDrop = d => (Number.isFinite(d) ? String(d) : 'more than 8');

export function edgeGuardTick(bot) {
    const e = bot.entity;
    if (!e?.onGround || !e.velocity || allowedGameMode(bot) === 'creative') return false;
    const v = e.velocity,
        sp = Math.hypot(v.x, v.z);
    if (!(sp > 0.03)) return false;
    const p = e.position,
        qx = p.x + (v.x / sp) * 0.7,
        qz = p.z + (v.z / sp) * 0.7,
        fy = Math.floor(p.y + 0.01);
    let worst = null;
    for (const cx of new Set([Math.floor(qx - 0.3), Math.floor(qx + 0.3)]))
        for (const cz of new Set([Math.floor(qz - 0.3), Math.floor(qz + 0.3)])) {
            const feet = cellAt(bot, cx, fy, cz);
            if (!feet || feet.boundingBox === 'block') return false;
            const drop = openDropBelow(bot, cx, fy, cz);
            if (drop <= SAFE_DROP) return false;
            if (!worst || drop < worst.drop) worst = { x: cx, z: cz, drop };
        }
    const drop = worst.drop;
    bot.pi_edgeStop = { at: Date.now(), x: worst.x, y: fy, z: worst.z, drop };
    try {
        bot.pathfinder?.setGoal?.(null);
    } catch {}
    bot.clearControlStates?.();
    v.x = 0;
    v.z = 0;
    return true;
}

export function installEdgeGuard(bot) {
    if (typeof bot?.on !== 'function' || bot.pi_edgeGuardInstalled) return;
    bot.pi_edgeGuardInstalled = true;
    bot.on('physicsTick', () => {
        try {
            edgeGuardTick(bot);
        } catch {}
    });
}

export function swimGuardTick(bot) {
    const e = bot.entity;
    if (!e?.position || bot.isSleeping) return false;
    const p = e.position,
        x = Math.floor(p.x),
        z = Math.floor(p.z);
    const wet = b => b?.name === 'water' || b?.name === 'bubble_column' || b?.getProperties?.()?.waterlogged === true;
    const head = wet(cellAt(bot, x, Math.floor(p.y + 1.5), z)),
        feet = wet(cellAt(bot, x, Math.floor(p.y + 0.2), z));
    const need = head || (feet && !e.onGround);
    if (need && !bot.pathfinder?.isMoving?.()) {
        if (!bot.controlState?.jump) {
            bot.setControlState('jump', true);
            bot.pi_swimHeld = true;
        }
        return true;
    }
    if (bot.pi_swimHeld && !need) {
        bot.pi_swimHeld = false;
        if (!bot.pathfinder?.isMoving?.()) bot.setControlState('jump', false);
    }
    return false;
}

export function installSwimGuard(bot) {
    if (typeof bot?.on !== 'function' || bot.pi_swimGuardInstalled) return;
    bot.pi_swimGuardInstalled = true;
    bot.on('physicsTick', () => {
        try {
            swimGuardTick(bot);
        } catch {}
    });
}

export const NATURAL_TERRAIN =
    /^(stone|dirt|grass_block|coarse_dirt|rooted_dirt|podzol|mycelium|dirt_path|farmland|mud|clay|gravel|sand|red_sand|sandstone|red_sandstone|andesite|diorite|granite|deepslate|tuff|calcite|dripstone_block|pointed_dripstone|moss_block|moss_carpet|smooth_basalt|short_grass|tall_grass|fern|large_fern|dead_bush|.*_ore|.*terracotta|snow|snow_block|ice|packed_ice|.*leaves|vine|sugar_cane)$/;

// Blocks that suffocate a bot, as Minecraft judges it: a full solid cube overlapping the thin box around the eyes
// (0.48 wide). Ladders, doors, trapdoors, slabs and paths are not full cubes, and since the body (0.6 wide) is wider
// than that box, a wall the bot merely touches never overlaps it.
const fullCube = b =>
    Boolean(
        b &&
        b.boundingBox === 'block' &&
        Array.isArray(b.shapes) &&
        b.shapes.length === 1 &&
        b.shapes[0].join(',') === '0,0,0,1,1,1',
    );
// Full cubes Minecraft never suffocates you in.
const SEE_THROUGH = /(_leaves|glass)$/;
export function suffocatingCells(bot) {
    const p = bot.entity?.position;
    if (!p || typeof bot.blockAt !== 'function') return [];
    const y = Math.floor(p.y + (bot.entity.eyeHeight ?? 1.62)),
        out = [];
    for (const x of new Set([Math.floor(p.x - 0.24), Math.floor(p.x + 0.24)]))
        for (const z of new Set([Math.floor(p.z - 0.24), Math.floor(p.z + 0.24)])) {
            const b = bot.blockAt(new Vec3(x, y, z));
            if (fullCube(b) && !SEE_THROUGH.test(b.name)) out.push({ x, y, z, name: b.name });
        }
    return out;
}

const builtBlockIds = new WeakMap();

// Cells a walk recently got stuck jumping into (a step the pathfinder thinks it can climb but the body cannot):
// for a while every route treats them as walls, so the retry and later trips go another way.
export const AVOID_STEP_MS = 10 * 60000;
export function avoidStep(bot, cell, now = Date.now()) {
    if (!bot || !cell) return;
    (bot.pi_avoidSteps ??= new Map()).set(`${cell.x},${cell.y},${cell.z}`, now + AVOID_STEP_MS);
}
export function avoidedStep(bot, pos, now = Date.now()) {
    const m = bot?.pi_avoidSteps;
    if (!m?.size || !pos) return false;
    const k = `${pos.x},${pos.y},${pos.z}`,
        until = m.get(k);
    if (until === undefined) return false;
    if (until > now) return true;
    m.delete(k);
    return false;
}

export function guardBuiltBlocks(bot, movements) {
    if (movements && typeof movements === 'object') {
        movements.maxDropDown = SAFE_DROP;
        movements.allowParkour = false;
        if (Array.isArray(movements.exclusionAreasStep) && !movements.pi_avoidSteps) {
            movements.pi_avoidSteps = true;
            movements.exclusionAreasStep.push(block => (avoidedStep(bot, block?.position) ? Infinity : 0));
        }
    }
    const blocks = bot?.registry?.blocksArray;
    if (!movements?.blocksCantBreak?.add || !Array.isArray(blocks)) return movements;
    let ids = builtBlockIds.get(bot);
    if (!ids)
        builtBlockIds.set(
            bot,
            (ids = blocks
                .filter(b => b.diggable !== false && !/air$/.test(b.name) && !NATURAL_TERRAIN.test(b.name))
                .map(b => b.id)),
        );
    for (const id of ids) movements.blocksCantBreak.add(id);
    return movements;
}
