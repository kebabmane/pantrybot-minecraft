import { readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, basename, join } from 'node:path';
import { Vec3 } from 'vec3';

const short = (value, limit) => (typeof value === 'string' ? value.trim().slice(0, limit) : '');
const validLocation = p => p && [p.x, p.y, p.z].every(n => Number.isSafeInteger(n) && Math.abs(n) < 30000000);
const validGoal = g =>
    g &&
    Number.isSafeInteger(g.id) &&
    g.id >= 0 &&
    typeof g.text === 'string' &&
    !!g.text.trim() &&
    g.text.length <= 500 &&
    typeof g.from === 'string' &&
    !!g.from.trim() &&
    g.from.length <= 40;
const cleanGoal = g => ({ id: g.id, text: g.text, from: g.from, ...(g.own === true ? { own: true } : {}) });
const OWN_DONE = 'done on own initiative';
// The legacy review status stays readable in saved memory; new completions are simply reported.
const REPORTED = 'reported complete';
const LEGACY_REPORTED = 'reported complete; awaiting human review';
const STATUSES = [REPORTED, LEGACY_REPORTED, 'confirmed complete', 'superseded', OWN_DONE];
const DEATHS_MAX = 6;
const DEATH_MEMORY_MS = 12 * 3600000;
const floorLocation = p =>
    p && [p.x, p.y, p.z].every(Number.isFinite) ? { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) } : null;
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const shortList = (value, limit, length) =>
    Array.isArray(value)
        ? value.filter(v => typeof v === 'string' && v.trim() && v.length <= length).slice(-limit)
        : [];
// Breadcrumbs: one waypoint per TRAIL_STEP blocks travelled away from home, reset near home or on respawn.
const TRAIL_STEP = 24,
    TRAIL_MAX = 32,
    HOME_RADIUS = 16;
const validNote = s =>
    typeof s === 'string' &&
    s.length <= 180 &&
    !!s.trim() &&
    !/^Observed (?:dug|placed) (?:air|cave_air|void_air)$/.test(s);
const entry = g => ({ ...cleanGoal(g), journal: g.journal ?? [], unverified: g.unverified ?? [] });
const cleanEntry = g => ({
    ...cleanGoal(g),
    journal: Array.isArray(g.journal) ? g.journal.filter(validNote).slice(-8) : [],
    unverified: Array.isArray(g.unverified) ? g.unverified.filter(validNote).slice(-4) : [],
});
// An intentionally small private index, never a replacement for the existing plan or conversation.
export function createWorkMemory(file) {
    let state = {
        version: 1,
        goal: null,
        pending: [],
        deferred: [],
        history: [],
        activity: [],
        autonomousNotes: [],
        journal: [],
        unverified: [],
        location: null,
        paused: false,
        pausedThrough: 0,
        lastId: 0,
        home: null,
        trail: [],
        standing: [],
        helperWakes: [],
        unreported: [],
        deaths: [],
    };
    try {
        const loaded = JSON.parse(readFileSync(file, 'utf8'));
        if (loaded?.version === 1 && (loaded.goal === null || validGoal(loaded.goal))) {
            const goals = Array.isArray(loaded.pending)
                ? loaded.pending
                      .filter(validGoal)
                      .slice(-8)
                      .map(g => ({
                          ...cleanGoal(g),
                          journal: Array.isArray(g.journal) ? g.journal.filter(validNote).slice(-8) : [],
                          unverified: Array.isArray(g.unverified) ? g.unverified.filter(validNote).slice(-4) : [],
                      }))
                : [];
            state = {
                version: 1,
                goal: loaded.goal ? cleanGoal(loaded.goal) : null,
                pending: goals,
                deferred: Array.isArray(loaded.deferred)
                    ? loaded.deferred
                          .filter(validGoal)
                          .slice(0, 8)
                          .map(g => ({ ...cleanEntry(g), reason: short(g.reason, 180) }))
                    : [],
                history: Array.isArray(loaded.history)
                    ? loaded.history
                          .filter(g => validGoal(g) && STATUSES.includes(g.status))
                          .slice(0, 8)
                          .map(g => ({ ...cleanEntry(g), status: g.status === LEGACY_REPORTED ? REPORTED : g.status }))
                    : [],
                activity: Array.isArray(loaded.activity) ? loaded.activity.filter(validNote).slice(-8) : [],
                autonomousNotes: Array.isArray(loaded.autonomousNotes)
                    ? loaded.autonomousNotes.filter(validNote).slice(-4)
                    : [],
                journal: Array.isArray(loaded.journal) ? loaded.journal.filter(validNote).slice(-8) : [],
                unverified: Array.isArray(loaded.unverified) ? loaded.unverified.filter(validNote).slice(-4) : [],
                location: validLocation(loaded.location)
                    ? { x: loaded.location.x, y: loaded.location.y, z: loaded.location.z }
                    : null,
                paused: loaded.paused === true,
                pausedThrough:
                    Number.isSafeInteger(loaded.pausedThrough) && loaded.pausedThrough >= 0 ? loaded.pausedThrough : 0,
                lastId: Number.isSafeInteger(loaded.lastId) && loaded.lastId >= 0 ? loaded.lastId : 0,
                home: validLocation(loaded.home) ? { x: loaded.home.x, y: loaded.home.y, z: loaded.home.z } : null,
                trail: Array.isArray(loaded.trail)
                    ? loaded.trail
                          .filter(validLocation)
                          .slice(-TRAIL_MAX)
                          .map(p => ({ x: p.x, y: p.y, z: p.z }))
                    : [],
                standing: Array.isArray(loaded.standing)
                    ? loaded.standing
                          .filter(t => t && validGoal({ id: 0, text: t.text, from: t.from }) && t.text.length <= 160)
                          .slice(-8)
                          .map(t => ({ text: t.text, from: t.from }))
                    : [],
                helperWakes: Array.isArray(loaded.helperWakes)
                    ? loaded.helperWakes.filter(Number.isSafeInteger).slice(-1440)
                    : [],
                unreported: shortList(loaded.unreported, 6, 500),
                deaths: Array.isArray(loaded.deaths)
                    ? loaded.deaths
                          .filter(d => validLocation(d) && Number.isSafeInteger(d.at) && typeof d.by === 'string')
                          .slice(-DEATHS_MAX)
                          .map(d => ({ x: d.x, y: d.y, z: d.z, by: short(d.by, 40), at: d.at }))
                    : [],
            };
            state.lastId = Math.max(
                state.lastId,
                state.goal?.id ?? 0,
                ...state.pending.map(g => g.id),
                ...state.deferred.map(g => g.id),
                ...state.history.map(g => g.id),
            );
        }
    } catch (error) {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
    let inventorySignature = null;
    const save = () => {
        const temp = join(dirname(file), `.${basename(file)}.${process.pid}.tmp`);
        try {
            writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
            renameSync(temp, file);
        } catch (error) {
            try {
                unlinkSync(temp);
            } catch {}
            throw error;
        }
    };
    return {
        get activeGoal() {
            return state.goal;
        },
        get isPaused() {
            return state.paused;
        },
        // Only a player message sent after the stop may lift it.
        get pausedThrough() {
            return state.paused ? state.pausedThrough : 0;
        },
        resumeWork() {
            return !state.paused ? (state.goal?.text ?? '') : '';
        },
        get home() {
            return state.home;
        },
        get isIdle() {
            return !state.goal && !state.paused;
        },
        assign({ id = 0, text, from, queue = false, own = false }) {
            // Meaning is the model's call; code enforces bounds and one goal per message so restart replays cannot duplicate.
            if (!validGoal({ id, text, from }) || (id > 0 && id <= state.lastId)) return false;
            // Own-initiative work is only for idle time and always gives way to a family request.
            if (own && (state.goal || state.paused)) return false;
            if (own && [...state.pending, ...state.deferred].some(g => g.id === 0 && g.text === text.trim()))
                return false;
            const goal = {
                id: own ? 0 : id,
                text: short(text, 500),
                from: short(from, 40),
                ...(own ? { own: true } : {}),
            };
            if (queue && state.goal) {
                if (state.pending.length >= 8) return false;
                state.pending = [...state.pending, entry(goal)];
            } else {
                if (state.goal) {
                    const shifted = [
                        entry({ ...state.goal, journal: state.journal, unverified: state.unverified }),
                        ...state.pending,
                    ];
                    if (shifted.length > 8)
                        state.history = [{ ...shifted.pop(), status: 'superseded' }, ...state.history].slice(0, 8);
                    state.pending = shifted;
                }
                state.goal = goal;
                state.journal = [];
                state.unverified = [];
            }
            state.lastId = Math.max(state.lastId, id);
            state.paused = false;
            save();
            return true;
        },
        revise({ goalId, text, messageId, previousGoal }) {
            if (!Number.isSafeInteger(messageId) || messageId <= state.lastId)
                throw new Error('That player message already changed work, or is stale');
            if (
                !Number.isSafeInteger(goalId) ||
                goalId < 0 ||
                typeof text !== 'string' ||
                !text.trim() ||
                text.length > 500
            )
                throw new Error('A valid goalId and replacement goal (1-500 chars) are required');
            if (previousGoal !== undefined && (typeof previousGoal !== 'string' || !previousGoal.trim()))
                throw new Error('previousGoal must identify the existing job');
            const available = [...(state.goal ? [state.goal] : []), ...state.pending, ...state.deferred];
            const matches = available.filter(
                g => g.id === goalId && (previousGoal === undefined || g.text === previousGoal),
            );
            if (matches.length !== 1) throw new Error('Select one existing goalId; use previousGoal if ambiguous');
            const target = matches[0],
                replacement = text.trim();
            if (target.id === 0 && available.some(g => g !== target && g.id === 0 && g.text === replacement))
                throw new Error('That own-job identity already exists');
            const oldText = target.text,
                oldId = state.lastId;
            target.text = replacement;
            state.lastId = messageId;
            try {
                save();
            } catch (error) {
                target.text = oldText;
                state.lastId = oldId;
                throw error;
            }
            return target;
        },
        defer({ goalId, goal, reason }) {
            if (state.paused) throw new Error('Work is paused; only a newer player request may resume it');
            if (!state.goal || state.goal.id !== goalId || state.goal.text !== goal)
                throw new Error('Deferral must name the current goalId and exact goal');
            if (!short(reason, 180) || typeof reason !== 'string' || reason.length > 180)
                throw new Error('A reason (1-180 chars) is required');
            if (state.deferred.length >= 8) throw new Error('Deferred work is full; select existing work first');
            state.deferred.push({
                ...entry({ ...state.goal, journal: state.journal, unverified: state.unverified }),
                reason: reason.trim(),
            });
            state.goal = null;
            state.journal = [];
            state.unverified = [];
            save();
        },
        activate({ goalId, goal }) {
            if (state.paused) throw new Error('Work is paused; only a newer player request may resume it');
            if (state.goal) throw new Error('Defer or finish the active goal before selecting another');
            if (!Number.isSafeInteger(goalId) || goalId < 0) throw new Error('A valid goalId is required');
            const matches = [state.pending, state.deferred].flatMap(list =>
                list.filter(g => g.id === goalId && (!goal || g.text === goal)).map(g => ({ list, goal: g })),
            );
            if (matches.length !== 1)
                throw new Error('Select one available goalId; include exact goal text if ambiguous');
            const selected = matches[0];
            selected.list.splice(selected.list.indexOf(selected.goal), 1);
            state.goal = cleanGoal(selected.goal);
            state.journal = selected.goal.journal ?? [];
            state.unverified = selected.goal.unverified ?? [];
            save();
            return state.goal;
        },
        resume() {
            if (state.paused) {
                state.paused = false;
                save();
                return true;
            }
            return false;
        },
        pause(throughId = 0) {
            state.paused = true;
            if (Number.isSafeInteger(throughId)) state.pausedThrough = Math.max(state.pausedThrough, throughId);
            save();
        },
        update({ progress, location, complete = false, verified = true }) {
            if (!state.goal && verified) throw new Error('No active assignment');
            // A completed resource/tool action cannot imply project completion.
            if (complete) throw new Error('Project completion requires explicit goal identity via finish');
            if (short(progress, 180)) {
                const key = !state.goal ? 'autonomousNotes' : verified ? 'journal' : 'unverified';
                state[key] = [...state[key], short(progress, 180)].slice(verified ? -8 : -4);
            }
            if (validLocation(location)) state.location = { x: location.x, y: location.y, z: location.z };
            save();
        },
        finish({ goalId, goal }) {
            if (!state.goal || goalId !== state.goal.id || goal !== state.goal.text)
                throw new Error('Completion must name the current project and goalId exactly');
            const status = state.goal.own ? OWN_DONE : REPORTED;
            state.history = [
                { ...entry({ ...state.goal, journal: state.journal, unverified: state.unverified }), status },
                ...state.history,
            ].slice(0, 8);
            if (state.goal.own) state.unreported = [...state.unreported, state.goal.text].slice(-6);
            state.goal = null;
            state.journal = [];
            state.unverified = [];
            save();
            return status;
        },
        review({ goalId, confirmed = true }) {
            const old = state.history.find(g => g.id === goalId && [REPORTED, LEGACY_REPORTED].includes(g.status));
            if (!old) return false;
            if (confirmed) {
                old.status = 'confirmed complete';
            } else {
                state.history = state.history.filter(g => g !== old);
                if (state.goal)
                    state.pending = [
                        entry({ ...state.goal, journal: state.journal, unverified: state.unverified }),
                        ...state.pending,
                    ].slice(0, 8);
                state.goal = cleanGoal(old);
                state.journal = old.journal;
                state.unverified = old.unverified;
                state.paused = false;
            }
            save();
            return true;
        },
        recordEvidence(kind, block, location) {
            if (
                !['placed', 'dug'].includes(kind) ||
                !/^[a-z0-9_]{1,60}$/.test(block) ||
                ['air', 'cave_air', 'void_air'].includes(block)
            )
                return;
            const observation = `Observed ${kind} ${block}`;
            state.activity = [...state.activity, observation].slice(-8);
            if (state.goal) this.update({ progress: observation, location, verified: true });
            else {
                if (validLocation(location)) state.location = { x: location.x, y: location.y, z: location.z };
                save();
            }
        },
        recordInventory(items) {
            if (!Array.isArray(items)) return;
            const counts = new Map();
            for (const item of items.slice(0, 64)) {
                if (
                    !item ||
                    !/^[a-z0-9_]{1,60}$/.test(item.name) ||
                    !Number.isSafeInteger(item.count) ||
                    item.count < 1 ||
                    item.count > 8192
                )
                    continue;
                const total = (counts.get(item.name) ?? 0) + item.count;
                if (total > 8192) return;
                counts.set(item.name, total);
            }
            const entries = [...counts].sort(([a], [b]) => a.localeCompare(b));
            const signature = JSON.stringify(entries);
            if (signature === inventorySignature) return;
            inventorySignature = signature;
            const observation = short(
                `Inventory observed: ${entries.map(([name, count]) => `${name}=${count}`).join(', ') || 'empty'}`,
                180,
            );
            if (state.activity.at(-1) !== observation) state.activity = [...state.activity, observation].slice(-8);
            if (state.goal) this.update({ progress: observation, verified: true });
            else save();
        },
        setHome(position) {
            const home = floorLocation(position);
            if (!validLocation(home)) return null;
            state.home = home;
            state.trail = [];
            save();
            return home;
        },
        recordPosition(position) {
            const here = floorLocation(position);
            if (!validLocation(here)) return;
            if (!state.home) return;
            const before = state.trail.length;
            if (distance(here, state.home) <= HOME_RADIUS) state.trail = [];
            else if (distance(here, state.trail.at(-1) ?? state.home) >= TRAIL_STEP) {
                state.trail = [...state.trail, here];
                // Thin the oldest half rather than dropping the way back entirely.
                if (state.trail.length > TRAIL_MAX)
                    state.trail = state.trail.filter((_, i) => i >= TRAIL_MAX / 2 || i % 2 === 1);
            }
            if (state.trail.length !== before) save();
        },
        // Where and how the bot died, so it avoids walking back into the same danger unprepared.
        recordDeath({ position, by, at = Date.now() } = {}) {
            const place = floorLocation(position);
            if (!place) return;
            state.deaths = [...state.deaths, { ...place, by: short(by || 'unknown', 40), at }].slice(-DEATHS_MAX);
            save();
        },
        // Respawning or being moved elsewhere invalidates the breadcrumbs back home.
        resetTrail() {
            if (!state.trail.length) return;
            state.trail = [];
            save();
        },
        addStanding(text, from) {
            const target = { text: short(text, 160), from: short(from, 40) };
            if (!validGoal({ id: 0, ...target })) return false;
            if (state.standing.some(t => t.text.toLowerCase() === target.text.toLowerCase())) return false;
            if (state.standing.length >= 8) return false;
            state.standing = [...state.standing, target];
            save();
            return true;
        },
        dropStanding(text) {
            const needle = short(text, 160).toLowerCase();
            const kept = state.standing.filter(t => !needle || !t.text.toLowerCase().includes(needle));
            if (kept.length === state.standing.length) return false;
            state.standing = kept;
            save();
            return true;
        },
        takeHelperWake(now, cap) {
            state.helperWakes = state.helperWakes.filter(t => t > now - 86400000);
            if (state.helperWakes.length >= cap) return false;
            state.helperWakes = [...state.helperWakes, now];
            save();
            return true;
        },
        takeUnreported() {
            const done = state.unreported;
            if (!done.length) return [];
            state.unreported = [];
            save();
            return done;
        },
        clear() {
            if (state.goal)
                state.history = [
                    {
                        ...entry({ ...state.goal, journal: state.journal, unverified: state.unverified }),
                        status: 'superseded',
                    },
                    ...state.history,
                ].slice(0, 8);
            state.history = [...state.pending.map(g => ({ ...g, status: 'superseded' })), ...state.history].slice(0, 8);
            state.goal = null;
            state.pending = [];
            state.deferred = [];
            state.journal = [];
            state.unverified = [];
            state.paused = false;
            save();
        },
        context() {
            const home = state.home
                ? `\nHome: ${state.home.x},${state.home.y},${state.home.z}.${
                      state.trail.length
                          ? ` Route home (go_to in this order): ${[...state.trail]
                                .reverse()
                                .map(p => `${p.x},${p.y},${p.z}`)
                                .concat(`${state.home.x},${state.home.y},${state.home.z}`)
                                .join(' > ')
                                .slice(0, 400)}.`
                          : ''
                  }`
                : '\nHome: not set. When at the family base, call manage_work set_home.';
            const now = Date.now();
            const dangers = state.deaths.filter(d => now - d.at < DEATH_MEMORY_MS);
            const deaths = dangers.length
                ? `\nRecent deaths (avoid these areas unless you have armour, full food and daylight): ${dangers
                      .map(
                          d =>
                              `near ${d.x},${d.y},${d.z} by ${d.by} ${Math.max(1, Math.round((now - d.at) / 60000))} min ago`,
                      )
                      .join('; ')}.`
                : '';
            // Dropped items stay on the ground for 5 minutes: worth fetching if the place is safe now.
            const fresh = state.deaths.filter(d => now - d.at < 300000).at(-1);
            const recover = fresh
                ? `\nYou died ${Math.max(0, Math.round((now - fresh.at) / 60000))} min ago at ${fresh.x},${fresh.y},${fresh.z}; everything you carried is on the ground there and disappears about 5 minutes after the death. Go back for it now only if it is safe (daylight, the mob gone, health and food recovered).`
                : '';
            const standing = state.standing.length
                ? `\nStanding family stock targets: ${state.standing.map(t => `${t.text} (${t.from})`).join('; ')}.`
                : '';
            const who = state.goal
                ? state.goal.own
                    ? 'your own initiative'
                    : `family request from ${state.goal.from}`
                : '';
            const where = state.location
                ? `\nLast recorded location: ${state.location.x},${state.location.y},${state.location.z} (verify before travel).`
                : '';
            const available = (label, goals) =>
                goals.length
                    ? `\n${label}: ${goals.map(g => `${g.text} (goalId ${g.id})${g.from ? ` from ${g.from}` : ''}${g.reason ? ` [deferred: ${g.reason}]` : ''}${g.journal?.length ? ` [last observed: ${g.journal.at(-1).slice(0, 100)}]` : g.unverified?.length ? ` [last note, unverified: ${g.unverified.at(-1).slice(0, 100)}]` : ''}`).join('; ')}.\n`
                    : '';
            const recent = state.history
                .slice(0, 3)
                .map(
                    g =>
                        `${g.text} [${g.status}; observed: ${g.journal.join('; ') || 'none'}; unverified notes: ${g.unverified.join('; ') || 'none'}]`,
                )
                .join(' | ')
                .slice(0, 1200);
            return (
                `Private work memory (notes, not verified current world state):\nCurrent goal: ${state.goal ? `${state.goal.text} (${who})` : 'none'}\nCurrent goalId: ${state.goal?.id ?? 'none'}\n` +
                `Status: ${state.paused ? 'paused by player; do not act until explicit resume' : state.goal ? 'active' : 'no active project'}. ` +
                `Resources and tools gathered for this goal are steps within it, not new goals.\n` +
                `${available('Queued work', state.pending)}${available('Deferred work', state.deferred)}${where}${home}${deaths}${recover}${standing}\n` +
                `${recent ? `Recent prior projects (observations are historical, not current world proof): ${recent}.\n` : ''}` +
                `Recent factual progress (observed events only): ${(state.journal.join('; ') || 'none recorded').slice(0, 600)}.` +
                `${state.unverified.length ? `\nUnverified agent notes (check before trusting): ${state.unverified.join('; ').slice(0, 300)}.` : ''}` +
                `${state.activity.length ? `\nRecent observed activity (historical events, not current state): ${state.activity.join('; ').slice(0, 500)}.` : ''}` +
                `${state.autonomousNotes.length ? `\nUnverified autonomous notes: ${state.autonomousNotes.join('; ').slice(0, 300)}.` : ''}`
            ).slice(0, 16000);
        },
    };
}

export function createWorkJournalTool(memory, position, { onComplete } = {}) {
    return {
        name: 'record_work',
        label: 'Private work journal',
        description:
            'Record a private unverified human-project or autonomous work note. Only when the entire human project is done, complete:true with exact current goalId and goal archives it as reported complete; a resource subtask never completes the project. Never copy private DM content to public chat.',
        parameters: {
            type: 'object',
            additionalProperties: false,
            required: ['progress'],
            properties: {
                progress: { type: 'string', maxLength: 180 },
                complete: { type: 'boolean' },
                goalId: { type: 'integer', minimum: 0 },
                goal: { type: 'string', maxLength: 500 },
            },
        },
        execute: async (_id, args, signal) => {
            signal?.throwIfAborted();
            if (
                !args ||
                typeof args.progress !== 'string' ||
                !args.progress.trim() ||
                args.progress.length > 180 ||
                (args.complete !== undefined && typeof args.complete !== 'boolean')
            )
                throw new Error('A progress note (1-180 chars) and optional boolean complete are required');
            if (args.complete && (!Number.isSafeInteger(args.goalId) || !args.goal))
                throw new Error('Completion requires goalId and goal naming the whole current project');
            if (args.complete && (memory.activeGoal?.id !== args.goalId || memory.activeGoal?.text !== args.goal))
                throw new Error('Completion must match the current project, not a resource subtask');
            const p = position();
            memory.update({
                progress: args.progress,
                verified: false,
                location: p ? { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) } : null,
            });
            const status = args.complete ? memory.finish({ goalId: args.goalId, goal: args.goal }) : null;
            if (status) onComplete?.(status);
            return {
                content: [
                    {
                        type: 'text',
                        text: !args.complete
                            ? 'Unverified private note saved.'
                            : status === 'done on own initiative'
                              ? 'Own job done; it will be reported when the family returns. Choose available work with manage_work activate or own, or standby.'
                              : 'Project reported complete. Choose the next available goal with manage_work activate, choose own work, or standby. This is not verified world completion.',
                    },
                ],
            };
        },
    };
}

const CITED = new Set(['assign', 'queue', 'resume', 'pause', 'revise', 'keep_stocked', 'drop_stocked']);
// The model interprets messages and chooses idle work; code requires family actions to cite a real player request.
export function createWorkAssignmentTool(
    memory,
    { request, onAccepted, onPausing, onHome, position, self = 'PantryBot' },
) {
    return {
        name: 'manage_work',
        label: 'Manage work',
        description:
            "Manage your work. For a player's message that asks for work, cite its messageId: assign makes it the current family project (the previous one is queued), queue adds it after the current project, resume continues paused work. revise updates an existing active, queued or deferred job per a new player instruction: cite messageId, target goalId and the replacement goal; use previousGoal to disambiguate own jobs sharing id0. It preserves progress and pause state, without queuing the obsolete wording. pause makes a player’s conversational stop request sticky (cite messageId). defer saves the current goal and progress without completion: give its goalId, exact goal text and your reason. activate selects a queued or deferred goal by goalId (include exact goal text if multiple own goals share id 0); defer/finish the current goal first. You decide when blocked work should wait and what else is useful. keep_stocked records a standing stock target the family asked for (e.g. 'keep 16 bread'); drop_stocked removes one. Write goal as a short self-contained job (what, where, how much) combining that player's recent messages. own records work you chose when no goal is active; consider queued/deferred family needs first, and do useful preparation while they are blocked (no messageId). set_home records your current position as home (cite the player's message if a home is already set). Do not use this for greetings, questions, status checks, permissions or information, nor for resources the current project needs.",
        parameters: {
            type: 'object',
            additionalProperties: false,
            required: ['action'],
            properties: {
                action: {
                    type: 'string',
                    enum: [
                        'assign',
                        'queue',
                        'resume',
                        'own',
                        'keep_stocked',
                        'drop_stocked',
                        'set_home',
                        'pause',
                        'defer',
                        'activate',
                        'revise',
                    ],
                },
                messageId: { type: 'integer', minimum: 1 },
                goalId: { type: 'integer', minimum: 0 },
                previousGoal: { type: 'string', minLength: 1, maxLength: 500 },
                reason: { type: 'string', minLength: 1, maxLength: 180 },
                goal: { type: 'string', maxLength: 500 },
            },
        },
        execute: async (_id, args, signal) => {
            signal?.throwIfAborted();
            const action = args?.action;
            if (!CITED.has(action) && !['own', 'set_home', 'defer', 'activate'].includes(action))
                throw new Error('Unknown action');
            const cited = Number.isSafeInteger(args.messageId) ? request(args.messageId) : null;
            if ((CITED.has(action) || (action === 'set_home' && memory.home)) && !cited)
                throw new Error("messageId must be a player's request you received in a wake event");
            if (CITED.has(action) && memory.isPaused && args.messageId <= memory.pausedThrough)
                throw new Error('Paused by a player stop: only a message sent after the stop can lift it');
            const goal = typeof args.goal === 'string' ? args.goal.trim() : '';
            if (
                ['assign', 'queue', 'own', 'revise', 'keep_stocked', 'drop_stocked'].includes(action) &&
                (!goal || goal.length > 500)
            )
                throw new Error('goal (1-500 chars) is required for this action');
            let text;
            if (action === 'pause') {
                onPausing?.(args.messageId);
                memory.pause(args.messageId);
                text =
                    'Work paused by player request. Reply or observe only until a newer player message asks to resume.';
            } else if (action === 'revise') {
                const revised = memory.revise({
                    goalId: args.goalId,
                    text: goal,
                    messageId: args.messageId,
                    previousGoal: args.previousGoal,
                });
                text = `Revised existing goalId ${revised.id}: ${revised.text}. Progress, queue position and pause state preserved; no duplicate job created.`;
            } else if (action === 'defer') {
                memory.defer({ goalId: args.goalId, goal, reason: args.reason });
                text =
                    'Goal deferred without marking it complete. Choose available work with activate, choose own work, or standby.';
            } else if (action === 'activate') {
                const selected = memory.activate({ goalId: args.goalId, goal });
                text = `Selected goalId ${selected.id}: ${selected.text}`;
            } else if (action === 'resume') {
                memory.resume();
                text = memory.activeGoal
                    ? `Resumed: ${memory.activeGoal.text}`
                    : 'Resumed; no active project. Choose available work with activate or choose own work.';
            } else if (action === 'set_home') {
                const home = memory.setHome(position?.());
                if (!home) throw new Error('Current position unavailable');
                text = `Home set to ${home.x},${home.y},${home.z}.`;
                onHome?.(home);
            } else if (action === 'keep_stocked') {
                if (goal.length > 160) throw new Error('A stock target is at most 160 chars');
                if (!memory.addStanding(goal, cited.sender))
                    throw new Error('Not recorded: already listed, or 8 targets exist (drop one first)');
                text = `Standing target recorded: ${goal}`;
            } else if (action === 'drop_stocked') {
                if (!memory.dropStanding(goal)) throw new Error('No standing target matches that text');
                text = 'Standing target removed.';
            } else if (action === 'own') {
                if (!memory.assign({ id: 0, from: self, text: goal, own: true }))
                    throw new Error(
                        'Own work requires no active goal and no player pause; choose existing work with activate when appropriate',
                    );
                text = `Own job recorded (goalId 0): ${memory.activeGoal.text}. Finish it with record_work complete.`;
            } else {
                const accepted = memory.assign({
                    id: args.messageId,
                    from: cited.sender,
                    text: goal,
                    queue: action === 'queue',
                });
                if (!accepted)
                    throw new Error('Not recorded: that message already produced a goal, or the queue is full');
                text =
                    action === 'queue' && memory.activeGoal?.id !== args.messageId
                        ? `Queued after: ${memory.activeGoal.text}`
                        : `Current family project (goalId ${memory.activeGoal.id}): ${memory.activeGoal.text}`;
            }
            if (['assign', 'queue', 'resume'].includes(action)) onAccepted?.();
            return { content: [{ type: 'text', text }] };
        },
    };
}

// Explicit per-cell approval; wheat elsewhere cannot establish ownership.
export function sampleApprovedWheat(bot, approved, { visible }) {
    if (!Array.isArray(approved)) return [];
    return approved.filter(pos => {
        if (![pos?.x, pos?.y, pos?.z].every(Number.isSafeInteger)) return false;
        const block = bot.blockAt(new Vec3(pos.x, pos.y, pos.z));
        return (
            block?.name === 'wheat' &&
            block.position?.x === pos.x &&
            block.position?.y === pos.y &&
            block.position?.z === pos.z &&
            [7, '7'].includes(block.getProperties?.().age) &&
            visible(bot, block, 32)
        );
    });
}

const SAFE_INVENTORY_FOOD = new Set([
    'bread',
    'apple',
    'carrot',
    'potato',
    'baked_potato',
    'beetroot',
    'melon_slice',
    'dried_kelp',
    'sweet_berries',
    'glow_berries',
    'mushroom_stew',
    'beetroot_soup',
    'rabbit_stew',
    'pumpkin_pie',
    'cooked_beef',
    'cooked_porkchop',
    'cooked_chicken',
    'cooked_mutton',
    'cooked_rabbit',
    'cooked_cod',
    'cooked_salmon',
]);

export function hasSafeInventoryFood(items) {
    return (
        Array.isArray(items) &&
        items.some(
            item => item && SAFE_INVENTORY_FOOD.has(item.name) && Number.isSafeInteger(item.count) && item.count > 0,
        )
    );
}

export function standbySurvivalConditions(bot, approvedWheat = []) {
    if (!Number.isFinite(bot.health) || !Number.isFinite(bot.food) || !Number.isFinite(bot.time?.timeOfDay))
        return null;
    const inventory = bot.inventory.items();
    if (!Array.isArray(inventory)) return null;
    return {
        daylight: bot.time.timeOfDay >= 0 && bot.time.timeOfDay < 13000,
        foodAvailable: bot.food < 18 && hasSafeInventoryFood(inventory),
        recovered: bot.health >= 14 && bot.food >= 18,
        matureHomeWheat: sampleApprovedWheat(bot, approvedWheat, { visible: () => true }).length > 0,
    };
}

// Code decides when PantryBot may think about idle work; the model decides what is worth doing.
export const HELPER_CHECK_IN =
    'Work check-in: no active job. Review queued and deferred family work and decide what can make progress now (manage_work activate). Otherwise choose useful work for the family with manage_work own. You decide when to revisit deferred work. Standby if nothing is worth doing.';
const WHEAT_READY = 'Home wheat is ripe (see matureHomeWheat): harvest_wheat and replant.';

export function helperCheckIn(memory, { now, dailyCap, matureWheat = 0 }) {
    if (!memory.isIdle || !memory.takeHelperWake(now, dailyCap)) return null;
    // Ripe home wheat is a concrete job; point the model at it.
    return {
        key: 'helper',
        text: matureWheat > 0 ? `${HELPER_CHECK_IN} ${WHEAT_READY}` : HELPER_CHECK_IN,
    };
}
