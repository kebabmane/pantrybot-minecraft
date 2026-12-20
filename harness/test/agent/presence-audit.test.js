import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { installPresenceAudit } from '../../src/agent.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('presence begins unknown, excludes self, observes tab-list changes without names, ends unknown', async () => {
    const bot = new EventEmitter();
    bot._client = new EventEmitter();
    bot.players = { PantryBot: {} };
    const events = [];
    installPresenceAudit(bot, 'PantryBot', (event, fields) => events.push({ event, ...fields }), {
        heartbeatMs: 1000,
        settleMs: 5,
    });
    bot.emit('spawn');
    await sleep(15);
    assert.equal(events.at(-1).state, 'unknown');
    bot.players.FamilyMember = { entity: null };
    bot._client.emit('player_info', { action: { update_latency: true } });
    await sleep(530);
    assert.equal(events.at(-1).state, 'unknown');
    bot._client.emit('player_info', { action: { add_player: true } });
    await sleep(530);
    assert.equal(events.at(-1).humans, 1);
    assert.equal(events.at(-1).source, 'client_tab_list');
    bot.players.Other = { entity: null };
    bot.emit('playerJoined', bot.players.Other);
    await sleep(530);
    assert.equal(events.at(-1).humans, 2);
    delete bot.players.FamilyMember;
    bot.emit('playerLeft', {});
    await sleep(530);
    assert.equal(events.at(-1).humans, 1);
    bot.emit('end');
    assert.equal(events.at(-1).state, 'unknown');
    assert.equal(JSON.stringify(events).includes('FamilyMember'), false);
    assert.equal(JSON.stringify(events).includes('Other'), false);
});

test('telemetry errors never crash presence observation', () => {
    const bot = new EventEmitter();
    bot._client = new EventEmitter();
    bot.players = {};
    installPresenceAudit(bot, 'PantryBot', () => {
        throw Error('telemetry unavailable');
    });
    assert.doesNotThrow(() => {
        bot.emit('spawn');
        bot._client.emit('player_info', { action: { add_player: true } });
        bot.emit('end');
    });
});
