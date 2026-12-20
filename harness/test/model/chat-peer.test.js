import test from 'node:test';
import assert from 'node:assert/strict';
import { chatPeer, createChatBudget, createPeerGate } from '../../src/resident-policy.js';

const peers = ['QuarryBot', 'FarmBot', 'PantryBot'];

test('a public line that names a household bot is talking to that bot', () => {
    assert.equal(chatPeer("QuarryBot, I'm beside you at the west gate.", peers), 'QuarryBot');
    assert.equal(chatPeer('I will meet farmbot at the pen', peers), 'FarmBot');
    assert.equal(chatPeer('Five pillagers are near the field; stay inside.', peers), null);
    assert.equal(chatPeer('QuarryBots are great', peers), null, 'whole names only');
});

test('peer-addressed chat and DMs share one bot-to-bot budget', () => {
    const gate = createPeerGate({ peers, now: () => 0 });
    const sent = [];
    for (let i = 0; i < 5; i++) sent.push(gate.allowOut(chatPeer('QuarryBot, regroup?', peers)));
    assert.deepEqual(sent, [true, true, true, false, false]);
});

test('with no family online, public chat is limited to 3 lines an hour; family online lifts it', () => {
    let t = 0;
    const budget = createChatBudget({ now: () => t });
    assert.deepEqual(
        [1, 2, 3, 4].map(() => budget.allow(false)),
        [true, true, true, false],
    );
    assert.equal(budget.allow(true), true);
    t = 3600001;
    assert.equal(budget.allow(false), true);
});
