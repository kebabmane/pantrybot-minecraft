import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { createActionRunner, installSkillCompatibility } from '../../src/tools/game/runtime.js';

const require = createRequire(import.meta.url);
const { Vec3 } = require('vec3');

function fixture(version) {
    const packets = [];
    const bot = new EventEmitter();
    bot._client = Object.assign(new EventEmitter(), { write: (name, data) => packets.push({ name, ...data }) });
    bot.game = { gameMode: 'survival' };
    bot.entity = { position: new Vec3(0.5, 64, 0.5) };
    bot.version = version;
    bot.registry = require('minecraft-data')(version);
    bot.supportFeature = feature => bot.registry.supportFeature(feature);
    bot.pathfinder = { setGoal() {}, stop() {} };
    bot.clearControlStates = () => {};
    bot.deactivateItem = () => {};
    bot.lookAt = async () => {};
    bot.swingArm = () => bot._client.write('arm_animation', { hand: 0 });
    bot._updateBlockState = () => {};
    bot.quit = () => {};
    require('mineflayer/lib/plugins/digging.js')(bot);
    bot.digTime = () => 10000;
    installSkillCompatibility(bot);
    const runner = createActionRunner(bot, { settleTimeoutMs: 100 });
    const block = { position: new Vec3(1, 64, 0), name: 'stone' };
    return { bot, packets, runner, block };
}

for (const version of ['26.3', '1.21.6']) {
    test(`Mineflayer ${version} in-flight dig is cancelled by completed return_to_surface without poisoning the connection`, async () => {
        const { bot, packets, runner, block } = fixture(version);
        const value = await runner.run('return_to_surface', async ({ bot: active }) => {
            // Match pathfinder's unawaited bot.dig(block, true) on physicsTick.
            active.dig(block, true).catch(() => {});
            await new Promise(resolve => setImmediate(resolve));
            assert.deepEqual(
                packets.filter(p => p.name === 'block_dig').map(p => p.status),
                [0],
            );
            return 'at surface';
        });
        assert.equal(value, 'at surface');
        assert.deepEqual(
            packets.filter(p => p.name === 'block_dig').map(p => p.status),
            version === '26.3' ? [0, 2] : [0, 1],
        );
        assert.equal(bot.targetDigBlock, null);
        assert.deepEqual(runner.status, { active: null, blocked: false });
    });

    test(`Mineflayer ${version} cancellation stops the native dig without granting a stale action authority`, async () => {
        const { bot, packets, runner, block } = fixture(version);
        const controller = new AbortController();
        let release;
        const pending = runner.run(
            'return_to_surface',
            async ({ bot: active }) => {
                active.dig(block, true).catch(() => {});
                await new Promise(resolve => setImmediate(resolve));
                await new Promise(resolve => {
                    release = resolve;
                });
                bot._client.write('block_place', { hand: 0 });
            },
            { signal: controller.signal },
        );
        while (!release) await new Promise(resolve => setImmediate(resolve));
        controller.abort();
        release();
        await assert.rejects(pending, /cancelled/);
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(
            packets.filter(p => p.name === 'block_dig').map(p => p.status),
            version === '26.3' ? [0, 2] : [0, 1],
        );
        assert.equal(
            packets.some(p => p.name === 'block_place'),
            false,
        );
        assert.equal(runner.status.blocked, false);
        await runner.run('new', () => bot._client.write('use_item', { hand: 0 }));
        assert.equal(packets.filter(p => p.name === 'use_item').length, 1);
        assert.throws(() => bot._client.write('block_dig', { status: 2 }), /originating action/);
    });
}

test('failed native surface attempt reports its own failure once; subsequent recovery work is not poisoned or auto-retried', async () => {
    const { bot, packets, runner, block } = fixture('26.3');
    let attempts = 0;
    await assert.rejects(
        runner.run('return_to_surface', async ({ bot: active }) => {
            attempts++;
            active.dig(block, true).catch(() => {});
            await new Promise(resolve => setImmediate(resolve));
            throw new Error('return_to_surface made no progress');
        }),
        /return_to_surface made no progress/,
    );
    assert.equal(attempts, 1);
    assert.deepEqual(
        packets.filter(p => p.name === 'block_dig').map(p => p.status),
        [0, 2],
    );
    assert.equal(runner.status.blocked, false);
    await runner.run('resume', () => bot._client.write('use_item', { hand: 0 }));
    assert.equal(attempts, 1);
    assert.equal(packets.filter(p => p.name === 'use_item').length, 1);
});

test('controller stop events cannot borrow native dig cleanup authority from the runner', async () => {
    const { bot, packets, runner } = fixture('26.3');
    bot.pathfinder.setGoal = () => bot.emit('goal_updated');
    bot.on('goal_updated', () => {
        assert.throws(() => bot._client.write('block_dig', { status: 2 }), /originating action/);
    });
    await runner.run('old', () => 'done');
    assert.equal(packets.filter(p => p.name === 'block_dig').length, 0);
    assert.equal(runner.status.blocked, false);
});

test('native stop cleanup cannot lend cancel-dig authority to an asynchronous old controller', async () => {
    const { bot, packets, runner } = fixture('26.3');
    bot.pathfinder.setGoal = () => {
        Promise.resolve().then(() => {
            assert.throws(() => bot._client.write('block_dig', { status: 2 }), /originating action/);
        });
    };
    await runner.run('old', () => 'done');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(packets.filter(p => p.name === 'block_dig').length, 0);
    assert.equal(runner.status.blocked, false);
    await runner.run('new', () => bot._client.write('use_item', { hand: 0 }));
    assert.equal(packets.filter(p => p.name === 'use_item').length, 1);
});

for (const version of ['26.3', '1.21.6']) {
    test(`actual Mineflayer ${version} inventory plugin releases use without dropping held items`, async () => {
        const { bot, packets, runner } = fixture(version);
        require('mineflayer/lib/plugins/inventory.js')(bot, { hideErrors: true });
        bot.usingHeldItem = true;
        bot.QUICK_BAR_START = 36;
        bot.quickBarSlot = 0;
        bot.inventory.updateSlot(
            36,
            new (require('prismarine-item')(bot.registry))(bot.registry.itemsByName.diamond_pickaxe.id, 1),
        );
        await runner.run('release', () => bot.deactivateItem());
        assert.deepEqual(
            packets.filter(p => p.name === 'block_dig').map(p => p.status),
            [version === '26.3' ? 6 : 5, version === '26.3' ? 6 : 5],
        );
        assert.equal(bot.usingHeldItem, false);
        assert.equal(bot.heldItem.count, 1);
        assert.equal(runner.status.blocked, false);
    });

    test(`cancelled Mineflayer ${version} action can release use but cannot drop a held item`, async () => {
        const { bot, packets, runner } = fixture(version);
        require('mineflayer/lib/plugins/inventory.js')(bot, { hideErrors: true });
        bot.QUICK_BAR_START = 36;
        bot.quickBarSlot = 0;
        bot.inventory.updateSlot(
            36,
            new (require('prismarine-item')(bot.registry))(bot.registry.itemsByName.diamond_pickaxe.id, 1),
        );
        const controller = new AbortController();
        let release;
        const pending = runner.run(
            'old',
            async () => {
                await new Promise(resolve => {
                    release = resolve;
                });
                bot.deactivateItem();
                if (version === '26.3') {
                    for (const status of [1, 4, 5, 3]) {
                        assert.throws(() => bot._client.write('block_dig', { status }), /originating action/);
                    }
                }
            },
            { signal: controller.signal },
        );
        while (!release) await new Promise(resolve => setImmediate(resolve));
        controller.abort();
        await assert.rejects(pending, /cancelled/);
        release();
        await new Promise(resolve => setImmediate(resolve));
        const releases = packets.filter(p => p.name === 'block_dig').map(p => p.status);
        // stopBody calls the real plugin too, both on cancellation and settlement.
        assert.ok(releases.length >= 2);
        assert.ok(releases.every(status => status === (version === '26.3' ? 6 : 5)));
        assert.equal(bot.heldItem.name, 'diamond_pickaxe');
        assert.equal(bot.heldItem.count, 1);
    });
}

test('synchronous native diggingAborted listener cannot borrow the consumed cleanup permit', async () => {
    const { bot, packets, runner, block } = fixture('26.3');
    bot.on('diggingAborted', () => {
        assert.throws(
            () => bot._client.write('block_dig', { status: 2, location: block.position, face: 1 }),
            /originating action/,
        );
    });
    await runner.run('old', async ({ bot: active }) => {
        active.dig(block, true).catch(() => {});
        await new Promise(resolve => setImmediate(resolve));
    });
    assert.deepEqual(
        packets.filter(p => p.name === 'block_dig').map(p => p.status),
        [0, 2],
    );
});
