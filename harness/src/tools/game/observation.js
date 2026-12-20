import { navigationHistory, terrainSurvey } from './terrain.js';
import { blockProperties, observeApprovedCrops } from './block-state.js';
import { abortError } from './failures.js';
import { DOORISH, doorOpen } from './guards.js';
import { isHostileName } from './hostiles.js';
import { requireFunction } from './runtime.js';

const position = v => v && { x: v.x, y: v.y, z: v.z };
// Hostiles close enough to hear through a wall. Line of sight alone left bots sheltering indoors for hours, unable
// to tell whether the mob that drove them in was still at the door or long gone.
export const HEARING_RANGE = 16;
export function heardHostiles(bot, seen) {
    const me = bot.entity?.position;
    if (!me) return [];
    return Object.values(bot.entities ?? {})
        .filter(e => e && e !== bot.entity && e.position && !seen.has(e) && isHostileName(bot, e.name))
        .map(e => ({ e, d: me.distanceTo(e.position) }))
        .filter(({ d }) => d <= HEARING_RANGE)
        .sort((a, b) => a.d - b.d)
        .slice(0, 8)
        .map(({ e, d }) => ({
            id: e.id,
            name: e.name,
            near: { x: Math.round(e.position.x), y: Math.round(e.position.y), z: Math.round(e.position.z) },
            distance: Math.round(d),
        }));
}

// Every hostile within AWARE_RANGE by kind, seen or not; the observed entity list stops at 40 visible entities.
function hostileCounts(bot) {
    const me = bot.entity?.position;
    if (!me) return {};
    const counts = {};
    for (const e of Object.values(bot.entities ?? {}))
        if (
            e &&
            e !== bot.entity &&
            e.position &&
            isHostileName(bot, e.name) &&
            me.distanceTo(e.position) <= AWARE_RANGE
        )
            counts[e.name] = (counts[e.name] ?? 0) + 1;
    return Object.keys(counts).length ? { hostilesWithin32: counts } : {};
}

export const item = i => i && { name: i.name, count: i.count, slot: i.slot };

export function inventory(bot) {
    return {
        items: bot.inventory.items().map(item),
        heldItem: item(bot.heldItem),
        equipment: bot.inventory.slots.slice(5, 9).map(item),
        offHand: item(bot.inventory.slots[45]),
    };
}

// How far check-ins count hostiles. Wider than hearing: a crowd gathering just outside the walls matters even
// when none is close enough to hear.
export const AWARE_RANGE = 32;
// A mob that has stayed within this many blocks of one spot counts as staying put.
const SETTLE_BLOCKS = 4;
const PARKED_MS = 10 * 60000;
const isCaptain = e => (Array.isArray(e.equipment) ? e.equipment : []).some(i => /_banner$/.test(i?.name ?? ''));
const plural = (name, n) => {
    const words = name.replace(/_/g, ' ');
    if (n === 1) return words;
    return /(ch|sh|s|x)$/.test(words) ? `${words}es` : `${words}s`;
};

// Remembers where each hostile settled, so a check-in can say a crowd has been parked outside for an hour
// rather than leaving the bot to guess whether "the pillager" is coming or long gone.
export function createThreatMemory({ now = () => Date.now() } = {}) {
    const spots = new Map();
    return {
        update(list) {
            const t = now(),
                ids = new Set();
            for (const e of list) {
                if (e?.id == null || !e.position) continue;
                ids.add(e.id);
                const p = { x: e.position.x, y: e.position.y, z: e.position.z };
                const s = spots.get(e.id);
                if (!s || Math.hypot(p.x - s.at.x, p.y - s.at.y, p.z - s.at.z) > SETTLE_BLOCKS)
                    spots.set(e.id, { since: t, at: p });
            }
            for (const id of spots.keys()) if (!ids.has(id)) spots.delete(id);
        },
        stillFor: e => {
            const s = spots.get(e?.id);
            return s ? now() - s.since : 0;
        },
    };
}

// One plain line on what is about right now, for check-ins: how many hostiles of each kind, how close the nearest
// is, and whether they are staying put. Bots sheltered for two days from 21 parked pillagers when check-ins named
// only the nearest two, so they believed one wounded pillager was outside and would soon leave.
export function surroundings(bot, visible, memory = null) {
    const me = bot.entity?.position;
    if (!me) return null;
    const near = Object.values(bot.entities ?? {})
        .filter(e => e && e !== bot.entity && e.position && isHostileName(bot, e.name))
        .map(e => ({ e, d: me.distanceTo(e.position) }))
        .filter(({ d }) => d <= AWARE_RANGE)
        .sort((a, b) => a.d - b.d);
    memory?.update(near.map(({ e }) => e));
    if (!near.length) return `Around you now: no hostile mob seen or heard within ${AWARE_RANGE} blocks.`;
    const kinds = new Map();
    for (const { e } of near) {
        const k = kinds.get(e.name) ?? { n: 0, captains: 0 };
        k.n++;
        if (isCaptain(e)) k.captains++;
        kinds.set(e.name, k);
    }
    const sorted = [...kinds.entries()].sort((a, b) => b[1].n - a[1].n);
    const named = sorted
        .slice(0, 3)
        .map(
            ([name, k]) =>
                `${k.n} ${plural(name, k.n)}${k.captains ? ` (${k.captains} captain${k.captains > 1 ? 's' : ''})` : ''}`,
        );
    const others = sorted.slice(3).reduce((sum, [, k]) => sum + k.n, 0);
    const close = near.filter(({ d }) => d <= HEARING_RANGE).length;
    const total = near.length;
    const first = near[0];
    const how = visible(first.e) ? 'seen' : 'heard';
    const at = first.e.position;
    const parts = [
        `${named.join(', ')}${others ? ` and ${others} other${others > 1 ? 's' : ''}` : ''} within ${AWARE_RANGE} blocks${
            total > 1 && close ? `, ${close} of them within ${HEARING_RANGE}` : ''
        }`,
        `nearest ${first.e.name.replace(/_/g, ' ')} ${how} ${Math.round(first.d)} blocks away${
            how === 'heard' ? ` near (${Math.round(at.x)},${Math.round(at.y)},${Math.round(at.z)})` : ''
        }`,
    ];
    if (memory) {
        const parked = near.map(({ e }) => memory.stillFor(e)).filter(ms => ms >= PARKED_MS);
        if (parked.length) {
            const minutes = Math.floor(Math.min(...parked) / 60000);
            parts.push(
                `${parked.length === total ? (total > 1 ? 'all of them have' : 'it has') : `${parked.length} of them have`} stayed in about the same spot for ${minutes}+ min`,
            );
        }
    }
    return `Around you now: ${parts.join('; ')}.`;
}

export function createObservation({ bot, perception, world, captureFrame, mailbox, approvedWheat = [] }) {
    return async ({ image = true, range = 16, block = '', signal } = {}) => {
        if (signal?.aborted) throw abortError('Observation cancelled');
        if (!bot.entity?.position) throw new Error('Player has not spawned.');
        if (!Number.isFinite(range) || range < 1 || range > 64) throw new Error('Observation range must be 1..64.');
        const visibleBlock = requireFunction(perception, 'isBlockVisible');
        const visibleEntity = requireFunction(perception, 'isEntityVisible');
        const blocks = requireFunction(world, 'getNearestBlocks')(bot, block || null, range, 128)
            .filter(b => visibleBlock(bot, b, range))
            .slice(0, 64)
            .map(b => ({
                name: b.name,
                position: position(b.position),
                properties: blockProperties(b),
                ...(DOORISH.test(b.name) ? { open: doorOpen(b) } : {}),
            }));
        const seen = Object.values(bot.entities)
            .filter(e => visibleEntity(bot, e, range))
            .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position));
        const entities = seen
            .slice(0, 40)
            .map(e => ({ id: e.id, name: e.name, username: e.username, position: position(e.position) }));
        const heard = heardHostiles(bot, new Set(seen));
        const state = {
            capturedAt: new Date().toISOString(),
            player: bot.username,
            position: position(bot.entity.position),
            yaw: bot.entity.yaw,
            pitch: bot.entity.pitch,
            health: bot.health,
            food: bot.food,
            oxygen: bot.oxygenLevel,
            ...(bot.isSleeping ? { inBed: true } : {}),
            gameMode: bot.game?.gameMode,
            timeOfDay: bot.time?.timeOfDay,
            raining: bot.isRaining,
            inventory: inventory(bot),
            blocks,
            terrain: terrainSurvey(bot, perception, Math.min(range, 24)),
            recentNavigation: navigationHistory(bot),
            ...(approvedWheat.length ? { homeCrops: observeApprovedCrops(bot, approvedWheat) } : {}),
            entities,
            ...(heard.length ? { heardHostiles: heard } : {}),
            ...hostileCounts(bot),
            visibility: `360-degree local line-of-sight survey; not a chunk or hidden-entity scan. heardHostiles: hostile mobs out of sight but within ${HEARING_RANGE} blocks (heard through walls; the position is where the sound comes from). None listed: none that close. hostilesWithin32: count of every hostile mob within ${AWARE_RANGE} blocks, seen or not.`,
            ...(mailbox ? { messaging: mailbox.summary(), recentPublicChat: mailbox.recentChat() } : {}),
        };
        let frame;
        if (image) {
            if (!captureFrame) state.imageError = 'Fresh first-person camera unavailable.';
            else {
                try {
                    frame = await captureFrame({ signal });
                    if (!frame?.data || !['image/png', 'image/jpeg', 'image/webp'].includes(frame.mimeType))
                        throw new Error('Camera returned no usable image.');
                    const { data, ...metadata } = frame;
                    state.camera = metadata;
                } catch (error) {
                    state.imageError = String(error.message);
                    frame = undefined;
                }
            }
        }
        if (signal?.aborted) throw abortError('Observation cancelled');
        return { state, frame };
    };
}
