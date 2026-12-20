import test from 'node:test';
import assert from 'node:assert/strict';
import { createCommunication } from '../../src/tools/game/communication.js';

test('console acknowledgement is an explicit no-send, never a false delivery or failed work step', () => {
    const tools = new Map();
    const sent = [];
    const bot = { username: 'PantryBot', players: {}, whisper: (...args) => sent.push(args) };
    const mailbox = { sendDM: () => 1 };
    createCommunication({
        add: (name, _description, _schema, run) => tools.set(name, run),
        bot,
        mailbox,
        peers: [],
        whisperPlayers: true,
    });
    const send = tools.get('send_dm');
    const result = send({ to: 'Rcon', text: 'Finished.' });
    assert.equal(result.sent, false);
    assert.equal(result.reason, 'console_has_no_inbox');
    assert.equal(sent.length, 0);
    assert.throws(() => send({ to: 'OfflineHuman', text: 'Hello' }), /not online/);
    bot.players.Rcon = {};
    assert.equal(send({ to: 'Rcon', text: 'Hello actual player' }).sent, true);
    assert.deepEqual(sent, [['Rcon', 'Hello actual player']]);
});
