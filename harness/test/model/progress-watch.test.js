import test from 'node:test';
import assert from 'node:assert/strict';
import { createProgressWatch, isProgress } from '../../src/model/progress-watch.js';

const MIN = 60000;
const call = (tool, extra = {}) => ({ tool, success: true, args: '{}', ...extra });

test('progress is a successful tool call that changes the world or moves the bot; plans count by their steps', () => {
    assert.equal(isProgress(call('mine_tunnel')), true);
    assert.equal(isProgress(call('go_to')), true);
    assert.equal(isProgress(call('shoot')), true);
    assert.equal(isProgress(call('gather', { success: false })), false);
    for (const tool of [
        'standby',
        'wait',
        'send_dm',
        'publish_status',
        'observe_world',
        'open_container',
        'equip',
        'sleep',
    ])
        assert.equal(isProgress(call(tool)), false, tool);
    const plan = steps => call('execute_plan', { args: JSON.stringify({ steps: steps.map(tool => ({ tool })) }) });
    assert.equal(isProgress(plan(['equip', 'inventory'])), false);
    assert.equal(isProgress(plan(['withdraw', 'craft'])), true);
    assert.equal(isProgress(call('execute_plan', { args: 'not json' })), false);
    // Telemetry clips args at 500 characters: names are still read from the clipped text.
    const long = JSON.stringify({ steps: [{ tool: 'go_to', args: { x: 1, y: 2, z: 3, note: 'x'.repeat(600) } }] });
    assert.equal(isProgress(call('execute_plan', { args: `${long.slice(0, 500)}...` })), true);
    // A plan that did real work before a later step failed still counts; one that did nothing does not.
    const failed = completed =>
        call('execute_plan', {
            success: false,
            args: JSON.stringify({ steps: [{ tool: 'gather' }, { tool: 'craft' }] }),
            result: JSON.stringify({ completed: false, completedSteps: completed }),
        });
    assert.equal(isProgress(failed(1)), true);
    assert.equal(isProgress(failed(0)), false);
    assert.equal(isProgress(call('run_recipe')), true);
});

test('a long stall brings a rethink question, then a short line, then the question again each hour', () => {
    let t = 0;
    const w = createProgressWatch({ now: () => t });
    assert.equal(w.checkIn(), null);
    t = 89 * MIN;
    assert.equal(w.checkIn(), null, 'not yet');
    assert.equal(w.stuck, false);
    t = 95 * MIN;
    const full = w.checkIn({ summary: 'Sheltering from the pillager.', state: 'blocked' });
    assert.match(
        full,
        /^Progress check: you have done almost nothing for 1\.6 h\. Your last status \(blocked\): "Sheltering from the pillager\."/,
    );
    assert.match(full, /what exactly stops you, what would remove it/);
    assert.equal(w.checkIn(), w.checkIn(), 'no side effects: the same text however often it is built');
    t = 110 * MIN;
    assert.equal(w.checkIn(), 'Progress check: still almost nothing done for 1.8 h.');
    t = 152 * MIN;
    assert.match(w.checkIn(), /^Progress check: you have done almost nothing for 2.5 h\./);
    assert.deepEqual(w.status(), { since: new Date(0).toISOString(), hours: 2.5, alerted: false });
});

test('a few real steps end the stall; one stray step does not', () => {
    let t = 0;
    const w = createProgressWatch({ now: () => t });
    t = 100 * MIN;
    w.note(call('go_to'));
    assert.equal(w.stuck, true, 'a single walk across the room is not getting things done');
    for (const tool of ['withdraw', 'craft', 'go_to', 'gather']) w.note(call(tool));
    assert.equal(w.stuck, false);
    assert.equal(w.checkIn(), null);
    assert.equal(w.status(), null);
});

test('after three hours one family alert, naming who is online; again only after twelve hours', () => {
    let t = 0;
    const w = createProgressWatch({ now: () => t });
    t = 2 * 3600000;
    assert.equal(w.alert(), null);
    assert.equal(w.alerting, false);
    t = 3 * 3600000;
    const text = w.alert({ summary: 'Waiting for the pillagers to leave.' }, ['Ada']);
    assert.match(
        text,
        /^Stuck alert: you have made almost no progress for 3 h\. Your last status: "Waiting for the pillagers to leave\."/,
    );
    assert.match(text, /Family online now: Ada\. Tell one of them privately \(send_dm\)/);
    assert.equal(w.alerting, true);
    assert.equal(w.status().alerted, true);
    t += 3600000;
    assert.equal(w.alert(), null, 'once per episode');
    t += 12 * 3600000;
    assert.match(w.alert(), /No family member is online; you will be asked to tell them/);
    // Back to work: no longer alerting, and a new stall alerts afresh.
    for (let i = 0; i < 5; i++) w.note(call('gather'));
    assert.equal(w.alerting, false);
    t += 3 * 3600000;
    assert.match(w.alert(), /^Stuck alert/);
});

test('a bot simply idle with nothing to do is asked to rethink, but the family is not alerted', () => {
    let t = 0;
    const w = createProgressWatch({ now: () => t });
    t = 5 * 3600000;
    assert.equal(w.alert(null, ['Ada'], false), null);
    assert.equal(w.alerting, false);
    assert.match(w.checkIn(), /^Progress check/);
    assert.match(w.alert({ summary: 'Sheltering.', state: 'blocked' }, ['Ada'], true), /^Stuck alert/);
});

test('a player pause restarts the count', () => {
    let t = 0;
    const w = createProgressWatch({ now: () => t });
    t = 4 * 3600000;
    w.alert();
    assert.equal(w.alerting, true);
    w.pause();
    assert.equal(w.alerting, false);
    assert.equal(w.stuck, false);
    t += 89 * MIN;
    assert.equal(w.checkIn(), null);
});

test('rethinkWindow gives one key per stalled hour, only in its first ten minutes', () => {
    let t = 0;
    const w = createProgressWatch({ now: () => t });
    assert.equal(w.rethinkWindow(), null);
    t = 90 * 60000;
    const first = w.rethinkWindow();
    assert.ok(first);
    t += 5 * 60000;
    assert.equal(w.rethinkWindow(), first);
    t += 10 * 60000;
    assert.equal(w.rethinkWindow(), null);
    t = 150 * 60000 + 60000;
    const second = w.rethinkWindow();
    assert.ok(second && second !== first);
});
