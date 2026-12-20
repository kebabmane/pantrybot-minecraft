import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createVoiceInterface } from '../../src/comms/voice.js';
import { createCommunication } from '../../src/tools/game/communication.js';
import { classifyResidentMessage } from '../../src/resident-policy.js';

test('private socket validates senders, shares the stop policy, deduplicates, and never replays old speech', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'voice-'));
    const socketPath = path.join(dir, 'agent.sock');
    const received = [];
    let ready = false;
    const voice = await createVoiceInterface({
        socketPath,
        players: ['Alex'],
        ready: () => ready,
        receive: (from, text, kind) =>
            received.push(classifyResidentMessage({ botName: 'PantryBot', from, text, kind })),
    });
    const call = (method, url, value) =>
        new Promise((resolve, reject) => {
            const req = http.request({ socketPath, method, path: url }, res => {
                let data = '';
                res.on('data', chunk => (data += chunk));
                res.on('end', () => resolve({ status: res.statusCode, ...JSON.parse(data) }));
            });
            req.on('error', reject);
            req.end(value === undefined ? undefined : JSON.stringify(value));
        });
    try {
        assert.equal(statSync(socketPath).mode & 0o777, 0o660);
        const message = { id: 'one', player: 'Alex', text: 'stop' };
        assert.equal((await call('POST', '/message', message)).status, 503);
        ready = true;
        assert.equal((await call('POST', '/message', { ...message, player: 'Stranger' })).status, 403);
        assert.equal((await call('POST', '/message', { ...message, text: 'stop\nresume' })).status, 400);
        assert.equal((await call('POST', '/message', { ...message, text: 'x'.repeat(9000) })).status, 413);
        const initial = await call('GET', '/events');
        assert.equal((await call('POST', '/message', message)).accepted, true);
        assert.equal((await call('POST', '/message', message)).duplicate, true);
        assert.deepEqual(received, ['stop']);
        assert.equal(voice.publish('Stranger', 'Private'), false);
        assert.equal(voice.publish('Alex', 'Stopped.'), true);
        const result = await call('GET', `/events?instance=${initial.instance}&after=${initial.cursor}`);
        assert.deepEqual(
            result.events.map(e => [e.to, e.text]),
            [['Alex', 'Stopped.']],
        );
        assert.deepEqual((await call('GET', '/events')).events, []);
        assert.deepEqual((await call('GET', `/events?instance=${initial.instance}&after=${result.cursor}`)).events, []);
        // A bridge that polled before a resident restart still receives replies made since.
        assert.deepEqual(
            (await call('GET', `/events?instance=earlier-resident&after=${result.cursor}`)).events.map(e => e.text),
            ['Stopped.'],
        );
        await call('POST', '/presence', { players: ['Alex'] });
        assert.equal(voice.recipient('Alex'), 'Alex');
        await call('POST', '/presence', { players: [] });
        assert.equal(voice.recipient('Alex'), undefined);
    } finally {
        await voice.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

function voiceSocket(t, receive = () => undefined) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'voice-'));
    const socketPath = path.join(dir, 'agent.sock');
    const created = createVoiceInterface({ socketPath, players: ['Alex'], receive });
    t.after(async () => {
        await (await created).close();
        rmSync(dir, { recursive: true, force: true });
    });
    const call = (method, url, value, split) =>
        new Promise((resolve, reject) => {
            const req = http.request({ socketPath, method, path: url }, res => {
                let data = '';
                res.on('data', chunk => (data += chunk));
                res.on('end', () => resolve({ status: res.statusCode, ...JSON.parse(data) }));
            });
            req.on('error', reject);
            const body = value === undefined ? undefined : Buffer.from(JSON.stringify(value));
            if (body && split) {
                // Deliver a multi-byte character across two socket reads.
                req.write(body.subarray(0, split));
                setTimeout(() => req.end(body.subarray(split)), 20);
            } else req.end(body);
        });
    return { created, call };
}

test('voice messages decode UTF-8 split across chunks', async t => {
    const received = [];
    const { created, call } = voiceSocket(t, (from, text) => received.push(text));
    await created;
    const text = 'PantryBot, fetch the café’s bread 🍞';
    const body = JSON.stringify({ id: 'utf8', player: 'Alex', text });
    const split = Buffer.from(body).indexOf(Buffer.from('🍞')) + 2;
    assert.equal((await call('POST', '/message', { id: 'utf8', player: 'Alex', text }, split)).accepted, true);
    assert.deepEqual(received, [text]);
});

test('voice events say whether a reply answers speech, and stop while the bridge cannot speak', async t => {
    const { created, call } = voiceSocket(t);
    const voice = await created;
    const initial = await call('GET', '/events');
    await call('POST', '/presence', { players: [], speaking: true });
    assert.equal(voice.publish('Alex', 'Nobody is routed yet'), false);
    await call('POST', '/message', { id: 'spoken', player: 'Alex', text: 'what are you doing' });
    assert.equal(voice.publish('Alex', 'Collecting oak.'), true);
    voice.noteWhisper('someone-else');
    assert.equal(voice.publish('Alex', 'Reply to an in-game whisper.'), true);
    await call('POST', '/presence', { players: ['Alex'], speaking: false });
    assert.equal(voice.publish('Alex', 'Muted, so this would be dropped.'), false);
    assert.equal(voice.recipient('Alex'), 'Alex');
    await call('POST', '/presence', { players: ['Alex'] });
    assert.equal(voice.publish('Alex', 'Older bridges omit the flag.'), true);
    const { events } = await call('GET', `/events?instance=${initial.instance}&after=${initial.cursor}`);
    assert.deepEqual(
        events.map(e => [e.text, e.replyToVoice]),
        [
            ['Collecting oak.', true],
            ['Reply to an in-game whisper.', false],
            ['Older bridges omit the flag.', false],
        ],
    );
});

function communication({ publishes = true } = {}) {
    const tools = new Map();
    const spoken = [];
    const whispers = [];
    const mailbox = [];
    createCommunication({
        add: (name, _description, _schema, run) => tools.set(name, run),
        bot: {
            username: 'PantryBot',
            players: { Alex: {}, Steve: {} },
            whisper: (...args) => whispers.push(args),
        },
        mailbox: { sendDM: (...args) => mailbox.push(args) },
        peers: [],
        whisperPlayers: true,
        voice: {
            recipient: player => (['Alex', 'Offline'].includes(player) ? player : undefined),
            publish: (...args) => {
                spoken.push(args);
                return publishes;
            },
        },
    });
    return { send: tools.get('send_dm'), spoken, whispers, mailbox };
}

test('online players always get the in-game whisper; voice is an additional channel', () => {
    const { send, spoken, whispers, mailbox } = communication();
    assert.equal(send({ to: 'Offline', text: 'I am collecting oak.' }).delivered, 'voice');
    assert.equal(send({ to: 'Alex', text: 'Private reply' }).delivered, 'whisper+voice');
    assert.equal(send({ to: 'Steve', text: 'Minecraft reply' }).delivered, 'whisper');
    assert.deepEqual(spoken, [
        ['Offline', 'I am collecting oak.'],
        ['Alex', 'Private reply'],
    ]);
    assert.deepEqual(whispers, [
        ['Alex', 'Private reply'],
        ['Steve', 'Minecraft reply'],
    ]);
    assert.equal(mailbox.length, 3);
    assert.throws(() => send({ to: 'Alex', text: 'two\nlines' }), /one line/);
    assert.equal(spoken.length, 2, 'a rejected whisper is not spoken either');
    assert.throws(() => send({ to: 'Nobody', text: 'Hello' }), /not online/);
});

test('a muted or failing voice bridge cannot make send_dm claim spoken delivery', () => {
    const { send, whispers, mailbox } = communication({ publishes: false });
    const result = send({ to: 'Alex', text: 'Still whispered' });
    assert.equal(result.sent, true);
    assert.equal(result.delivered, 'whisper');
    assert.deepEqual(whispers, [['Alex', 'Still whispered']]);
    assert.throws(() => send({ to: 'Offline', text: 'Lost' }), /Not delivered/);
    assert.equal(mailbox.length, 1);
});
