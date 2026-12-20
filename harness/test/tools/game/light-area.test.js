import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeWorld, places, resultOf, toolsFor } from './fake-world.js';

// Flat grass at y=63 with open air above.
const flat = torches =>
    fakeWorld({
        start: [0.5, 64, 0.5],
        ground: (_x, y) => (y <= 62 ? 'dirt' : y === 63 ? 'grass_block' : 'air'),
        items: [['torch', torches]],
    });

test('light_area places torches on a spacing grid inside the radius, nearest first', async () => {
    const b = flat(10);
    const r = resultOf(await toolsFor(b)('light_area', { radius: 8, spacing: 7 }));
    assert.equal(r.stoppedBecause, 'done');
    assert.equal(r.placed, 5, 'the centre and four points 7 blocks out; the corners are outside the circle');
    assert.deepEqual(r.positions[0], { x: 0, y: 64, z: 0 });
    assert.deepEqual(
        places(b).sort(),
        ['torch@-7,64,0', 'torch@0,64,-7', 'torch@0,64,0', 'torch@0,64,7', 'torch@7,64,0'].sort(),
    );
    assert.equal(r.torchesLeft, 5);
    assert.deepEqual(r.skipped, {});
});

test('light_area skips spots near light, water and built tops, and lights beside farmland, not on it', async () => {
    const b = flat(10);
    b.set(7, 64, 1, 'torch'); // existing light near the east point
    b.set(-7, 63, 0, 'farmland');
    b.set(-7, 64, 0, 'wheat');
    b.set(0, 63, 7, 'oak_planks'); // a roof or deck
    b.set(0, 63, -7, 'water');
    const r = resultOf(await toolsFor(b)('light_area', { radius: 8, spacing: 7 }));
    assert.equal(r.stoppedBecause, 'done');
    assert.deepEqual(places(b).sort(), ['torch@-6,64,0', 'torch@0,64,0'].sort());
    assert.deepEqual(r.skipped, { near_light: 1, built: 1, liquid: 1 });
    assert.equal(b.nameAt(-7, 64, 0), 'wheat', 'the crop is untouched');
});

test('light_area stops when torches run out, and refuses a far-away centre', async () => {
    const b = flat(2);
    const r = resultOf(await toolsFor(b)('light_area', { radius: 8, spacing: 7 }));
    assert.equal(r.placed, 2);
    assert.equal(r.stoppedBecause, 'no_torches');

    const none = flat(0);
    const n = resultOf(await toolsFor(none)('light_area', {}));
    assert.equal(n.placed, 0);
    assert.equal(n.stoppedBecause, 'no_torches');

    const capped = resultOf(await toolsFor(flat(10))('light_area', { radius: 8, spacing: 7, max: 3 }));
    assert.equal(capped.placed, 3);
    assert.equal(capped.stoppedBecause, 'max');

    const far = await toolsFor(flat(10))('light_area', { x: 200, z: 0 });
    assert.equal(far.isError, true);
    assert.match(far.content[0].text, /more than 48 blocks/);
});
