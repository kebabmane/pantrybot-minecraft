import { Vec3 } from 'vec3';
import { abortError, failWith } from './failures.js';
import { requireFunction } from './runtime.js';
import { integer, number } from './schema.js';

// Arrow physics as the server runs it each tick: move, then drag 0.99, then gravity 0.05.
export const ARROW_SPEED = { bow: 3.0, crossbow: 3.15 };
const DRAG = 0.99,
    GRAVITY = 0.05;
export const MAX_RANGE = 40;

// Height reached (relative to the launch point) at `horizontal` blocks, and the flight time in ticks.
export function arrowAt(speed, pitch, horizontal) {
    let x = 0,
        y = 0,
        vx = Math.cos(pitch) * speed,
        vy = Math.sin(pitch) * speed;
    for (let t = 0; t < 200; t++) {
        if (vx <= 0) return null;
        if (x + vx >= horizontal) {
            const f = (horizontal - x) / vx;
            return { y: y + vy * f, ticks: t + f };
        }
        x += vx;
        y += vy;
        vx *= DRAG;
        vy = vy * DRAG - GRAVITY;
    }
    return null;
}

// The low-arc pitch (radians, up positive, as mineflayer's look) that lands an arrow `dy` above the launch point
// at `horizontal` blocks, or null when it is out of reach.
export function aimPitch(speed, horizontal, dy) {
    const miss = p => {
        const r = arrowAt(speed, p, horizontal);
        return r ? r.y - dy : -Infinity;
    };
    let lo = -Math.PI / 2.2,
        hi = Math.PI / 4;
    if (miss(hi) < 0) return null;
    if (miss(lo) > 0) return { pitch: lo, ticks: arrowAt(speed, lo, horizontal)?.ticks ?? 0 };
    for (let i = 0; i < 40; i++) {
        const mid = (lo + hi) / 2;
        if (miss(mid) < 0) lo = mid;
        else hi = mid;
    }
    return { pitch: hi, ticks: arrowAt(speed, hi, horizontal).ticks };
}

// Never in the line of fire: people, pets, villagers and golems, and the family's farm animals.
const BYSTANDERS = new Set([
    'wolf',
    'cat',
    'parrot',
    'horse',
    'donkey',
    'mule',
    'llama',
    'trader_llama',
    'camel',
    'villager',
    'wandering_trader',
    'iron_golem',
    'snow_golem',
    'allay',
    'fox',
    'axolotl',
    'cow',
    'mooshroom',
    'sheep',
    'pig',
    'chicken',
    'goat',
    'rabbit',
]);
export const isBystander = e => Boolean(e && (e.type === 'player' || e.username || BYSTANDERS.has(e.name)));

// Shortest distance from point p to the segment a-b.
function segmentDistance(p, a, b) {
    const ab = b.minus(a),
        ap = p.minus(a);
    const len = ab.dot(ab);
    const t = len > 0 ? Math.max(0, Math.min(1, ap.dot(ab) / len)) : 0;
    return p.distanceTo(a.plus(ab.scaled(t)));
}

// A bystander near the flight path, next to the target, or in line behind it (a miss flies on): it could be hit.
// The margin widens with range for the arc and the aim error.
export const OVERSHOOT = 12;
export function lineOfFireBlocked(bot, from, to, target) {
    const range = from.distanceTo(to);
    const beyond = range > 0 ? to.plus(to.minus(from).scaled(OVERSHOOT / range)) : to;
    const margin = 1.6 + 0.03 * range;
    for (const e of Object.values(bot.entities ?? {})) {
        if (!e?.position || e === bot.entity || e === target || e.isValid === false || !isBystander(e)) continue;
        const mid = e.position.offset(0, (e.height ?? 1.8) / 2, 0);
        if (segmentDistance(mid, from, beyond) < margin || mid.distanceTo(to) < 2.5)
            return e.username ?? e.name ?? 'a bystander';
    }
    return null;
}

// A charged crossbow fires on its next use. Tracked on the bot (it stays charged between calls) and read from the
// item where the server says so.
const chargedItem = item =>
    item?.name === 'crossbow' &&
    (Array.isArray(item.components) ? item.components : []).some(
        c => c?.type === 'charged_projectiles' && (Array.isArray(c.data) ? c.data.length > 0 : Boolean(c.data)),
    );

const ARROWS = /^(arrow|spectral_arrow|tipped_arrow)$/;

export function createRanged(ctx) {
    const { add, body, perception, r2, sleepAbortable } = ctx;
    // Death drops the crossbow: a new one starts empty.
    ctx.bot?.on?.('death', () => {
        ctx.bot.pi_crossbowLoaded = false;
    });
    add(
        'shoot',
        'Shoot a visible entity with a bow or crossbow from where you stand (needs arrows; bow preferred, then crossbow). Aims for arrow drop and leads a moving target, holds fire while a player, pet, villager or farm animal is near the line of fire, and never targets players or pets. Fires up to `shots` arrows (default until it dies, max 20) within `seconds` (default 20, max 60); stops when the target dies, you lose sight of it for 3 s, it is beyond 40 blocks, or you run out of arrows. Hits from this target do not stop it; a hit from anything else, or fire/fall damage, does. A crossbow left loaded fires on its next use (shoot, or use_item). Good against skeletons, pillagers and other mobs you would rather not meet in melee; shoot from cover or a doorway.',
        {
            id: integer(0, Number.MAX_SAFE_INTEGER),
            shots: integer(1, 20),
            seconds: number(1, 60),
        },
        async (a, { bot: active, signal }) => {
            const start = active.entities?.[a.id];
            if (!start || start.isValid === false)
                throw failWith('not_found', `Entity ${a.id} is not here (gone, killed or despawned).`);
            const refusal = isBystander(start)
                ? 'that is a player or a creature to protect'
                : ctx.attackRefusal?.(active, start);
            if (refusal) throw new Error(`Refused: ${refusal}. Never players or pets.`);
            const items = () => active.inventory?.items?.() ?? [];
            const arrows = () =>
                items()
                    .filter(i => ARROWS.test(i.name))
                    .reduce((n, i) => n + i.count, 0);
            const weapon = items().find(i => i.name === 'bow') ?? items().find(i => i.name === 'crossbow');
            if (!weapon) throw failWith('missing_item', 'You carry no bow or crossbow.');
            if (!arrows()) throw failWith('missing_item', 'You carry no arrows.');
            const kind = weapon.name;
            if (active.heldItem?.name !== kind) await requireFunction(active, 'equip')(weapon, 'hand');
            const vis = e => requireFunction(perception, 'isEntityVisible')(active, e, MAX_RANGE + 8);
            const label = start.username ?? start.displayName ?? start.name ?? 'target';
            const maxShots = a.shots ?? 20;
            const until = Date.now() + (a.seconds ?? 20) * 1000;
            let shots = 0,
                landed = 0,
                died = false,
                held = 0,
                outcome = null,
                lastSeen = Date.now(),
                drawing = false;
            const onHurt = e => {
                if (e?.id === a.id) landed++;
            };
            const onDead = e => {
                if (e?.id === a.id) died = true;
            };
            active.on?.('entityHurt', onHurt);
            active.on?.('entityDead', onDead);
            // Track the target's motion ourselves: mob velocity from the server is often zero.
            let prev = null;
            const velocity = e => {
                const now = Date.now(),
                    p = e.position.clone?.() ?? new Vec3(e.position.x, e.position.y, e.position.z);
                let v = new Vec3(0, 0, 0);
                if (prev && now - prev.t > 30) {
                    const ticks = (now - prev.t) / 50;
                    v = p.minus(prev.p).scaled(1 / ticks);
                    v.y = 0;
                }
                if (!prev || now - prev.t > 30) prev = { t: now, p };
                return v;
            };
            const speed = ARROW_SPEED[kind];
            // Aim at the body, leading it by the flight time; returns the aim point or null when out of reach.
            const aim = async e => {
                const eye = active.entity.position.offset(0, (active.entity.eyeHeight ?? 1.62) - 0.1, 0);
                const v = velocity(e);
                let point = e.position.offset(0, (e.height ?? 1.8) * 0.5, 0),
                    sol = null;
                for (let i = 0; i < 3; i++) {
                    const d = point.minus(eye);
                    sol = aimPitch(speed, Math.hypot(d.x, d.z), d.y);
                    if (!sol) return null;
                    point = e.position.offset(v.x * sol.ticks, (e.height ?? 1.8) * 0.5, v.z * sol.ticks);
                }
                const d = point.minus(eye);
                await active.look(Math.atan2(-d.x, -d.z), sol.pitch, true);
                return { eye, point };
            };
            const release = () => {
                if (!drawing) return;
                drawing = false;
                try {
                    active.deactivateItem();
                } catch {}
            };
            // Cancel a drawn bow without loosing the arrow: change the selected slot, then select the bow again.
            // A plain timer, not the abortable sleep: after a STOP it must still put the bow back in hand.
            const cancelDraw = async () => {
                if (!drawing) return;
                drawing = false;
                const slot = active.quickBarSlot ?? 0;
                try {
                    active.setQuickBarSlot((slot + 1) % 9);
                    await new Promise(r => setTimeout(r, 100));
                    active.setQuickBarSlot(slot);
                } catch {}
            };
            const loaded = () =>
                kind === 'crossbow' && (active.pi_crossbowLoaded === true || chargedItem(active.heldItem));
            // Wait up to 3 s for a clear shot: aimed, in range, visible, no bystander near the line.
            const waitClear = async () => {
                const holdUntil = Date.now() + 3000;
                while (!signal?.aborted) {
                    const e = active.entities?.[a.id];
                    if (!e || e.isValid === false) return 'gone';
                    const at = await aim(e);
                    if (!at) return 'out_of_range';
                    if (vis(e) && !lineOfFireBlocked(active, at.eye, at.point, e)) return 'clear';
                    if (Date.now() > holdUntil) return 'blocked';
                    await sleepAbortable(100, signal);
                }
                return 'gone';
            };
            const stopFor = e => {
                if (active.pi_attackStop) return active.pi_attackStop;
                if (!e || e.isValid === false) return died || shots ? 'killed' : 'gone';
                if (shots >= maxShots) return 'shots';
                if (!arrows()) return 'out_of_arrows';
                if (Date.now() >= until) return 'timeout';
                if (e.position.distanceTo(active.entity.position) > MAX_RANGE) return 'out_of_range';
                if (vis(e)) lastSeen = Date.now();
                else if (Date.now() - lastSeen > 3000) return 'lost_sight';
                const refused = ctx.attackRefusal?.(active, e);
                if (refused) return 'refused';
                return null;
            };
            // Shares attack's stop signal: a hit from anything else, or fire/fall damage, ends it so you can decide.
            active.pi_attackTargetId = a.id;
            active.pi_attackStop = null;
            try {
                while (!signal?.aborted) {
                    let e = active.entities?.[a.id];
                    outcome = stopFor(e);
                    if (outcome) break;
                    if (!vis(e)) {
                        await sleepAbortable(100, signal);
                        continue;
                    }
                    // Check the line before drawing too: with a crossbow, a use may fire straight away.
                    let line = await waitClear();
                    if (line === 'clear' && !loaded()) {
                        // Draw (or, with a crossbow, load) while aiming continuously.
                        requireFunction(active, 'activateItem')(false);
                        drawing = true;
                        const drawUntil = Date.now() + (kind === 'crossbow' ? 1350 : 1150);
                        while (Date.now() < drawUntil && !signal?.aborted) {
                            e = active.entities?.[a.id];
                            if (!e || e.isValid === false) break;
                            await aim(e);
                            await sleepAbortable(50, signal);
                        }
                        if (kind === 'crossbow') {
                            release();
                            active.pi_crossbowLoaded = true; // a second use fires
                        }
                        line = await waitClear();
                    }
                    if (line === 'clear') {
                        await sleepAbortable(60, signal); // let the look packet go out first
                        if (kind === 'crossbow') {
                            requireFunction(active, 'activateItem')(false);
                            drawing = true;
                            active.pi_crossbowLoaded = false;
                            await sleepAbortable(60, signal);
                        }
                        release();
                        shots++;
                    } else {
                        if (kind === 'bow') await cancelDraw();
                        if (line === 'out_of_range') {
                            outcome = 'out_of_range';
                            break;
                        }
                        if (line === 'blocked' && ++held >= 3) {
                            outcome = 'line_of_fire_blocked';
                            break;
                        }
                    }
                    await sleepAbortable(kind === 'crossbow' ? 100 : 250, signal);
                }
            } finally {
                active.pi_attackTargetId = null;
                active.pi_attackStop = null;
                if (kind === 'bow') await cancelDraw().catch(() => {});
                else if (drawing) {
                    // Stopped while loading: it may be charged now, so treat it as loaded (fired only on a clear line).
                    release();
                    active.pi_crossbowLoaded = true;
                }
                active.removeListener?.('entityHurt', onHurt);
                active.removeListener?.('entityDead', onDead);
            }
            if (signal?.aborted) throw signal.reason ?? abortError('Tool cancelled');
            const e = active.entities?.[a.id];
            const alive = e && e.isValid !== false;
            const hp = alive ? (e.health ?? e.metadata?.[9]) : null;
            if (died || hp === 0) outcome = 'killed';
            const result = {
                target: label,
                id: a.id,
                weapon: kind,
                shots,
                landed,
                targetDied: died || outcome === 'killed',
                stoppedBecause: outcome ?? 'timeout',
                arrowsLeft: arrows(),
                ...(loaded() ? { crossbowLoaded: true } : {}),
                ...(held ? { heldFire: held } : {}),
                ...(alive
                    ? {
                          distanceNow: r2(active.entity.position.distanceTo(e.position)),
                          ...(typeof hp === 'number' ? { targetHealth: r2(hp) } : {}),
                      }
                    : {}),
                yourHealth: active.health,
            };
            active.emit?.('pi_tool_result', 'shoot', result);
            return result;
        },
        { ...body, required: ['id'] },
    );
    return {};
}
