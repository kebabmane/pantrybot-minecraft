import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { Vec3 } from 'vec3';
import minecraftData from 'minecraft-data';
import { createWheatHarvestTool } from '../../src/model/approved-wheat.js';
import { createActionRunner, installSkillCompatibility } from '../../src/tools/game-tools.js';

const pos = { x: 20, y: 160, z: -28 };
const crop = age => ({ name: 'wheat', position: pos, getProperties: () => ({ age }) });
function fixture({ runner = false } = {}) {
    let block = crop(7),
        wheat = 0;
    const calls = [];
    const bot = Object.assign(new EventEmitter(), {
        game: { gameMode: 'survival' },
        version: '26.3',
        entity: { position: new Vec3(19.5, 160, -28.5) },
        inventory: Object.assign(new EventEmitter(), {
            items: () => [{ name: 'wheat_seeds', count: 1 }, ...(wheat ? [{ name: 'wheat', count: wheat }] : [])],
        }),
        registry: { blocksByName: { wheat: { id: 3 }, farmland: { id: 4 } } },
        blockAt: p =>
            p.y === 159 ? { name: p.x === 20 ? 'farmland' : 'dirt', position: p, boundingBox: 'block' } : block,
        dig: async () => {
            calls.push('dig');
            block = { name: 'air', position: pos };
        },
        equip: async () => calls.push('equip'),
        placeBlock: async () => {
            calls.push('plant');
            block = crop(0);
        },
        _client: new EventEmitter(),
        collectBlock: { cancelTask() {} },
        clearControlStates() {},
        stopDigging() {},
        deactivateItem() {},
        quit() {},
    });
    bot._client.write = () => {};
    bot.pathfinder = {
        setMovements(m) {
            calls.push('movements');
            assert.equal(m.canDig, false);
            assert.deepEqual(m.scafoldingBlocks, []);
            assert.equal(m.allow1by1towers, false);
            assert.equal(m.canOpenDoors, false);
            assert.equal(m.allowParkour, false);
            // Only the shared stuck-step guard may be present, and it never excludes ordinary farmland.
            assert.ok(
                (m.exclusionAreasStep ?? []).every(
                    f => f({ name: 'farmland', position: { x: 20, y: 159, z: -27 } }) === 0,
                ),
                'level farmland steps are allowed',
            );
        },
        async goto(goal) {
            calls.push('approach');
            // Stand in the crop cell first (GoalBlock), neighbouring tile only as a fallback.
            assert.deepEqual(goal.args, [20, 160, -28]);
            wheat = 1;
        },
        setGoal: () => calls.push('goalStop'),
        stop: () => calls.push('pathStop'),
    };
    if (runner) installSkillCompatibility(bot);
    const pathfinderModule = async () => ({
        Movements: class {
            blocksToAvoid = new Set();
            scafoldingBlocks = [1];
            exclusionAreasStep = [];
            getNeighbors() {
                return [];
            }
        },
        goals: {
            GoalNear: class {
                constructor(...args) {
                    this.args = args;
                }
            },
            GoalBlock: class {
                constructor(...args) {
                    this.args = args;
                }
            },
        },
    });
    const tool = createWheatHarvestTool({ visible: () => true, pathfinderModule });
    return {
        bot,
        calls,
        tool,
        setWheat: n => {
            wheat = n;
        },
        setBlock: b => {
            block = b;
        },
    };
}

test('replants first then uses guarded pathfinder to collect observed wheat', async () => {
    const f = fixture();
    assert.deepEqual(await f.tool.run(pos, { bot: f.bot }), {
        harvested: pos,
        replanted: true,
        wheatCollected: 1,
    });
    assert.deepEqual(f.calls, ['dig', 'equip', 'plant', 'movements', 'approach', 'goalStop', 'pathStop']);
});

test('a replanted crop with no actual pickup reports partial failure, not successful food', async () => {
    const f = fixture();
    f.bot.pathfinder.goto = async () => {
        f.calls.push('approach');
    };
    await assert.rejects(f.tool.run(pos, { bot: f.bot }), /replanted.*no wheat.*collect/i);
    assert.deepEqual(f.calls.slice(0, 5), ['dig', 'equip', 'plant', 'movements', 'approach']);
});

test('unsafe route fails closed, with no second dig', async () => {
    const f = fixture();
    f.bot.pathfinder.goto = async () => {
        throw new Error('No path');
    };
    await assert.rejects(f.tool.run(pos, { bot: f.bot }), /replanted.*no wheat.*collect/i);
    assert.deepEqual(f.calls.slice(0, 4), ['dig', 'equip', 'plant', 'movements']);
    await assert.rejects(f.tool.run({ ...pos, x: 21 }, { bot: f.bot }), /No mature wheat/);
    assert.equal(f.calls.filter(c => c === 'dig').length, 1);
});

test('native A* cannot scaffold over a gap during wheat pickup', async () => {
    const require = createRequire(import.meta.url);
    const { Movements, goals } = require('mineflayer-pathfinder');
    const AStar = require('mineflayer-pathfinder/lib/astar');
    const Move = require('mineflayer-pathfinder/lib/move');
    const f = fixture();
    f.bot.registry = minecraftData('26.3');
    const Block = require('prismarine-block')(f.bot.registry);
    const dirt = f.bot.registry.blocksByName.dirt.minStateId;
    const farmland = f.bot.registry.blocksByName.farmland.minStateId;
    const air = f.bot.registry.blocksByName.air.minStateId;
    f.bot.inventory.items = () => [
        { name: 'wheat_seeds', count: 1 },
        { name: 'dirt', type: f.bot.registry.itemsByName.dirt.id, count: 2 },
    ];
    const originalBlockAt = f.bot.blockAt;
    let routeWorld = false;
    f.bot.blockAt = p => {
        if (!routeWorld) return originalBlockAt(p);
        // Only x=17 (start), x=19 (pickup) and x=20 have support.
        // The one-cell gap at x=18 has no alternate supported route.
        const supported = p.y === 159 && p.z === -28 && [17, 19].includes(p.x);
        const farmlandCell = p.y === 159 && p.z === -28 && p.x === 20;
        const block = Block.fromStateId(farmlandCell ? farmland : supported ? dirt : air, 0);
        block.position = p;
        return block;
    };
    let route;
    f.bot.pathfinder.setMovements = m => {
        f.bot.pathfinder.pickupMovements = m;
    };
    f.bot.pathfinder.goto = async () => {
        routeWorld = true;
        const m = f.bot.pathfinder.pickupMovements;
        assert.equal(
            m
                .getNeighbors(new Move(19, 160, -28, 0, 0))
                .some(step => step.x === 20 && step.y === 160 && step.z === -28),
            true,
            'a level step onto farmland is allowed: walking does not trample it',
        );
        const search = new AStar(
            new Move(17, 160, -28, m.countScaffoldingItems(), 0),
            m,
            new goals.GoalBlock(19, 160, -28),
            2000,
            2000,
        );
        route = search.compute();
        throw new Error('Native route inspected without walking');
    };
    const tool = createWheatHarvestTool({
        visible: () => true,
        pathfinderModule: async () => ({ Movements, goals }),
    });
    await assert.rejects(tool.run(pos, { bot: f.bot }), /replanted.*no wheat.*collect/i);
    assert.ok(route, 'native A* ran against the tool-configured movements');
    assert.notEqual(route.status, 'success', 'gap must not be bridged with scaffolding');
    assert.equal(route.path.flatMap(step => step.toPlace).length, 0);
});

test('action-runner STOP and deadline cancel collection and prevent late movement', async () => {
    for (const mode of ['stop', 'deadline']) {
        const f = fixture({ runner: true });
        let entering;
        const entered = new Promise(resolve => {
            entering = resolve;
        });
        let release;
        f.bot.pathfinder.stop = () => {
            f.calls.push('pathStop');
            release?.();
        };
        f.bot.pathfinder.goto = async () => {
            f.calls.push('approach');
            entering();
            await new Promise(resolve => {
                release = resolve;
            });
        };
        const runner = createActionRunner(f.bot, { defaultTimeoutMs: 1200, settleTimeoutMs: 300 });
        const work = runner.run('harvest_wheat', ctx => f.tool.run(pos, ctx));
        const failed = assert.rejects(work, /Stopped|deadline|cancelled/);
        await entered;
        if (mode === 'stop') await runner.stop();
        else await new Promise(resolve => setTimeout(resolve, 1250));
        release();
        await failed;
        assert.equal(f.calls.filter(c => c === 'plant').length, 1);
        assert.equal(f.calls.filter(c => c === 'approach').length, 1);
    }
});

test('pickup never jumps up or drops onto farmland', () => {
    const f = fixture();
    let movements;
    const original = f.bot.blockAt;
    f.bot.blockAt = p =>
        (p.x === 21 && p.y === 158) || (p.x === 20 && p.y === 159 && p.z === -27)
            ? { name: 'farmland', position: p }
            : original(p);
    f.bot.pathfinder.setMovements = m => {
        movements = m;
    };
    return (async () => {
        const Movements = class {
            exclusionAreasStep = [];
            getNeighbors(node) {
                return [
                    { x: node.x + 1, y: node.y, z: node.z, toPlace: [] }, // level onto farmland at 20,159
                    { x: node.x + 2, y: node.y - 1, z: node.z, toPlace: [] }, // drop onto farmland at 21,158
                    { x: node.x, y: node.y + 1, z: node.z + 1, toPlace: [] }, // jump onto dirt
                    { x: node.x + 1, y: node.y, z: node.z + 1, toPlace: [] }, // diagonal onto farmland at 20,159,-27
                ];
            }
        };
        f.bot.pathfinder.goto = async () => {
            throw new Error('route inspected');
        };
        const tool = createWheatHarvestTool({
            visible: () => true,
            pathfinderModule: async () => ({ Movements, goals: { GoalNear: class {}, GoalBlock: class {} } }),
        });
        await assert.rejects(tool.run(pos, { bot: f.bot }));
        const allowed = movements.getNeighbors({ x: 19, y: 160, z: -28 }).map(m => `${m.x},${m.y},${m.z}`);
        assert.deepEqual(allowed, ['20,160,-28', '19,161,-27']);
    })();
});

test('pickup falls back to a neighbouring tile when the crop cell itself cannot be reached', async () => {
    const f = fixture();
    const goals = [];
    f.bot.pathfinder.goto = async goal => {
        goals.push(goal.args);
        if (goal.args.length === 3) throw new Error('No path');
        f.setWheat?.(1);
    };
    await f.tool.run(pos, { bot: f.bot }).catch(() => {});
    assert.deepEqual(goals, [
        [20, 160, -28],
        [20, 160, -28, 1],
    ]);
});

// Pathfinder refuses; a wheat item lies on the bot's level one block away. Holding forward moves the bot.
function directWalk(f, { dropAt = new Vec3(20.5, 160, -28.5), item = 'wheat', ground } = {}) {
    const controls = [];
    let forward = false;
    f.bot.pathfinder.goto = async () => {
        throw new Error('No path');
    };
    const drop = { name: 'item', position: dropAt, isValid: true, getDroppedItem: () => ({ name: item }) };
    f.bot.entities = { 9: drop };
    f.bot.entity.eyeHeight = 1.62;
    f.bot.lookAt = async () => {};
    // The modified ground applies only once the direct walk starts (it first releases sprint).
    let walking = false;
    const original = f.bot.blockAt;
    if (ground) f.bot.blockAt = p => (walking ? ground(p) : original(p));
    f.bot.setControlState = (control, on) => {
        controls.push(`${control}:${on}`);
        if (control === 'sprint') walking = true;
        if (control === 'forward') forward = on;
    };
    const tick = setInterval(() => {
        if (!forward) return;
        const p = f.bot.entity.position;
        f.bot.entity.position = new Vec3(Math.min(p.x + 0.2, dropAt.x), p.y, p.z);
        // Collect on the same tick that enters the tool’s half-block stopping radius.
        if (f.bot.entity.position.x > dropAt.x - 0.5) {
            drop.isValid = false;
            f.setWheat(1);
        }
    }, 20);
    return { controls, done: () => clearInterval(tick) };
}

test('when the pathfinder will not move, the bot walks level to the dropped wheat without jumping', async () => {
    const f = fixture();
    const w = directWalk(f);
    try {
        const result = await f.tool.run(pos, { bot: f.bot });
        assert.equal(result.wheatCollected, 1);
        assert.ok(w.controls.includes('sprint:false') && w.controls.includes('jump:false'));
        assert.ok(!w.controls.includes('jump:true') && !w.controls.includes('sprint:true'));
        assert.equal(w.controls.at(-1), 'forward:false', 'forward is released');
    } finally {
        w.done();
    }
});

test('the direct walk never steps off a ledge, into a hazard, toward a lower drop or to a non-wheat item', async () => {
    const cases = [
        ['drop below', { dropAt: new Vec3(20.5, 159, -28.5) }, /drop is not on your level/],
        ['not wheat', { item: 'wheat_seeds' }, /no dropped wheat seen/],
        [
            'edge ahead',
            { ground: p => ({ name: 'air', position: p, boundingBox: 'empty' }) },
            /stopped before an edge or hazard/,
        ],
        [
            'water ahead',
            {
                ground: p =>
                    p.y === 159
                        ? { name: 'farmland', position: p, boundingBox: 'block' }
                        : { name: 'water', position: p, boundingBox: 'empty' },
            },
            /stopped before an edge or hazard/,
        ],
    ];
    for (const [label, options, message] of cases) {
        const f = fixture();
        const w = directWalk(f, options);
        try {
            await assert.rejects(f.tool.run(pos, { bot: f.bot }), message, label);
            assert.ok(!w.controls.includes('forward:true'), `${label}: never walked`);
        } finally {
            w.done();
        }
    }
});

test('a failed pickup says why, so the next attempt can be diagnosed', async () => {
    const f = fixture();
    f.bot.pathfinder.goto = async () => {
        throw new Error('No path');
    };
    await assert.rejects(
        f.tool.run(pos, { bot: f.bot }),
        /no wheat collected \(crop cell: No path; neighbour: No path; direct walk: no dropped wheat seen\)/,
    );
});
