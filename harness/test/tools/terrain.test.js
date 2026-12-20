import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { terrainSurvey, destinationCheck, navigationHistory, recordNavigation } from '../../src/tools/game/terrain.js';
import { createGameTools, createObservation } from '../../src/tools/game-tools.js';

function world(height = () => 63) {
    return {
        entity: { position: new Vec3(0.5, 64, 0.5) },
        inventory: { items: () => [], slots: [] },
        entities: {},
        blockAt(p) {
            const y = height(p.x, p.z);
            if (y === null) return null;
            const full = p.y <= y;
            return {
                name: full ? 'stone' : 'air',
                boundingBox: full ? 'block' : 'empty',
                shapes: full ? [[0, 0, 0, 1, 1, 1]] : [],
                position: new Vec3(p.x, p.y, p.z),
            };
        },
    };
}
const visible = {
    isBlockVisible: (b, f) => f.position.y === b.blockAt(f.position).position.y,
    isEntityVisible: () => false,
};

test('survey describes visible ground heights and keeps occluded/unloaded columns unknown', () => {
    const b = world((x, z) => (x === 7 ? null : x > 0 ? 67 : 63));
    const t = terrainSurvey(
        b,
        { isBlockVisible: (_, f) => f.position.x >= 0 && f.position.y === (f.position.x > 0 ? 67 : 63) },
        14,
    );
    assert.ok(t.standing.some(p => p.x === 3 && p.y === 68));
    assert.ok(t.standing.some(p => p.x === 0 && p.y === 64));
    assert.ok(t.unobserved.some(([x, z]) => x === 7 && z === 0));
    assert.ok(t.unobserved.some(([x]) => x < 0));
    assert.ok(!t.standing.some(p => p.x < 0));
    assert.ok(!t.surfaces.some(p => p.x < 0));
    assert.match(t.meaning, /not proven routes/);
});

test('survey reports visible fluid without calling it standing ground', () => {
    const b = world();
    const blockAt = b.blockAt.bind(b);
    b.blockAt = p => (p.y === 63 ? { ...blockAt(p), name: 'water', boundingBox: 'empty', shapes: [] } : blockAt(p));
    const t = terrainSurvey(b, visible, 3);
    assert.equal(t.standing.length, 0);
    assert.ok(t.surfaces.some(p => p.support === 'water' && p.state === 'fluid'));
});

test('preflight respects tolerance, permits unknown geometry and detects enclosed impossible targets', () => {
    const b = world();
    assert.equal(destinationCheck(b, { x: 5, y: 64, z: 0 }, 2), null);
    assert.equal(destinationCheck(b, { x: 5, y: 63, z: 0 }, 2), null); // solid target, standing space nearby
    assert.equal(
        destinationCheck(
            world(() => null),
            { x: 5, y: 40, z: 0 },
            2,
        ),
        null,
    );
    assert.equal(destinationCheck(b, { x: 5, y: 40, z: 0 }, 2).geometry.state, 'obstructed');
    assert.equal(destinationCheck(b, { x: 5, y: 80, z: 0 }, 2).geometry.state, 'not_full_standing_space');
});

test('impossible destination fails before pathfinding and supplies terrain and movement history', async () => {
    const b = world();
    b.game = { gameMode: 'survival' };
    let invoked = 0;
    const tools = createGameTools({
        bot: b,
        perception: visible,
        skills: {
            goToPosition: async () => {
                invoked++;
                return true;
            },
        },
    });
    const go = tools.find(t => t.name === 'go_to');
    const fail = await go.execute('bad', { x: 7, y: 40, z: 0 });
    assert.equal(fail.isError, true);
    assert.equal(fail.details.code, 'no_stand_spot');
    assert.ok(fail.details.facts.terrain.standing.length);
    assert.equal(fail.details.facts.recentNavigation.at(-1).outcome, 'no_stand_spot');
    assert.equal(invoked, 0);
    const ok = await go.execute('good', { x: 7, y: 64, z: 0 });
    assert.ok(!ok.isError);
    assert.equal(invoked, 1);
    assert.equal(navigationHistory(b).at(-1).outcome, 'reached');
});

test('recent routes are bounded and included in fresh observations without invented successes', async () => {
    const b = world();
    for (let i = 0; i < 20; i++)
        recordNavigation(b, { target: { x: i, y: 64, z: 0 }, outcome: i % 2 ? 'reached' : 'no_path' });
    const observe = createObservation({ bot: b, perception: visible, world: { getNearestBlocks: () => [] } });
    const { state } = await observe({ image: false });
    assert.equal(state.recentNavigation.length, 12);
    assert.equal(state.recentNavigation[0].target.x, 8);
    assert.equal(state.recentNavigation.at(-1).outcome, 'reached');
    assert.equal(navigationHistory(world()).length, 0);
});
