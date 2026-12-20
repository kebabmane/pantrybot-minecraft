import test from 'node:test';
import assert from 'node:assert/strict';
import { throttleMovementPackets } from '../../src/body/bot.js';

test('movement throttle preserves native tick_end packet boundaries', () => {
    let now = 0;
    const timers = new Map();
    let id = 0;
    const sent = [];
    const client = { write: (name, data) => sent.push([name, data]) };
    throttleMovementPackets(client, 50, {
        now: () => now,
        setTimeout: fn => {
            timers.set(++id, fn);
            return id;
        },
        clearTimeout: key => timers.delete(key),
    });
    client.write('tick_end', {});
    client.write('position', { x: 0 });
    now = 10;
    client.write('position', { x: 1 });
    client.write('tick_end', {});
    assert.deepEqual(
        sent.map(([name, data]) => [name, data.x]),
        [
            ['tick_end', undefined],
            ['position', 1],
            ['tick_end', undefined],
        ],
    );
    assert.equal(timers.size, 0, 'no delayed movement may cross the tick boundary');
    now = 49;
    client.write('position', { x: 2 });
    client.write('tick_end', {});
    assert.equal(sent.at(-2)[1].x, 2, 'the next native tick must not be throttled into a previous tick');
    assert.equal(sent.at(-1)[0], 'tick_end');
});

test('native tick bursts coalesce movement and rotation into one packet', () => {
    const sent = [];
    const client = { write: (name, data) => sent.push([name, data]) };
    throttleMovementPackets(client);
    client.write('tick_end', {});
    client.write('position', { x: 1, y: 64, z: 2, flags: { onGround: true } });
    client.write('position', { x: 3, y: 64, z: 4, flags: { onGround: true } });
    client.write('look', { yaw: 90, pitch: 10, flags: { onGround: true } });
    client.write('tick_end', {});
    assert.deepEqual(
        sent.map(([name]) => name),
        ['tick_end', 'position_look', 'tick_end'],
    );
    assert.equal(sent[1][1].x, 3);
    assert.equal(sent[1][1].yaw, 90);
});
