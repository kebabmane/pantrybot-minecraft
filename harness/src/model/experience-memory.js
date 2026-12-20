import { mkdirSync, readFileSync, lstatSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

// Shadow recorder. No model text, tool result, arguments, chat, display names, NBT or coordinates are persisted.
const ITEMS = new Set([
    'oak_log',
    'birch_log',
    'spruce_log',
    'jungle_log',
    'acacia_log',
    'dark_oak_log',
    'cherry_log',
    'mangrove_log',
    'pale_oak_log',
    'cobblestone',
    'stone',
    'dirt',
    'bread',
    'wheat',
    'wheat_seeds',
]);
const TOOLS = new Set([
    'gather',
    'go_to',
    'break_block',
    'place',
    'craft',
    'eat',
    'observe_world',
    'move',
    'break_area',
]);
const FAILURE = new Set(['timeout', 'path_blocked', 'validation', 'cancellation', 'unknown']);
const BREAKS = new Set([
    'spawn',
    'death',
    'player_stop',
    'stopping',
    'kicked',
    'connection_error',
    'late_mutation_refused',
    'unsafe_action',
    'world_change',
    'reconnect',
]);
const LIMIT = 64,
    TTL = 300_000,
    WINDOW = 90_000,
    FRESH = 10_000;
const number = n => typeof n === 'number' && Number.isFinite(n);
const count = n => Number.isSafeInteger(n) && n >= 0 && n <= 8192;
const timestamp = t =>
    typeof t === 'string' && /^\d{4}-\d\d-\d\dT/.test(t) && Number.isFinite(Date.parse(t)) ? Date.parse(t) : null;
const identity = e => (typeof e === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(e) ? e : null);
function inventory(e) {
    if (!Array.isArray(e?.inventory) || e.inventory.length > 64) return null;
    if (!number(e.health) || e.health < 0 || e.health > 20 || !number(e.food) || e.food < 0 || e.food > 20) return null;
    if (![e.position?.x, e.position?.y, e.position?.z].every(n => number(n) && Math.abs(n) < 30000000)) return null;
    const result = Object.create(null);
    for (const i of e.inventory)
        if (i && ITEMS.has(i.name) && count(i.count)) result[i.name] = (result[i.name] ?? 0) + i.count;
    return result;
}
function safeStored(c) {
    if (
        !c ||
        c.kind !== 'inventory_delta' ||
        c.attribution !== 'tentative' ||
        !ITEMS.has(c.item) ||
        !count(c.count) ||
        !count(c.delta) ||
        c.delta === 0 ||
        !TOOLS.has(c.tool) ||
        !identity(c.epoch) ||
        !identity(c.actionId) ||
        !number(c.at) ||
        !number(c.expiresAt) ||
        c.expiresAt - c.at !== TTL
    )
        return null;
    return {
        kind: 'inventory_delta',
        attribution: 'tentative',
        item: c.item,
        count: c.count,
        delta: c.delta,
        tool: c.tool,
        epoch: c.epoch,
        actionId: c.actionId,
        at: c.at,
        expiresAt: c.expiresAt,
    };
}

/** Synchronous, fail-quiet recorder; call only at observation/tool/dig/place/lifecycle milestones. */
export function createExperienceMemory({
    file,
    clock = Date.now,
    enabled = true,
    epoch = randomUUID(),
    mode = 'shadow',
} = {}) {
    let currentEpoch = identity(epoch) ?? randomUUID();
    let baseline = null,
        pending = null,
        ambiguous = false;
    let candidates = [];
    const activeCandidates = new Set(); // Saved historical candidates never gain read authority on restart.
    const now = () => {
        try {
            const n = clock();
            return number(n) ? n : Date.now();
        } catch {
            return Date.now();
        }
    };
    try {
        if (enabled && typeof file === 'string' && file && lstatSync(file).isFile() && lstatSync(file).size <= 65536) {
            const raw = readFileSync(file);
            if (raw.length <= 65536) {
                const stored = JSON.parse(raw.toString('utf8'));
                if (stored.schema === 'experience-shadow-v1' && Array.isArray(stored.candidates))
                    candidates = stored.candidates.slice(-LIMIT).map(safeStored).filter(Boolean);
            }
        }
    } catch {
        /* absent, corrupt, inaccessible or symlink: never affect gameplay */
    }
    const save = () => {
        if (!enabled || typeof file !== 'string' || !file) return;
        let temp;
        try {
            try {
                if (lstatSync(file).isSymbolicLink()) return;
            } catch {
                /* new file */
            }
            mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
            temp = `${file}.${randomUUID()}.tmp`;
            writeFileSync(temp, JSON.stringify({ schema: 'experience-shadow-v1', candidates }), {
                mode: 0o600,
                flag: 'wx',
            });
            renameSync(temp, file);
        } catch {
            if (temp) {
                try {
                    unlinkSync(temp);
                } catch {
                    /* best effort */
                }
            }
        }
    };
    const invalidate = (next = randomUUID()) => {
        baseline = pending = null;
        ambiguous = false;
        currentEpoch = identity(next) ?? randomUUID();
        activeCandidates.clear();
        // Old epochs remain bounded audit evidence, never eligible for context.
    };
    function record(e) {
        if (!enabled) return;
        try {
            if (!e || typeof e !== 'object') return;
            if (BREAKS.has(e.event)) {
                invalidate();
                return;
            }
            if (!['observation', 'tool', 'dig', 'place'].includes(e.event)) return;
            const at = timestamp(e.time) ?? now();
            if (e.event === 'observation') {
                const value = inventory(e);
                if (
                    pending &&
                    !ambiguous &&
                    value &&
                    baseline &&
                    at >= pending.at &&
                    at - pending.at <= WINDOW &&
                    pending.at >= baseline.at &&
                    pending.at - baseline.at <= WINDOW
                ) {
                    // Difference is measured, attribution is NOT verified: humans/parallel world actors may contribute.
                    if (pending.tool === 'gather' || pending.tool === 'break_block' || pending.tool === 'craft') {
                        for (const item of Object.keys(value)) {
                            const delta = value[item] - (baseline.value[item] ?? 0);
                            if (delta <= 0) continue;
                            const c = {
                                kind: 'inventory_delta',
                                attribution: 'tentative',
                                item,
                                count: value[item],
                                delta,
                                tool: pending.tool,
                                epoch: currentEpoch,
                                actionId: pending.id,
                                at,
                                expiresAt: at + TTL,
                            };
                            candidates.push(c);
                            activeCandidates.add(c);
                        }
                        if (candidates.length > LIMIT) {
                            for (const dropped of candidates.slice(0, -LIMIT)) activeCandidates.delete(dropped);
                            candidates = candidates.slice(-LIMIT);
                        }
                        if (candidates.length && candidates.at(-1).at === at) save();
                    }
                }
                baseline = value ? { value, at } : null;
                pending = null;
                ambiguous = false;
            } else if (e.event === 'tool') {
                if (
                    !TOOLS.has(e.tool) ||
                    typeof e.success !== 'boolean' ||
                    (e.timeMs !== undefined && (!number(e.timeMs) || e.timeMs < 0 || e.timeMs > 120000))
                ) {
                    baseline = pending = null;
                    ambiguous = false;
                    return;
                }
                if (pending) {
                    ambiguous = true;
                    return;
                }
                if (!baseline || at < baseline.at || at - baseline.at > WINDOW) return;
                // Local opaque provenance: even a native actionId could be user/model-controlled text.
                const id = randomUUID();
                pending = {
                    tool: e.tool,
                    id,
                    at,
                    success: e.success,
                    failureCode: FAILURE.has(e.failureCode) ? e.failureCode : null,
                };
            }
            // Dig/place callbacks are historical events; not independent proof of durable world state.
        } catch {
            baseline = pending = null;
            ambiguous = false;
        }
    }
    function context(snapshot) {
        if (!enabled || mode !== 'low-risk') return null;
        try {
            if (snapshot?.epoch !== currentEpoch) return null;
            const observedAt = timestamp(snapshot.observedAt),
                t = now();
            if (observedAt === null || observedAt > t || t - observedAt > FRESH) return null;
            const actual = inventory(snapshot);
            if (!actual) return null;
            const c = candidates.findLast(
                x =>
                    activeCandidates.has(x) &&
                    x.epoch === currentEpoch &&
                    x.at <= observedAt &&
                    t < x.expiresAt &&
                    actual[x.item] === x.count,
            );
            return c
                ? {
                      kind: 'inventory_observation',
                      item: c.item,
                      count: actual[c.item],
                      requiresFreshCheck: true,
                      authority: 'none',
                  }
                : null;
        } catch {
            return null;
        }
    }
    return {
        record,
        context,
        resetEpoch: invalidate,
        inspect: () => ({ schema: 'experience-shadow-v1', candidates: candidates.map(c => ({ ...c })) }),
    };
}
