import test from 'node:test';
import assert from 'node:assert/strict';
import { hasCompleteSkeleton, worldFeed } from '../../src/vision/feed.js';
import models from 'prismarine-viewer/viewer/lib/entity/entities.json' with { type: 'json' };

test('incomplete bundled skeletons use a placeholder while entity observations are untouched', () => {
    const broken = Object.entries(models).find(([, m]) => !hasCompleteSkeleton(m));
    assert.ok(broken, 'fixture includes the malformed bundled assets');
    const b = { entity: { id: 1 }, entities: { 2: { name: broken[0], width: 1, height: 2 } } };
    const events = [];
    const f = worldFeed(b, {}, (event, data) => events.push(data));
    f.emitter.emit('entity', { id: 2, name: broken[0], pos: { x: 1, y: 2, z: 3 } });
    assert.equal(events[0].name, undefined);
    assert.equal(events[0].height, 2);
    assert.equal(b.entities[2].name, broken[0]);
    f.emitter.emit('entity', { id: 3, name: 'cow' });
    assert.equal(events[1].name, 'cow');
    assert.equal(
        hasCompleteSkeleton({
            geometry: { default: { bones: [{ name: 'body', parent: 'missing' }] } },
            textures: { default: 'texture' },
        }),
        false,
    );
});
