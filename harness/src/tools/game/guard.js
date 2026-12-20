import { abortError, failWith } from './failures.js';
import { AVOID, bestWeapon, isHostileName } from './hostiles.js';
import { choice, coords, integer, peer } from './schema.js';

// Never melee these: a warden one-shots you, and the bosses are not a guard's job.
const NEVER = new Set(['warden', 'wither', 'ender_dragon']);

export function createGuard(ctx) {
    const { add, body, meleeLoop, pathfinderModule, perception, sleepAbortable } = ctx;
    add(
        'guard',
        "Patrol and defend for `minutes` (default 5, max 10). mode 'area': repeatedly fights the nearest visible hostile within `radius` (default 24) of x,z (default: where you stand), chasing it with your best weapon and respecting weapon cooldown; with nothing in range it walks a patrol of 4 waypoints around the centre. mode 'escort': follows the player or bot `peer` at 3-8 blocks and fights hostiles within 16 blocks of either of you; stops if the peer is out of sight for 10 s. Never targets players or pets, and never fights creepers, wardens or other mobs that are only fled (it stops when a creeper comes within 4 blocks so the flee reflex can act). Hits do not stop it; it stops by itself when health falls to 8 so you can eat or retreat. Reports kills, engagements and why it stopped.",
        {
            mode: choice(['area', 'escort']),
            x: coords.x,
            z: coords.z,
            radius: integer(8, 48),
            peer,
            minutes: integer(1, 10),
        },
        async (a, { bot: active, signal }) => {
            if (a.mode === 'escort' && !a.peer)
                throw failWith('validation', 'Escort mode needs `peer`: the player or bot to follow and protect.');
            const escort = a.mode === 'escort',
                radius = a.radius ?? 24,
                until = Date.now() + (a.minutes ?? 5) * 60000;
            const p0 = active.entity.position;
            const centre = { x: a.x ?? Math.floor(p0.x), z: a.z ?? Math.floor(p0.z) };
            const { Movements, goals } = await pathfinderModule();
            // Walk and chase without digging or pillaring: a guard must not reshape the base it protects.
            const movements = () => {
                try {
                    const mv = new Movements(active);
                    mv.canDig = false;
                    mv.allow1by1towers = false;
                    mv.scafoldingBlocks = [];
                    return mv;
                } catch {
                    return null;
                }
            };
            const stopPath = () => {
                try {
                    active.pathfinder.setGoal(null);
                } catch {}
            };
            signal?.addEventListener('abort', stopPath, { once: true });
            const kills = {},
                refused = new Set(),
                ignoreUntil = new Map();
            let engagements = 0,
                waypointsVisited = 0,
                refusals = 0,
                stoppedBecause = null,
                lastPeerSeen = Date.now(),
                wp = 0,
                walking = null,
                following = false;
            const me = () => active.entity.position;
            const flat = (p, q) => Math.hypot(p.x - q.x, p.z - q.z);
            const peerEntity = () => {
                const e = active.players?.[a.peer]?.entity;
                return e && e.isValid !== false && e.position ? e : null;
            };
            const vis = e => (perception?.isEntityVisible ? perception.isEntityVisible(active, e, 64) : true);
            // Players are never targets, whatever else the refusal hook says.
            const refuse = e =>
                e.type === 'player' || e.username ? 'that is a player' : (ctx.attackRefusal?.(active, e) ?? null);
            const lowHealth = () => (active.health ?? 20) <= 8;
            // A creeper close by ends the patrol so the flee reflex can act; guard never fights one.
            const creeperClose = () =>
                Object.values(active.entities ?? {}).some(
                    e => e?.name === 'creeper' && e.isValid !== false && e.position?.distanceTo(me()) <= 4,
                );
            const threat = pe => {
                const now = Date.now();
                return Object.values(active.entities ?? {})
                    .filter(e => {
                        if (!e || e === active.entity || e.isValid === false || !e.position) return false;
                        // Creepers, wardens and the like are fled by reflexes, never fought: an explosion near the base hurts builds.
                        if (
                            e.type === 'player' ||
                            e.username ||
                            !isHostileName(active, e.name) ||
                            NEVER.has(e.name) ||
                            AVOID.has(e.name)
                        )
                            return false;
                        if (refused.has(e.id) || (ignoreUntil.get(e.id) ?? 0) > now) return false;
                        const d = e.position.distanceTo(me());
                        const inRange = escort
                            ? d <= 16 || (pe && e.position.distanceTo(pe.position) <= 16)
                            : flat(e.position, centre) <= radius;
                        return inRange && vis(e);
                    })
                    .sort((p, q) => p.position.distanceTo(me()) - q.position.distanceTo(me()))[0];
            };
            const engage = async (e, pe) => {
                const reason = refuse(e);
                if (reason) {
                    refused.add(e.id);
                    refusals++;
                    return null;
                }
                stopPath();
                walking = null;
                following = false;
                const w = bestWeapon(active);
                if (w && active.heldItem?.name !== w.name) await active.equip(w, 'hand');
                engagements++;
                const here = me();
                const origin = escort ? here.offset(0, 0, 0) : here.offset(centre.x - here.x, 0, centre.z - here.z);
                const fight = await meleeLoop(active, e.id, {
                    signal,
                    until: Math.min(until, Date.now() + 20000),
                    chase: true,
                    maxDist: escort ? 24 : radius + 6,
                    origin,
                    movements,
                    refuse,
                    stopCheck: () => {
                        if (lowHealth()) return 'low_health';
                        if (creeperClose()) return 'creeper';
                        const p = escort && peerEntity();
                        if (escort && pe && p && p.position.distanceTo(me()) > 24) return 'peer_far';
                        return null;
                    },
                });
                if (fight.refusal) {
                    refused.add(e.id);
                    refusals++;
                }
                const left = active.entities?.[e.id];
                const gone = !left || left.isValid === false;
                if (fight.outcome === 'killed' || (gone && (fight.died || fight.swings)))
                    kills[e.name] = (kills[e.name] ?? 0) + 1;
                else if (['lost_sight', 'too_far', null].includes(fight.outcome))
                    ignoreUntil.set(e.id, Date.now() + 15000);
                return fight.outcome;
            };
            const waypoint = i => {
                const t = (i % 4) * (Math.PI / 2);
                return {
                    x: Math.round(centre.x + Math.cos(t) * radius * 0.6),
                    z: Math.round(centre.z + Math.sin(t) * radius * 0.6),
                };
            };
            try {
                while (!stoppedBecause) {
                    if (signal?.aborted) throw signal.reason ?? abortError('guard cancelled');
                    if (Date.now() >= until) {
                        stoppedBecause = 'time_limit';
                        break;
                    }
                    if (lowHealth()) {
                        stoppedBecause = 'low_health';
                        break;
                    }
                    if (creeperClose()) {
                        stoppedBecause = 'creeper';
                        break;
                    }
                    const pe = escort ? peerEntity() : null;
                    if (escort) {
                        if (pe) lastPeerSeen = Date.now();
                        else if (Date.now() - lastPeerSeen > 10000) {
                            stoppedBecause = 'peer_not_visible';
                            break;
                        }
                    }
                    const target = threat(pe);
                    if (target) {
                        if ((await engage(target, pe)) === 'low_health') stoppedBecause = 'low_health';
                        continue;
                    }
                    if (escort) {
                        const d = pe ? pe.position.distanceTo(me()) : 0;
                        if (pe && d > 8 && !following) {
                            const mv = movements();
                            if (mv) active.pathfinder.setMovements(mv);
                            active.pathfinder.setGoal(new goals.GoalFollow(pe, 4), true);
                            following = true;
                        } else if (following && (!pe || d <= 5)) {
                            stopPath();
                            following = false;
                        }
                    } else {
                        const goal = waypoint(wp);
                        if (flat(me(), goal) <= 3) {
                            waypointsVisited++;
                            wp++;
                            walking = null;
                            continue;
                        }
                        if (!walking || Date.now() - walking.since > 25000) {
                            if (walking) wp++; // Could not get there in 25 s: try the next one.
                            const next = waypoint(wp);
                            const mv = movements();
                            if (mv) active.pathfinder.setMovements(mv);
                            active.pathfinder.setGoal(new goals.GoalNearXZ(next.x, next.z, 2));
                            walking = { since: Date.now() };
                        }
                    }
                    await sleepAbortable(250, signal);
                }
            } finally {
                stopPath();
                signal?.removeEventListener('abort', stopPath);
            }
            const out = {
                mode: a.mode,
                ...(escort ? { peer: a.peer } : { centre, radius }),
                kills,
                engagements,
                waypointsVisited,
                ...(refusals ? { refusedTargets: refusals } : {}),
                stoppedBecause,
                yourHealth: active.health,
                ...(stoppedBecause === 'low_health'
                    ? { note: 'Health is low: eat or retreat before guarding again.' }
                    : {}),
            };
            active.emit?.('pi_tool_result', 'guard', out);
            return out;
        },
        { ...body, required: ['mode'] },
    );
}
