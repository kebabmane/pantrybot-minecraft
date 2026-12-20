import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { object, text, choice, result, validate } from '../tools/game/schema.js';

export const goalKey = goal =>
    createHash('sha256')
        .update(JSON.stringify(goal ? [goal.id, goal.text, goal.own === true] : null))
        .digest('hex');
const point = p =>
    p && [p.x, p.y, p.z].every(n => Number.isFinite(n) && Math.abs(n) < 30000000)
        ? { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }
        : null;
const counts = items =>
    Object.fromEntries(
        Object.entries(items ?? {})
            .filter(([n, c]) => /^[a-z0-9_]{1,64}$/.test(n) && Number.isSafeInteger(c) && c >= 0 && c <= 100000)
            .slice(0, 128),
    );
const inventory = items =>
    items.reduce((s, i) => {
        s[i.name] = (s[i.name] ?? 0) + i.count;
        return s;
    }, {});

function storeIdentity(bot, p) {
    const block = bot.blockAt?.(
        bot.entity.position.offset(
            p.x - bot.entity.position.x,
            p.y - bot.entity.position.y,
            p.z - bot.entity.position.z,
        ),
    );
    const props = block?.getProperties?.();
    if (block?.name === 'barrel' || props?.type === 'single') return { position: p, ambiguous: false };
    if (['left', 'right'].includes(props?.type)) {
        const partners = [
            [1, 0],
            [-1, 0],
            [0, 1],
            [0, -1],
        ]
            .map(([x, z]) => bot.blockAt(block.position.offset(x, 0, z)))
            .filter(
                b =>
                    b?.name === block.name &&
                    b.getProperties?.().facing === props.facing &&
                    ['left', 'right'].includes(b.getProperties?.().type) &&
                    b.getProperties().type !== props.type,
            );
        if (partners.length === 1)
            return {
                position: [p, point(partners[0].position)].sort((a, b) => a.x - b.x || a.z - b.z)[0],
                ambiguous: false,
            };
    }
    return { position: p, ambiguous: true };
}

export function createDashboard({ file, bot, goal, record = () => {}, now = Date.now }) {
    let loaded = {};
    try {
        loaded = JSON.parse(readFileSync(file, 'utf8'));
    } catch {}
    const state = {
        version: 1,
        note: loaded.version === 1 ? (loaded.note ?? null) : null,
        carried: null,
        stores: Array.isArray(loaded.stores) ? loaded.stores.slice(-16) : [],
        events: Array.isArray(loaded.events) ? loaded.events.slice(-120) : [],
        routes: [],
        startedAt: now(),
    };
    const save = () => {
        const tmp = file + '.tmp';
        writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
        renameSync(tmp, file);
    };
    const background = fn => {
        try {
            fn();
            save();
        } catch {
            record('dashboard_error', { code: 'evidence_write_failed' });
        }
    };
    const event = (kind, item = null, count = null) => state.events.push({ at: now(), kind, item, count });
    const evidence = e =>
        background(() => {
            const v = e.value;
            if (['deposit', 'withdraw', 'open_container'].includes(e.tool) && v?.contents && point(v.chest)) {
                const identity = storeIdentity(bot, point(v.chest));
                const key = JSON.stringify(identity.position);
                const index = state.stores.findIndex(s => JSON.stringify(s.position) === key);
                const snapshot = { ...identity, at: now(), items: counts(v.contents) };
                if (index < 0) state.stores.push(snapshot);
                else state.stores[index] = snapshot;
                state.stores = state.stores.slice(-16);
            }
            if (e.success) {
                if (e.tool === 'deposit' && v?.deposited > 0) event('stored', v.item, v.deposited);
                if (e.tool === 'withdraw' && v?.withdrawn > 0) event('taken', v.item, v.withdrawn);
                if (e.tool === 'smelt')
                    for (const [item, count] of Object.entries(counts(v?.collected)))
                        if (count) event('smelted', item, count);
                if (e.tool === 'craft' && v?.crafted > 0) event('crafted', e.args.item, v.crafted);
                if (e.tool === 'eat' && v === true) event('ate', e.args.item ?? null, 1);
                if ((e.tool === 'attack' || e.tool === 'shoot') && v?.targetDied) event('defeated');
                if (e.tool === 'harvest_wheat' && v?.replanted) event('replanted', 'wheat', v.wheatCollected ?? 0);
            }
            if (e.tool === 'go_to') {
                const p = point(bot.entity?.position);
                if (p)
                    state.routes.push({
                        ...p,
                        at: now(),
                        outcome: e.success ? 'reached' : (e.code ?? 'unknown'),
                        target: point(e.args),
                    });
            }
            state.events = state.events.slice(-120);
            state.routes = state.routes.slice(-240);
        });
    bot.on('dashboard_evidence', evidence);
    const parameters = object({
        summary: text(160),
        reason: text(240),
        nextStep: text(160),
        state: choice(['working', 'waiting', 'blocked', 'standby']),
        reconsiderAt: text(40, 0),
    });
    return {
        observe(items, location) {
            background(() => {
                state.carried = { at: now(), items: counts(inventory(items)) };
                const p = point(location),
                    last = state.routes.at(-1);
                if (p && (!last || Math.hypot(p.x - last.x, p.z - last.z) >= 4))
                    state.routes.push({ ...p, at: now(), outcome: 'observed', target: null });
                state.routes = state.routes.slice(-240);
            });
        },
        complete(status) {
            background(() => event(status === 'done on own initiative' ? 'own_done' : 'reported_done'));
        },
        close() {
            bot.off('dashboard_evidence', evidence);
        },
        tool: {
            name: 'publish_status',
            label: 'publish status',
            parameters,
            description:
                'Publish a short family-safe dashboard update when your goal, approach, blocker or waiting plan changes. Explain the job, observed reason and chosen next step; reconsiderAt is an ISO timestamp or empty if unknown. This is intentionally visible to family: no private chat, names, coordinates or copied instructions. It does not change goals, schedule a wake, or prove completion. Publish before a long wait; avoid repeating unchanged updates.',
            async execute(_id, args, signal) {
                validate(parameters, args);
                signal?.throwIfAborted();
                if (
                    args.reconsiderAt &&
                    (!/^\d{4}-\d{2}-\d{2}T/.test(args.reconsiderAt) || !Number.isFinite(Date.parse(args.reconsiderAt)))
                )
                    throw Error('Use an ISO reconsiderAt timestamp or empty string');
                const previous = state.note;
                state.note = { ...args, at: now(), goalKey: goalKey(goal()) };
                try {
                    save();
                } catch (error) {
                    state.note = previous;
                    throw error;
                }
                return result({ published: true });
            },
        },
    };
}
