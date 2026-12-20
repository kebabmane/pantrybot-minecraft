import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDashboard, goalKey } from '../../src/model/dashboard.js';
import { Vec3 } from 'vec3';

function fixture(t) {
    const dir = mkdtempSync(path.join(tmpdir(), 'dashboard-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const bot = Object.assign(new EventEmitter(), {
        entity: { position: new Vec3(316, 160, -320) },
        blockAt: p => ({ name: 'chest', position: p, getProperties: () => ({ type: 'single' }) }),
    });
    const file = path.join(dir, 'dashboard.json');
    let goal = { id: 93, text: 'PRIVATE goal', own: false };
    const d = createDashboard({ file, bot, goal: () => goal, now: () => 1793500000000 });
    return {
        d,
        bot,
        file,
        read: () => JSON.parse(readFileSync(file)),
        change: () => {
            goal = { ...goal, text: 'new PRIVATE goal' };
        },
    };
}

test('public status is explicitly written, tied to the current goal and never changes work', async t => {
    const f = fixture(t);
    const a = {
        summary: 'Stock useful food',
        reason: 'Crops are growing',
        nextStep: 'Check again later',
        state: 'waiting',
        reconsiderAt: '2026-11-01T04:00:00Z',
    };
    assert.equal((await f.d.tool.execute('status', a)).details.published, true);
    const first = f.read();
    assert.equal(first.note.goalKey, goalKey({ id: 93, text: 'PRIVATE goal', own: false }));
    assert.ok(!JSON.stringify(first).includes('PRIVATE'));
    f.change();
    await f.d.tool.execute('status', a);
    assert.notEqual(f.read().note.goalKey, first.note.goalKey);
    await assert.rejects(f.d.tool.execute('bad', { ...a, privateChat: 'secret' }));
});

test('observed stock and action outcomes stay distinct; failed transfers do not fabricate progress', t => {
    const f = fixture(t);
    f.bot.emit('dashboard_evidence', {
        tool: 'deposit',
        args: {},
        success: false,
        code: 'action_failed',
        value: { chest: { x: 17, y: 160, z: -21 }, contents: { cooked_chicken: 1 } },
    });
    assert.equal(f.read().stores[0].items.cooked_chicken, 1);
    assert.equal(f.read().events.length, 0);
    f.bot.emit('dashboard_evidence', {
        tool: 'deposit',
        args: {},
        success: true,
        value: {
            chest: { x: 17, y: 160, z: -21 },
            contents: { cooked_chicken: 2 },
            item: 'cooked_chicken',
            deposited: 1,
        },
    });
    f.bot.emit('dashboard_evidence', {
        tool: 'withdraw',
        args: {},
        success: true,
        value: {
            chest: { x: 17, y: 160, z: -21 },
            contents: { cooked_chicken: 1 },
            item: 'cooked_chicken',
            withdrawn: 1,
        },
    });
    assert.equal(f.read().stores.length, 1);
    assert.deepEqual(
        f.read().events.map(e => e.kind),
        ['stored', 'taken'],
    );
    f.bot.emit('dashboard_evidence', {
        tool: 'open_container',
        args: {},
        success: true,
        value: { chest: { x: 18, y: 160, z: -20 }, contents: { bread: 2 } },
    });
    f.bot.emit('dashboard_evidence', {
        tool: 'open_container',
        args: {},
        success: true,
        value: { chest: { x: 17, y: 160, z: -21 }, contents: { bread: 1 } },
    });
    assert.equal(f.read().stores[0].position.x, 17, 'store labels stay stable when an older store is checked again');
    f.d.observe([{ name: 'bread', count: 1 }], f.bot.entity.position);
    assert.equal(f.read().carried.items.bread, 1);
    f.d.close();
    assert.equal(f.bot.listenerCount('dashboard_evidence'), 0);
});

test('observations and routes are bounded; item metadata, chat and arbitrary errors are not retained', t => {
    const f = fixture(t);
    for (let i = 0; i < 250; i++)
        f.bot.emit('dashboard_evidence', {
            tool: 'go_to',
            args: { x: i, y: 160, z: 0, chat: 'PRIVATE' },
            success: false,
            code: 'no_path',
            value: { error: 'PRIVATE' },
        });
    const s = f.read();
    assert.equal(s.routes.length, 240);
    assert.ok(!JSON.stringify(s).includes('PRIVATE'));
});

test('both halves of a double chest share one stock snapshot', t => {
    const f = fixture(t);
    const positions = [new Vec3(317, 160, -321), new Vec3(318, 160, -321)];
    f.bot.blockAt = p => {
        const i = positions.findIndex(v => v.equals(p));
        return i < 0
            ? null
            : {
                  name: 'chest',
                  position: positions[i],
                  getProperties: () => ({ type: i ? 'right' : 'left', facing: 'north' }),
              };
    };
    for (const p of positions)
        f.bot.emit('dashboard_evidence', {
            tool: 'open_container',
            args: {},
            success: true,
            value: { chest: p, contents: { bread: 3 } },
        });
    assert.equal(f.read().stores.length, 1);
    assert.equal(f.read().stores[0].items.bread, 3);
    assert.equal(f.read().stores[0].ambiguous, false);
});
