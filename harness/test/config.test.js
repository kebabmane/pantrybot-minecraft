import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultSandbox, resolveConfig } from '../src/config.js';

test('default sandbox prefers e2b with a key, then docker, then local', () => {
    assert.equal(
        defaultSandbox({ E2B_API_KEY: 'k' }, () => true),
        'e2b',
    );
    assert.equal(
        defaultSandbox({}, () => true),
        'docker',
    );
    assert.equal(
        defaultSandbox({}, () => false),
        'local',
    );
});

test('explicit sandbox and docker settings flow into the resolved config', () => {
    const config = resolveConfig([{ objective: 'x', sandbox: 'docker', dockerImage: 'img:1', dockerMemory: '4g' }], {
        env: {},
        probeDocker: () => false,
    });
    assert.equal(config.sandbox.kind, 'docker');
    assert.equal(config.sandbox.image, 'img:1');
    assert.equal(config.sandbox.memory, '4g');
});

test('unknown sandbox kinds are rejected', () => {
    assert.throws(
        () => resolveConfig([{ objective: 'x', sandbox: 'vm' }], { env: {}, probeDocker: () => false }),
        /sandbox must be one of none, local, docker, e2b/,
    );
});

test('a household gives each bot its peers and roles; the reserve chest defaults to a minimum of 8', () => {
    const household = { PantryBot: 'coordinator', QuarryBot: 'miner', FarmBot: 'farmer' };
    const config = resolveConfig(
        [{ objective: 'x', name: 'FarmBot', sandbox: 'local', household, reserveChest: { x: 17, y: 160, z: -21 } }],
        { env: {}, probeDocker: () => false },
    );
    assert.deepEqual(config.peers, ['PantryBot', 'QuarryBot']);
    assert.deepEqual(config.household, household);
    assert.deepEqual(config.reserveChest, { x: 17, y: 160, z: -21, min: 8 });
    const bad = extra => () =>
        resolveConfig([{ objective: 'x', sandbox: 'local', ...extra }], { env: {}, probeDocker: () => false });
    assert.throws(bad({ household: { 'Bad Name': 'miner' } }), /household entries/);
    assert.throws(bad({ household: { QuarryBot: 'Miner!' } }), /household entries/);
    assert.throws(bad({ reserveChest: { x: 1, y: 2 } }), /reserveChest/);
    assert.throws(bad({ reserveChest: { x: 1, y: 2, z: 3, min: 0 } }), /reserveChest/);
});

test('a household role may not share a bot name', () => {
    assert.throws(
        () =>
            resolveConfig(
                [{ objective: 'x', sandbox: 'local', household: { PantryBot: 'coordinator', Miner: 'miner' } }],
                {
                    env: {},
                    probeDocker: () => false,
                },
            ),
        /role must not be the same as a bot name/,
    );
});

test('homeBeds lists exact bed positions for bedtime', () => {
    const resolve = homeBeds =>
        resolveConfig([{ objective: 'x', sandbox: 'local', homeBeds }], { env: {}, probeDocker: () => false });
    assert.deepEqual(resolve([{ x: 317, y: 166, z: -313 }]).homeBeds, [{ x: 317, y: 166, z: -313 }]);
    assert.deepEqual(resolve(undefined).homeBeds, []);
    assert.throws(() => resolve([{ x: 1, y: 2 }]), /homeBeds entries/);
});
