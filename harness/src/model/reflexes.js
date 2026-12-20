import { Vec3 } from 'vec3';
import { NATURAL_TERRAIN, suffocatingCells } from '../tools/game/guards.js';
import { AVOID, MELEE, NIGHT_MELEE, RANGED, WEAPONS } from '../tools/game/hostiles.js';

// Survival reflexes that run without a model call. A model decision takes seconds; a zombie hit or a
// lit creeper does not wait. Reflexes act through the same game tools (and safety rules) as the model,
// then tell it what happened in the next observation.

const FOOD = [
    'golden_carrot',
    'cooked_beef',
    'cooked_porkchop',
    'cooked_mutton',
    'cooked_salmon',
    'cooked_chicken',
    'cooked_rabbit',
    'cooked_cod',
    'baked_potato',
    'bread',
    'pumpkin_pie',
    'rabbit_stew',
    'mushroom_stew',
    'beetroot_soup',
    'carrot',
    'apple',
    'melon_slice',
    'sweet_berries',
    'glow_berries',
    'beetroot',
    'potato',
    'cookie',
    'dried_kelp',
    'beef',
    'porkchop',
    'mutton',
    'rabbit',
    'cod',
    'salmon',
];
// The guard tool fights on purpose; reflexes leave it (and the model's own fights, flights, meals, sleep) alone.
const BUSY = new Set(['attack', 'shoot', 'flee', 'eat', 'sleep', 'guard']);
// Fight while healthy; retreat earlier only against what cannot be fought.
const FLEE_HEALTH = 6,
    BREAK_OFF_HEALTH = 5,
    RANGED_FLEE_HEALTH = 10,
    // Shoot back at ranged mobs at least this far away; closer ones are met with the sword.
    SHOOT_FROM = 6,
    PAIR_FIGHT_HEALTH = 14,
    RETRY_MS = 30000,
    RETRY_ALIVE_MS = 60000,
    AWAY_FROM_HOME = 24,
    // Bedtime: only near home, only after the model has left the bot idle for a while, twice a night at most.
    BED_NEAR_HOME = 32,
    BED_IDLE_MS = 30000,
    BED_TRIES = 3,
    // All clear: a bot left idle far from home in daylight, with no hostile near and no damage for five minutes,
    // is told to come home. A miner sealed in a shelter otherwise waited for proof that never comes. Five, not
    // ten: a day is only ten real minutes, and night mobs near a hillside keep resetting the clock until dawn.
    ALL_CLEAR_MS = 300000,
    ALL_CLEAR_AWAY = 48,
    ALL_CLEAR_RADIUS = 24,
    // Near home the all-clear is said only after the bot was hurt: what drove it indoors has gone. A pillager that
    // killed two bots at the gate kept the whole household inside for two hours, statuses all 'waiting'.
    ALL_CLEAR_AFTER_HURT_MS = 3600000,
    // Buried: a solid block at eye height suffocates, half a heart every half second. Gravel that fell on a miner
    // killed it in eight seconds while its tool tunnelled on and then stopped for low health, still buried.
    BURIED_MS = 800,
    // mine_tunnel digs itself out (a pickaxe takes about a second on gravel): interrupting it would restart the dig.
    BURIED_TOOL_MS = 3000,
    DIG_OUT_RETRY_MS = 1000,
    DIG_OUT_FAILED_MS = 15000;
// Tools that clear their own space when something falls on the bot.
const DIGS_ITSELF_OUT = new Set(['mine_tunnel']);
// Natural ground only (never a build or glazed terracotta), and never ice, which melts into water.
const DIGGABLE = name => NATURAL_TERRAIN.test(name) && !/(ice|glazed_terracotta)$/.test(name);
const SIDES = [
    [0, 1, 0],
    [1, 0, 0],
    [-1, 0, 0],
    [0, 0, 1],
    [0, 0, -1],
];

export function createReflexes({
    bot,
    status,
    invoke,
    interrupt,
    visible,
    paused = () => false,
    // Same refusal the attack tool applies (players, pets, villagers nearby); checked before interrupting.
    refuse = () => null,
    // Home position, so a cornered retreat away from home may wall itself in (never near family builds).
    home = () => null,
    // Beds bedtime may use (configured home beds). Never a bed found by searching: one in a roof space trapped the bots.
    beds = () => [],
    record = () => {},
    now = () => Date.now(),
    tickMs = 400,
} = {}) {
    const notes = [];
    let busy = false,
        timer = null,
        combatUntil = 0,
        eatUntil = 0,
        sleepUntil = 0,
        lastBusyAt = 0,
        bedNight = null,
        bedTries = 0,
        sleptTonight = false,
        missingNoted = null,
        lastThreatAt = now(),
        lastHurtAt = null,
        lastWorkAt = 0,
        lastHealth = null,
        buriedSince = 0,
        buriedSeenAt = 0,
        digOutAt = 0,
        buriedNoted = null;
    // A target the reflex already tried is left to the model for a while (unreachable, behind glass, ...).
    const tried = new Map();
    const note = text => {
        notes.push(text);
        if (notes.length > 6) notes.shift();
        record({ reflex: text });
    };
    const night = () => {
        const time = bot.time?.timeOfDay;
        return !Number.isFinite(time) || (time >= 12500 && time <= 23500);
    };
    const melee = name => MELEE.has(name) || (NIGHT_MELEE.has(name) && night());
    const threats = () => {
        const me = bot.entity?.position;
        if (!me) return [];
        return Object.values(bot.entities ?? {})
            .filter(
                e => e && e !== bot.entity && e.position && (melee(e.name) || RANGED.has(e.name) || AVOID.has(e.name)),
            )
            .map(e => ({ e, d: me.distanceTo(e.position) }))
            .filter(({ e, d }) => d <= (RANGED.has(e.name) ? 14 : 10) && visible(e))
            .sort((a, b) => a.d - b.d);
    };
    // What to do about nearby hostiles, if anything.
    function combatDecision(list, health) {
        const close = list.filter(({ e, d }) => d <= (RANGED.has(e.name) ? 14 : 8));
        if (!close.length) return null;
        const nearest = close[0].e;
        // Short, block-free retreats: never wall off passages near family builds or run far into the night.
        const run = reason => ({
            tool: 'flee',
            args: { id: nearest.id, distance: 12, seconds: 10, wall: false },
            reason,
        });
        if (close.some(({ e }) => AVOID.has(e.name)))
            return run(`a ${close.find(({ e }) => AVOID.has(e.name)).e.name} came close`);
        if (close.length > 2 || (close.length === 2 && health < PAIR_FIGHT_HEALTH))
            return run(`${close.length} hostiles closed in`);
        if (health <= FLEE_HEALTH) return run(`a ${nearest.name} came close while health was ${Math.round(health)}`);
        if (RANGED.has(nearest.name) && health <= RANGED_FLEE_HEALTH)
            return run(`a ${nearest.name} was shooting while hurt`);
        // A sword sweep next to a player or pet is refused: fall back to an axe, then the bare hand.
        const weapon = [bestWeapon(), bestWeapon(name => !name.endsWith('_sword')), 'hand'].find(
            w => w !== null && !refuse(nearest, w === 'hand' ? null : w),
        );
        if (!weapon) return null; // The target itself is protected.
        for (const [id, until] of tried) if (until <= now()) tried.delete(id);
        if (tried.has(nearest.id)) return null;
        // A ranged mob still a few blocks off: shoot back rather than walk into its fire, given a bow and arrows.
        if (RANGED.has(nearest.name) && close[0].d >= SHOOT_FROM && canShoot())
            return {
                tool: 'shoot',
                args: { id: nearest.id, shots: 8, seconds: 20 },
                target: nearest.id,
                reason: `a ${nearest.name} was shooting from ${Math.round(close[0].d)} blocks`,
            };
        return {
            tool: 'attack',
            args: { id: nearest.id, seconds: 20, max_distance: 12 },
            target: nearest.id,
            weapon,
            reason: `a ${nearest.name} came within ${Math.round(close[0].d)} blocks`,
        };
    }
    function canShoot() {
        const carried = new Set(bot.inventory?.items?.().map(i => i.name) ?? []);
        return (carried.has('bow') || carried.has('crossbow')) && [...carried].some(n => /arrow$/.test(n));
    }
    function bestWeapon(allowed = () => true) {
        const carried = new Set(bot.inventory?.items?.().map(i => i.name) ?? []);
        return WEAPONS.find(name => carried.has(name) && allowed(name)) ?? null;
    }
    function awayFromHome() {
        const h = home(),
            me = bot.entity?.position;
        // Unknown home or position: assume home is near, so never build walls by reflex.
        return Boolean(h && me) && Math.hypot(me.x - h.x, me.z - h.z) > AWAY_FROM_HOME;
    }
    function bestFood() {
        const carried = new Set(bot.inventory?.items?.().map(i => i.name) ?? []);
        return FOOD.find(name => carried.has(name)) ?? null;
    }
    async function act(choice, kind) {
        busy = true;
        try {
            const active = status();
            if (active) interrupt(`Reflex: ${choice.reason}`);
            // Cover the whole fight; the timer restarts when the fight ends.
            if (choice.target != null) tried.set(choice.target, now() + 30000 + RETRY_ALIVE_MS);
            // Walk to the bed first: sleep only works within reach.
            if (choice.tool === 'sleep') {
                const me = bot.entity?.position,
                    bed = choice.args;
                if (me && Math.hypot(me.x - bed.x - 0.5, me.y - bed.y, me.z - bed.z - 0.5) > 2.5)
                    await invoke('go_to', { ...bed, distance: 2 });
            }
            if (choice.tool === 'attack' && choice.weapon !== 'hand' && bot.heldItem?.name !== choice.weapon)
                await invoke('equip', { item: choice.weapon }).catch(() => {});
            if (choice.tool === 'attack' && choice.weapon === 'hand' && bot.heldItem?.name?.endsWith('_sword'))
                await invoke('equip', { item: 'hand' }).catch(() => {});
            // Break off a reflex fight when health gets low; the next tick can flee instead.
            const onHealth = () => {
                if ((choice.tool === 'attack' || choice.tool === 'shoot') && bot.health <= BREAK_OFF_HEALTH)
                    interrupt('Reflex: health low, breaking off the fight');
            };
            bot.on?.('health', onHealth);
            try {
                let result = await invoke(choice.tool, choice.args);
                // Cornered away from home: wall the bot in rather than die in the open.
                const r = result?.result && typeof result.result === 'object' ? result.result : result;
                if (choice.tool === 'flee' && r?.cornered && awayFromHome())
                    result = await invoke('flee', { ...choice.args, wall: true });
                if (choice.tool === 'sleep' && r?.sleeping) sleptTonight = true;
                // A mob that survived (behind a fence, out of reach...) is left to the model for longer.
                if (choice.target != null)
                    tried.set(choice.target, now() + (r?.targetDied ? RETRY_MS : RETRY_ALIVE_MS));
                note(`${kind}: ${choice.reason}; ${summarise(choice.tool, result)}`);
                return true;
            } finally {
                bot.off?.('health', onHealth);
            }
        } catch (error) {
            // Lost the race for that bed: try the other one in a moment rather than a minute later. mineflayer says
            // "occupied" when it already sees the bed taken, "not sleeping" when another bot got in first.
            if (choice.tool === 'sleep' && /occupied|not sleeping/i.test(String(error?.message ?? error)))
                sleepUntil = now() + 2000;
            note(`${kind}: ${choice.reason}; ${choice.tool} failed (${String(error?.message ?? error).slice(0, 120)})`);
            return false;
        } finally {
            busy = false;
            // Digging out must not hold off a fight; everything else gives the model a moment first.
            if (choice.tool !== 'break_block') combatUntil = Math.max(combatUntil, now() + 3000);
        }
    }
    // Beds within reach of home: sleeping skips the night (with the server's sleep rule) and prevents phantoms.
    function nearHome() {
        const me = bot.entity?.position,
            h = home();
        return Boolean(me && h && Math.hypot(me.x - h.x, me.z - h.z) <= BED_NEAR_HOME);
    }
    function nearestBed() {
        const me = bot.entity?.position;
        if (!nearHome()) return null;
        const usable = (beds() ?? [])
            .map(b => new Vec3(b.x, b.y, b.z))
            .filter(v => {
                const block = bot.blockAt?.(v);
                if (block?.name === undefined) return true;
                // Skip a bed another bot is already in, so four bots do not all race for the nearest one.
                const occupied = block.getProperties?.()?.occupied;
                return block.name.endsWith('_bed') && occupied !== true && occupied !== 'true';
            });
        return usable.sort((p, q) => me.distanceTo(p) - me.distanceTo(q))[0] ?? null;
    }

    // Configured beds whose block is loaded and is no longer a bed (moved or broken).
    function missingBeds() {
        return (beds() ?? []).filter(b => {
            const name = bot.blockAt?.(new Vec3(b.x, b.y, b.z))?.name;
            return name !== undefined && !name.endsWith('_bed');
        });
    }
    const sleepTime = () => {
        const time = bot.time?.timeOfDay;
        return Number.isFinite(time) && time >= 12542 && time <= 23400;
    };
    // Danger seen by any means (an entity in range, even unseen behind stone, or lost health) resets the all-clear.
    function trackDanger(t) {
        const me = bot.entity?.position;
        if (!me) return;
        // Any action, a reflex's own included, counts as work for the all-clear (bedtime keeps its own lastBusyAt).
        if (status()) lastWorkAt = t;
        const near = Object.values(bot.entities ?? {}).some(
            e =>
                e &&
                e !== bot.entity &&
                e.position &&
                (melee(e.name) || RANGED.has(e.name) || AVOID.has(e.name)) &&
                me.distanceTo(e.position) <= ALL_CLEAR_RADIUS,
        );
        if (near) lastThreatAt = t;
        if (Number.isFinite(bot.health)) {
            if (lastHealth !== null && bot.health < lastHealth) {
                lastThreatAt = t;
                // Hurt with a hostile about, not by a fall or hunger: the at-home all-clear is about mobs.
                if (near) lastHurtAt = t;
            }
            lastHealth = bot.health;
        }
    }
    // The block suffocating the bot, if any, and whether it may be dug: natural ground with no lava beside it.
    function buriedBlock() {
        if (!bot.entity?.position || bot.isSleeping) return null;
        const judged = suffocatingCells(bot).map(c => {
            const v = new Vec3(c.x, c.y, c.z);
            const lava = SIDES.some(([x, y, z]) => /lava/.test(bot.blockAt?.(v.offset(x, y, z))?.name ?? ''));
            return { ...c, why: lava ? 'lava beside it' : DIGGABLE(c.name) ? null : 'not natural ground' };
        });
        return judged.find(c => !c.why) ?? judged[0] ?? null;
    }
    async function tick() {
        trackDanger(now());
        if (busy || paused() || !bot.entity || !(bot.health > 0)) return;
        const t = now();
        const active = status();
        if (active) lastBusyAt = t;
        // Dig out before anything else: nothing matters more while suffocating. A moment's grace first (longer for
        // a tool that digs itself out); a block that will not break is left to the model for a while.
        const buried = buriedBlock();
        if (!buried || t - buriedSeenAt > 2000) {
            buriedSince = 0;
            buriedNoted = null;
        }
        if (buried) {
            buriedSeenAt = t;
            if (!buriedSince) buriedSince = t;
            const grace = DIGS_ITSELF_OUT.has(active) ? BURIED_TOOL_MS : BURIED_MS;
            const said = `${buried.name}: ${buried.why}`;
            if (buried.why && buriedNoted !== said) {
                buriedNoted = said;
                note(`Buried: ${buried.name} over your head (${buried.why}), so it was left; step out of it`);
            }
            if (!buried.why && t - buriedSince >= grace && t >= digOutAt) {
                digOutAt = t + DIG_OUT_RETRY_MS;
                const done = await act(
                    {
                        tool: 'break_block',
                        args: { x: buried.x, y: buried.y, z: buried.z },
                        reason: `${buried.name} over your head was suffocating you`,
                    },
                    'Dug out',
                );
                buriedSeenAt = now();
                if (!done) digOutAt = now() + DIG_OUT_FAILED_MS;
                return;
            }
            // Waiting out the grace: no fight, meal or bed that would keep the dig-out from running.
            if (!buried.why && t - buriedSince < grace) return;
        }
        if (t >= combatUntil && !BUSY.has(active)) {
            const choice = combatDecision(threats(), bot.health);
            if (choice) {
                combatUntil = t + 3000;
                return act(choice, choice.tool === 'flee' ? 'Fled' : 'Defended');
            }
        }
        // Eat between model steps; interrupt other work only when starving.
        const food = bot.food ?? 20;
        const hungry = food <= 14 || (bot.health < 14 && food < 18);
        if (
            hungry &&
            t >= eatUntil &&
            !BUSY.has(active) &&
            (!active || food <= 6) &&
            !threats().some(({ d }) => d < 8)
        ) {
            const item = bestFood();
            eatUntil = t + (item ? 8000 : 60000);
            if (item) return act({ tool: 'eat', args: { item }, reason: `food bar was ${food}` }, 'Ate');
        }
        // Bedtime: at night, an idle bot near home goes to bed instead of standing about in the dark.
        // A new night resets the tries; once the bot has slept and the model got it up, leave it be till morning.
        const night = bot.time?.day ?? Math.floor((bot.time?.age ?? 0) / 24000);
        if (night !== bedNight) {
            bedNight = night;
            bedTries = 0;
            sleptTonight = false;
        }
        if (bot.isSleeping) sleptTonight = true;
        if (
            !active &&
            sleepTime() &&
            t >= sleepUntil &&
            t - lastBusyAt >= BED_IDLE_MS &&
            bedTries < BED_TRIES &&
            !sleptTonight &&
            !bot.isSleeping &&
            !threats().some(({ d }) => d < 16)
        ) {
            const bed = nearestBed();
            sleepUntil = t + 60000;
            // A home bed that has gone (moved, broken, taken) is said once a night, so it gets noticed and put back:
            // bedtime only uses the configured beds, and a bot that goes about an hour without sleep draws phantoms.
            const missing = bed || nearHome() ? missingBeds() : [];
            if (missing.length && missingNoted !== night) {
                missingNoted = night;
                const where = missing.map(b => `${b.x},${b.y},${b.z}`).join(' and ');
                note(
                    `Bedtime: no bed at the home bed spot${missing.length > 1 ? 's' : ''} ${where} any more (moved or broken). ` +
                        'Bots that cannot sleep for about an hour draw phantoms; put a bed back there, or tell the family.',
                );
            }
            if (bed) bedTries++;
            if (bed)
                return act(
                    {
                        tool: 'sleep',
                        args: { x: Math.floor(bed.x), y: Math.floor(bed.y), z: Math.floor(bed.z) },
                        reason: 'it is night (stay in bed: it skips the night and keeps phantoms away)',
                    },
                    'Went to bed',
                );
        }
    }
    return {
        start() {
            if (timer) return;
            timer = setInterval(() => {
                tick().catch(error => record({ reflexError: String(error?.message ?? error).slice(0, 200) }));
            }, tickMs);
            timer.unref?.();
        },
        stop() {
            clearInterval(timer);
            timer = null;
        },
        tick,
        // Reported once to the model in its next observation.
        takeNotes() {
            if (!notes.length) return null;
            const text = `Reflexes acted without you: ${notes.join(' | ')}`;
            notes.length = 0;
            return text;
        },
        combatDecision,
        // Idle in daylight with no danger for five minutes: far from home, time to leave a shelter and go home;
        // near home, after being hurt within the hour, time to stop sheltering and get back to work.
        allClear() {
            const t = now(),
                me = bot.entity?.position,
                h = home(),
                time = bot.time?.timeOfDay;
            if (!me || !h || !(bot.health > 0) || !Number.isFinite(time) || time >= 12000) return null;
            const distance = Math.round(Math.hypot(me.x - h.x, me.z - h.z));
            if (t - Math.max(lastThreatAt, lastWorkAt) < ALL_CLEAR_MS) return null;
            const atHome = distance <= ALL_CLEAR_AWAY;
            if (atHome && (lastHurtAt === null || t - lastHurtAt > ALL_CLEAR_AFTER_HURT_MS)) return null;
            return {
                distance,
                minutes: Math.floor((t - lastThreatAt) / 60000),
                home: { x: Math.round(h.x), y: Math.round(h.y), z: Math.round(h.z) },
                ...(atHome ? { atHome: true } : {}),
            };
        },
    };
}

function summarise(tool, value) {
    const raw = value && typeof value === 'object' ? value : {};
    const r = raw.result && typeof raw.result === 'object' ? raw.result : raw;
    if (tool === 'attack' || tool === 'shoot')
        return r.targetDied ? 'it died' : `stopped (${r.stoppedBecause ?? 'unknown'})`;
    if (tool === 'flee') return r.safe ? 'reached safety' : r.cornered ? 'was cornered' : 'moved away';
    if (tool === 'eat') return 'ate';
    if (tool === 'sleep') return r.sleeping ? 'asleep' : 'could not sleep';
    return 'done';
}
