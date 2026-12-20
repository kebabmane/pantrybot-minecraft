import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MailboxStore } from '../../src/comms/mailbox-store.js';
import { createCommunication } from '../../src/tools/game/communication.js';

function store(t, self = 'PantryBot') {
    const dir = mkdtempSync(join(tmpdir(), 'held-dm-'));
    const box = new MailboxStore(join(dir, 'mailbox.sqlite'), self);
    t.after(() => {
        box.close();
        rmSync(dir, { recursive: true, force: true });
    });
    return box;
}

test('players who DMed the bot are known (not chat senders); held DMs keep the newest 3 and are taken once', t => {
    const box = store(t);
    box.receiveDM('Examplealex', 'can you bake bread');
    box.receiveChat('Pillager', 'pillager here');
    assert.deepEqual(box.knownPlayers(), ['Examplealex']);
    for (const n of [1, 2, 3, 4]) box.holdDM('Examplealex', `note ${n}`);
    assert.deepEqual(box.takeHeld('Examplesam'), []);
    assert.deepEqual(
        box.takeHeld('examplealex').map(m => m.text),
        ['note 2', 'note 3', 'note 4'],
    );
    assert.deepEqual(box.takeHeld('Examplealex'), [], 'taken messages are gone');
    assert.equal(box.readDMs('Examplealex', 0).messages.length, 5, 'held DMs stay in the history');
});

test('send_dm holds a message for offline family and names them when the name is wrong', t => {
    const box = store(t);
    box.receiveDM('Examplealex', 'hi');
    box.receiveChat('FarmBot', 'wheat is ready');
    const tools = new Map();
    const whispers = [];
    createCommunication({
        add: (name, _d, _s, run) => tools.set(name, run),
        bot: { username: 'PantryBot', players: { FarmBot: {} }, whisper: (...a) => whispers.push(a) },
        mailbox: box,
        peers: ['FarmBot'],
        whisperPlayers: true,
    });
    const send = tools.get('send_dm');
    const held = send({ to: 'examplealex', text: 'Pillagers at the pen; I cut a window to shoot from.' });
    assert.equal(held.delivered, 'held');
    assert.equal(held.recipient, 'Examplealex');
    assert.equal(whispers.length, 0);
    assert.throws(() => send({ to: 'Unknown', text: 'hello' }), /Examplealex/);
    assert.throws(
        () => send({ to: 'Unknown', text: 'hello' }),
        err => !/FarmBot/.test(err.message),
    );
    assert.throws(() => send({ to: 'Examplealex', text: 'two\nlines' }), /one nonblank line/);
    assert.deepEqual(
        box.takeHeld('Examplealex').map(m => m.text),
        ['Pillagers at the pen; I cut a window to shoot from.'],
    );
});

test('configured family can be messaged while offline even before they have written; mobs cannot', t => {
    const box = store(t, 'GuardBot');
    box.receiveChat('Pillager', 'pillager here');
    const tools = new Map();
    createCommunication({
        add: (name, _d, _s, run) => tools.set(name, run),
        bot: { username: 'GuardBot', players: {}, whisper: () => {} },
        mailbox: box,
        peers: ['PantryBot'],
        whisperPlayers: true,
        family: ['Examplealex', 'Examplesam'],
    });
    const send = tools.get('send_dm');
    assert.equal(send({ to: 'Examplesam', text: 'Patrol at the pen.' }).delivered, 'held');
    assert.throws(() => send({ to: 'Pillager', text: 'hi' }), /Examplealex, Examplesam\./);
});
