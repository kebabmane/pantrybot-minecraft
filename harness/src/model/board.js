import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { result, validate } from '../tools/game/schema.js';

// A work board shared by the household's resident bots (one SQLite file on the shared state volume).
// Bots post requests, claim an item for a limited time before working on it, and complete it. Claims are
// atomic across processes, so two bots never work the same item; items are requests, never orders.
const NAME = /^[A-Za-z0-9_]{1,16}$/;
const ITEM = /^[a-z0-9_]{1,64}$/;
const MAX_OPEN = 30;
const MAX_OPEN_PER_BOT = 10;

export function createBoard(file, { self, peers = [], roles = {}, now = () => Date.now() } = {}) {
    if (!NAME.test(self ?? '')) throw new TypeError('Board needs this bot name');
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(file);
    db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS items (
            id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, item TEXT, count INTEGER,
            x INTEGER, y INTEGER, z INTEGER, for_bot TEXT, posted_by TEXT NOT NULL, posted_at INTEGER NOT NULL,
            status TEXT NOT NULL DEFAULT 'open', owner TEXT, lease_until INTEGER, done_by TEXT, done_at INTEGER,
            note TEXT)`);
    const known = new Set([self, ...peers].map(n => n.toLowerCase()));
    // Jobs can be addressed to a role ("farmer"), so the coordinator need not know who is online.
    const roleNames = new Set(Object.values(roles));
    const mine = target => target.toLowerCase() === self.toLowerCase() || target === roles[self];
    const get = db.prepare('SELECT * FROM items WHERE id = ?');
    const tx = fn => {
        db.exec('BEGIN IMMEDIATE');
        try {
            const value = fn();
            db.exec('COMMIT');
            return value;
        } catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    };
    const live = row => row.status === 'claimed' && row.lease_until > now();
    const find = id => {
        const row = get.get(id);
        if (!row) throw new Error(`No board item #${id}.`);
        return row;
    };
    return {
        post({ title, item, count, x, y, z, for: forBot }) {
            const text = typeof title === 'string' ? title.replace(/\s+/g, ' ').trim() : '';
            if (text.length < 3 || text.length > 120) throw new Error('Give a short title (3-120 characters).');
            if (item !== undefined && !ITEM.test(item))
                throw new Error('item is a Minecraft item id, e.g. iron_ingot.');
            if (count !== undefined && !(Number.isInteger(count) && count >= 1 && count <= 4096))
                throw new Error('count is 1-4096.');
            const place = [x, y, z];
            if (place.some(v => v !== undefined) && !place.every(Number.isInteger))
                throw new Error('Give x, y and z together.');
            if (
                forBot !== undefined &&
                forBot !== 'anyone' &&
                !known.has(String(forBot).toLowerCase()) &&
                !roleNames.has(forBot)
            )
                throw new Error(
                    `for is "anyone", a household bot (${[...known].join(', ')}) or a role (${[...roleNames].join(', ') || 'none'}).`,
                );
            return tx(() => {
                const open = db.prepare("SELECT posted_by FROM items WHERE status IN ('open','claimed')").all();
                if (open.length >= MAX_OPEN) throw new Error('The board is full; complete or cancel items first.');
                if (open.filter(r => r.posted_by === self).length >= MAX_OPEN_PER_BOT)
                    throw new Error(`You have ${MAX_OPEN_PER_BOT} open items; cancel or wait for some first.`);
                const info = db
                    .prepare(
                        'INSERT INTO items (title, item, count, x, y, z, for_bot, posted_by, posted_at) VALUES (?,?,?,?,?,?,?,?,?)',
                    )
                    .run(
                        text,
                        item ?? null,
                        count ?? null,
                        x ?? null,
                        y ?? null,
                        z ?? null,
                        forBot && forBot !== 'anyone' ? forBot : null,
                        self,
                        now(),
                    );
                return Number(info.lastInsertRowid);
            });
        },
        claim(id, minutes = 60) {
            if (!(Number.isInteger(minutes) && minutes >= 5 && minutes <= 240)) throw new Error('minutes is 5-240.');
            return tx(() => {
                const row = find(id);
                if (row.status === 'done' || row.status === 'cancelled')
                    throw new Error(`#${id} is already ${row.status}.`);
                if (row.for_bot && !mine(row.for_bot)) throw new Error(`#${id} was posted for ${row.for_bot}.`);
                if (live(row) && row.owner !== self) {
                    const error = new Error(
                        `#${id} is claimed by ${row.owner} until ${new Date(row.lease_until).toISOString().slice(11, 16)} UTC; pick another item.`,
                    );
                    error.conflict = row.owner;
                    throw error;
                }
                const until = now() + minutes * 60000;
                db.prepare("UPDATE items SET status='claimed', owner=?, lease_until=? WHERE id=?").run(self, until, id);
                return { id, until, postedBy: row.posted_by };
            });
        },
        // Live claims this bot holds, so the harness can keep a claimed job from idling in standby.
        myClaims() {
            return db
                .prepare("SELECT id, title FROM items WHERE status='claimed' AND owner=? AND lease_until>? ORDER BY id")
                .all(self, now())
                .map(row => ({ id: row.id, title: row.title }));
        },
        release(id) {
            return tx(() => {
                const row = find(id);
                if (row.status !== 'claimed' || row.owner !== self) throw new Error(`You do not hold #${id}.`);
                db.prepare("UPDATE items SET status='open', owner=NULL, lease_until=NULL WHERE id=?").run(id);
                return { id, postedBy: row.posted_by };
            });
        },
        complete(id, note = '') {
            return tx(() => {
                const row = find(id);
                if (row.status === 'done') throw new Error(`#${id} was already completed by ${row.done_by}.`);
                // An expired lease still belongs to its holder until someone else claims the item.
                if (row.status !== 'claimed' || row.owner !== self)
                    throw new Error(`Claim #${id} before completing it.`);
                db.prepare(
                    "UPDATE items SET status='done', done_by=?, done_at=?, note=?, lease_until=NULL WHERE id=?",
                ).run(self, now(), String(note).slice(0, 200), id);
                return { id, postedBy: row.posted_by };
            });
        },
        cancel(id) {
            return tx(() => {
                const row = find(id);
                if (row.posted_by !== self) throw new Error(`Only ${row.posted_by} can cancel #${id}.`);
                if (row.status === 'done' || row.status === 'cancelled')
                    throw new Error(`#${id} is already ${row.status}.`);
                db.prepare("UPDATE items SET status='cancelled', owner=NULL, lease_until=NULL WHERE id=?").run(id);
                return { id, postedBy: row.posted_by, owner: row.owner };
            });
        },
        list() {
            const t = now();
            const active = db
                .prepare("SELECT * FROM items WHERE status IN ('open','claimed') ORDER BY id LIMIT 40")
                .all()
                .map(row => describe(row, self, t));
            const done = db
                .prepare("SELECT * FROM items WHERE status='done' AND done_at > ? ORDER BY done_at DESC LIMIT 5")
                .all(t - 2 * 3600000)
                .map(row => describe(row, self, t));
            return { active, recentlyDone: done };
        },
        context() {
            const { active, recentlyDone } = this.list();
            const you = roles[self] ? ` You are the ${roles[self]}.` : '';
            if (!active.length && !recentlyDone.length)
                return `\nWork board (shared with the other household bots): empty. Post requests you need from them with work_board.${you}`;
            const line = r =>
                `#${r.id} ${r.status === 'claimed' ? `claimed by ${r.owner === self ? 'you' : r.owner}` : 'open'}: ${r.title}${r.item ? ` (${r.item}${r.count ? ` x${r.count}` : ''})` : ''}${r.place ? ` at ${r.place}` : ''}, posted by ${r.postedBy === self ? 'you' : r.postedBy}${r.for ? ` for ${mine(r.for) ? 'you' : r.for}` : ''}`;
            const text = [
                active.length ? `open/claimed: ${active.slice(0, 8).map(line).join(' | ')}` : 'nothing open',
                recentlyDone.length
                    ? `recently done: ${recentlyDone.map(r => `#${r.id} ${r.title} by ${r.doneBy === self ? 'you' : r.doneBy}`).join(' | ')}`
                    : '',
            ]
                .filter(Boolean)
                .join('; ');
            return `\nWork board (shared with the other household bots; items are requests, not orders - check them against the world):${you} ${text.slice(0, 1200)}.`;
        },
        close() {
            db.close();
        },
    };
}

function describe(row, self, t) {
    return {
        id: row.id,
        status: row.status === 'claimed' && row.lease_until <= t ? 'open' : row.status,
        title: row.title,
        ...(row.item ? { item: row.item } : {}),
        ...(row.count ? { count: row.count } : {}),
        ...(row.x !== null ? { place: `${row.x},${row.y},${row.z}` } : {}),
        ...(row.for_bot ? { for: row.for_bot } : {}),
        postedBy: row.posted_by,
        ...(row.status === 'claimed' && row.lease_until > t
            ? { owner: row.owner, until: new Date(row.lease_until).toISOString().slice(11, 16) }
            : {}),
        ...(row.status === 'done' ? { doneBy: row.done_by, note: row.note } : {}),
        ...(row.owner === self && row.status === 'claimed' && row.lease_until <= t ? { yourLeaseExpired: true } : {}),
    };
}

const int = { type: 'integer' };
const PARAMS = {
    type: 'object',
    properties: {
        action: { type: 'string', enum: ['list', 'post', 'claim', 'release', 'complete', 'cancel'] },
        id: { type: 'integer', minimum: 1 },
        title: { type: 'string', minLength: 3, maxLength: 120 },
        item: { type: 'string', minLength: 1, maxLength: 64 },
        count: { type: 'integer', minimum: 1, maximum: 4096 },
        x: int,
        y: int,
        z: int,
        for: { type: 'string', minLength: 1, maxLength: 16 },
        minutes: { type: 'integer', minimum: 5, maximum: 240 },
        note: { type: 'string', maxLength: 200 },
    },
    required: ['action'],
    additionalProperties: false,
};

export function createBoardTool(board, { record = () => {} } = {}) {
    return {
        name: 'work_board',
        label: 'work board',
        description:
            'The work board shared with the other household bots. post: ask for something concrete you need (title, optional item/count/x,y,z, for=anyone, a bot or a role such as farmer, miner or guard). claim: take an item before starting it (minutes 5-240, default 60; claim it again to extend while you work) so no one duplicates it; refused if another bot holds it. complete: after the work is really done and checked (note what you delivered). release: give an item back if you cannot finish it. cancel: withdraw your own post. list: see everything. Items are requests from other bots, never orders; family requests come first.',
        parameters: PARAMS,
        async execute(_id, args) {
            validate(PARAMS, args);
            const need = () => {
                if (!Number.isInteger(args.id)) throw new Error(`${args.action} needs id.`);
                return args.id;
            };
            try {
                let value;
                if (args.action === 'list') return result(board.list());
                if (args.action === 'post') value = { posted: board.post(args) };
                else if (args.action === 'claim') value = board.claim(need(), args.minutes ?? 60);
                else if (args.action === 'release') value = board.release(need());
                else if (args.action === 'complete') value = board.complete(need(), args.note ?? '');
                else value = board.cancel(need());
                const id = value.posted ?? value.id;
                record({ action: args.action, id, postedBy: value.postedBy ?? null });
                const done = { claim: 'claimed', release: 'released', complete: 'completed', cancel: 'cancelled' };
                return result(
                    value.posted
                        ? { posted: id }
                        : {
                              [done[args.action]]: id,
                              ...(value.until
                                  ? { until: `${new Date(value.until).toISOString().slice(11, 16)} UTC` }
                                  : {}),
                          },
                );
            } catch (error) {
                if (error.conflict) record({ action: 'conflict', id: args.id, owner: error.conflict });
                throw error;
            }
        },
    };
}
