import test from 'node:test';
import assert from 'node:assert/strict';
import {
    classifyResidentMessage,
    recoverResidentDMs,
    createPendingPlayerStop,
    guardUnheardPlayerMessages,
} from '../src/resident-policy.js';
import { resolveConfig, toAgentOptions } from '../src/config.js';

const classify = (from, text, kind = 'chat') => classifyResidentMessage({ botName: 'Luna', from, text, kind });
test('any real player can assign in DM; ambient public chat and self echo cannot wake', () => {
    assert.equal(classify('UnknownPlayer', 'build a farm', 'direct'), 'assignment');
    assert.equal(classify('Alex', 'nice weather'), null);
    assert.equal(classify('Luna', 'Luna build a farm'), null);
    assert.equal(classify('Alex', 'lunatic built this'), null);
    assert.equal(classify('Alex', 'hey Luna, build a farm'), 'assignment');
    assert.equal(classify('Alex', '@Luna: build a farm'), 'assignment');
});
test('only explicit directed stop/pause interrupts; ordinary chat does not', () => {
    assert.equal(classify('Alex', 'stop', 'direct'), 'stop');
    assert.equal(classify('Alex', 'pause please', 'direct'), 'stop');
    assert.equal(classify('Alex', 'Luna, stop mining'), 'stop');
    assert.equal(classify('Alex', 'Luna, stop', 'direct'), 'stop');
    assert.equal(classify('Alex', 'stop mining everybody'), null);
    assert.equal(classify('Alex', 'where is the bus stop?', 'direct'), 'assignment');
});
test('recovered stop cancels older assignments but preserves later work', () => {
    const recovered = recoverResidentDMs(
        [
            { id: 1, sender: 'Alex', text: 'mine logs' },
            { id: 2, sender: 'Alex', text: 'stop' },
            { id: 3, sender: 'Alex', text: 'craft a table' },
        ],
        { botName: 'Luna', handledDmId: 0 },
    );
    assert.equal(recovered.cancelThrough, 2);
    assert.deepEqual(
        recovered.assignments.map(m => m.id),
        [3],
    );
});

test('a startup public stop is retained without a DM identifier', () => {
    const pending = createPendingPlayerStop();
    pending.mark(0);
    const stops = [];
    assert.equal(pending.apply({ stopForPlayer: id => stops.push(id) }), true);
    assert.deepEqual(stops, [0]);
    assert.equal(pending.apply({ stopForPlayer: id => stops.push(id) }), false);
});

test('resident option defaults false and passes JSON config through to agent', () => {
    const opts = { env: {}, cwd: '/synthetic', probeDocker: () => false };
    const base = { objective: 'Help family', sandbox: 'none' };
    assert.equal(toAgentOptions(resolveConfig([base], opts)).resident, false);
    assert.equal(toAgentOptions(resolveConfig([{ ...base, resident: true }], opts)).resident, true);
    assert.throws(() => resolveConfig([{ ...base, resident: 'yes' }], opts), /resident/);
});

test('conversational stop meanings reach the model instead of an expanding phrase classifier', () => {
    for (const text of [
        'please stop',
        'Could you hold off for a bit?',
        'stop asking and get on with it',
        'pause the bread job and do something else',
    ])
        assert.equal(classify('Alex', text, 'direct'), 'assignment', text);
    assert.equal(classify('Alex', 'STOP', 'direct'), 'stop', 'literal STOP remains immediate');
});

test('a message received while the model thinks is surfaced before its stale world action', async () => {
    let message = 'Alex (messageId 7): could you hold off for a bit?',
        changes = 0;
    const execute = guardUnheardPlayerMessages(
        async () => {
            changes++;
            return { content: [{ type: 'text', text: 'acted' }] };
        },
        () => {
            const fresh = message;
            message = '';
            return fresh;
        },
    );
    const blocked = await execute('old-plan', {});
    assert.equal(blocked.isError, true);
    assert.match(blocked.content[0].text, /messageId 7/);
    assert.equal(changes, 0);
    await execute('after-interpretation', {});
    assert.equal(changes, 1, 'meaning remains the model’s decision after it has heard the message');
});

test('a household bot can never stop or assign work to another bot', () => {
    const peer = (text, kind = 'direct') =>
        classifyResidentMessage({ botName: 'PantryBot', from: 'QuarryBot', text, kind, peers: ['QuarryBot'] });
    assert.equal(peer('stop'), 'peer');
    assert.equal(peer('PantryBot, build me a house'), 'peer');
    assert.equal(peer('PantryBot stop', 'chat'), 'peer', 'public chat from a bot is a capped note too');
    const family = (text, kind = 'direct') =>
        classifyResidentMessage({ botName: 'PantryBot', from: 'AlexCraft', text, kind, peers: ['QuarryBot'] });
    assert.equal(family('stop'), 'stop');
    assert.equal(family('gather some wood'), 'assignment');
});
