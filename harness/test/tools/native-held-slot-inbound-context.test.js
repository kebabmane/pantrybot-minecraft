import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { createActionRunner, installSkillCompatibility } from '../../src/tools/game/runtime.js';

const require = createRequire(import.meta.url);

function fixture(version = '1.21.6') {
    const packets = [];
    const bot = new EventEmitter();
    bot._client = Object.assign(new EventEmitter(), { write: (name, data) => packets.push({ name, ...data }) });
    bot.game = { gameMode: 'survival' };
    bot.entity = { position: { x: 0, y: 64, z: 0 } };
    bot.registry = require('minecraft-data')(version);
    bot.version = version;
    bot.supportFeature = feature => bot.registry.supportFeature(feature);
    bot.pathfinder = { setGoal() {}, stop() {} };
    bot.clearControlStates = () => {};
    bot.stopDigging = () => {};
    bot.deactivateItem = () => {};
    require('mineflayer/lib/plugins/inventory.js')(bot, { hideErrors: true });
    require('mineflayer/lib/plugins/simple_inventory.js')(bot);
    installSkillCompatibility(bot);
    const runner = createActionRunner(bot);
    return { bot, packets, runner };
}

for (const version of ['1.21.6', '26.3'])
    test(`actual Mineflayer ${version} held-slot echo works inside stale action context`, async () => {
        const { bot, packets, runner } = fixture(version);
        let release;
        const deferred = new Promise(resolve => {
            release = resolve;
        });
        let delivery;
        await runner.run('return_to_surface', () => {
            delivery = deferred.then(() => {
                // node-minecraft-protocol Client.emitPacket emits `packet` before the named event.
                const packet = { slot: 2 };
                const metadata = { name: 'held_item_slot' };
                bot._client.emit('packet', packet, metadata);
                bot._client.emit('held_item_slot', packet, metadata);
            });
        });
        release();
        await delivery;
        assert.equal(bot.quickBarSlot, 2);
        assert.deepEqual(
            packets.filter(p => p.name === 'held_item_slot'),
            [{ name: 'held_item_slot', slotId: 2 }],
        );
        assert.throws(() => bot._client.write('held_item_slot', { slotId: 2 }), /originating action/);
        assert.equal(runner.status.blocked, false);
    });

test('decoded packet provenance expires when its named event does not follow synchronously', async () => {
    const { bot, packets, runner } = fixture();
    let release;
    const deferred = new Promise(resolve => {
        release = resolve;
    });
    let stale;
    await runner.run('old', () => {
        stale = deferred.then(async () => {
            const packet = { slot: 4 };
            const metadata = { name: 'held_item_slot' };
            bot._client.emit('packet', packet, metadata);
            await Promise.resolve();
            assert.doesNotThrow(() => bot._client.emit('held_item_slot', packet, metadata));
        });
    });
    release();
    await stale;
    assert.equal(packets.filter(p => p.name === 'held_item_slot').length, 0);
});

test('native action cannot forge server held-slot echo without decoded packet provenance', async () => {
    const { bot, packets, runner } = fixture();
    let release;
    const deferred = new Promise(resolve => {
        release = resolve;
    });
    let stale;
    await runner.run('old', () => {
        stale = deferred.then(() => assert.doesNotThrow(() => bot._client.emit('held_item_slot', { slot: 3 })));
    });
    release();
    await stale;
    assert.equal(packets.filter(p => p.name === 'held_item_slot').length, 0);
});
