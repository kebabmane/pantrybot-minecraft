import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { installMovementDiagnostics } from '../../src/body/movement-diagnostics.js';

function fixture(version = '26.3') {
    const bot = new EventEmitter();
    const calls = [];
    const serializer = {
        write(packet) {
            calls.push({ self: this, packet });
            return 'unchanged';
        },
    };
    bot._client = new EventEmitter();
    bot._client.serializer = serializer;
    Object.assign(bot, {
        version,
        entity: { position: new Vec3(1, 90, 1), velocity: new Vec3(0, -0.078, 0), onGround: true, height: 1.8 },
        controlState: { jump: false },
        physicsEnabled: true,
        blockAt: () => ({ name: 'grass_block' }),
    });
    return { bot, serializer, calls };
}

test('native diagnostic is bounded, observes actual serializer writes and cleans up without changing packets', () => {
    const { bot, serializer, calls } = fixture();
    const original = serializer.write;
    const events = [];
    installMovementDiagnostics(bot, event => events.push(event));
    bot.emit('spawn');
    for (let i = 0; i < 240; i++) bot.emit('physicsTick');
    const packet = {
        name: 'position',
        params: { x: 1, y: 90, z: 1, flags: { onGround: true }, secret: 'synthetic-not-for-logs' },
    };
    assert.equal(serializer.write(packet), 'unchanged');
    assert.equal(calls[0].packet, packet);
    assert.equal(calls[0].self, serializer);
    assert.equal(events.length, 0);
    bot.emit('kicked', { text: 'Flying is not enabled on this server' });
    assert.equal(events.length, 1);
    assert.equal(events[0].event, 'native_movement_kick');
    assert.equal(events[0].samples.length, 40);
    assert.equal(events[0].packets[0].onGround, true);
    assert.doesNotMatch(JSON.stringify(events), /synthetic-not-for-logs/);
    bot.emit('end');
    assert.equal(serializer.write, original);
    assert.equal(bot.listenerCount('physicsTick'), 0);
});

test('diagnostic log failure never changes gameplay and legacy clients stay untouched', () => {
    const { bot, serializer } = fixture();
    installMovementDiagnostics(bot, () => {
        throw Error('synthetic log failure');
    });
    bot.emit('spawn');
    bot.emit('physicsTick');
    assert.doesNotThrow(() => bot.emit('kicked', 'Flying is not enabled'));
    assert.equal(serializer.write({ name: 'flying', params: { onGround: true } }), 'unchanged');
    bot.emit('end');
    const legacy = fixture('1.21.6');
    const original = legacy.serializer.write;
    installMovementDiagnostics(legacy.bot, () => assert.fail('legacy should not record'));
    legacy.bot.emit('spawn');
    assert.equal(legacy.serializer.write, original);
    assert.equal(legacy.bot.listenerCount('physicsTick'), 0);
    legacy.bot.emit('end');
});
