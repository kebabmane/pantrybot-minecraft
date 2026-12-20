// A small block world and bot for the long-running game tools (mine_tunnel, light_area, guard).
import { Vec3 } from 'vec3';
import { createGameTools } from '../../../src/tools/game-tools.js';

const FULL = [[0, 0, 0, 1, 1, 1]];
const SHAPES = { farmland: [[0, 0, 0, 1, 0.9375, 1]], ladder: [[0, 0, 0.8125, 1, 1, 1]] };
const OPEN = /^(air|cave_air|water|lava|torch|wall_torch|wheat|short_grass)$/;

export function fakeWorld({ start = [0.5, 64, 0.5], ground = () => 'stone', items = [] } = {}) {
    const set = new Map(),
        calls = [];
    const key = (x, y, z) => `${x},${y},${z}`;
    const nameAt = (x, y, z) => set.get(key(x, y, z)) ?? ground(x, y, z) ?? 'air';
    const block = (x, y, z) => {
        const name = nameAt(x, y, z),
            open = OPEN.test(name);
        return {
            name,
            position: new Vec3(x, y, z),
            boundingBox: open ? 'empty' : 'block',
            shapes: open ? [] : (SHAPES[name] ?? FULL),
            diggable: name !== 'bedrock',
        };
    };
    const inventory = items.map(([name, count], i) => ({ name, count, type: 100 + i }));
    const b = {
        calls,
        set: (x, y, z, name) => set.set(key(x, y, z), name),
        nameAt,
        username: 'Test',
        game: { gameMode: 'survival' },
        health: 20,
        food: 20,
        time: { timeOfDay: 6000 },
        entity: {
            id: 0,
            position: new Vec3(...start),
            velocity: new Vec3(0, 0, 0),
            onGround: true,
            yaw: 0,
            pitch: 0,
            eyeHeight: 1.62,
            height: 1.62,
        },
        entities: {},
        players: {},
        heldItem: null,
        inventory: {
            items: () => inventory.filter(i => i.count > 0),
            slots: new Array(46).fill(null),
        },
        give(name, count = 1) {
            const it = inventory.find(i => i.name === name);
            if (it) it.count += count;
            else inventory.push({ name, count, type: 100 + inventory.length });
        },
        take(name) {
            const it = inventory.find(i => i.name === name && i.count > 0);
            if (it) it.count--;
        },
        blockAt: v => block(Math.floor(v.x), Math.floor(v.y), Math.floor(v.z)),
        async equip(item) {
            calls.push(['equip', item.name]);
            b.heldItem = item;
        },
        // Override per test to simulate drops, falling gravel, ...
        onDig: () => {},
        async dig(blk) {
            const { x, y, z } = blk.position;
            calls.push(['dig', x, y, z, blk.name]);
            set.set(key(x, y, z), 'air');
            await b.onDig(blk);
        },
        async lookAt() {},
        attack: e => calls.push(['attack', e.id]),
        pathfinder: {
            goto: async g => {
                calls.push(['goto', g.x, g.y, g.z]);
                b.entity.position = new Vec3(g.x + 0.5, g.y, g.z + 0.5);
            },
            setGoal: g => {
                calls.push(['setGoal', g?.constructor?.name ?? null]);
                b.onGoal?.(g);
            },
            setMovements: () => {},
            stop: () => {},
        },
        clearControlStates() {},
        stopDigging() {},
        deactivateItem() {},
        quit() {},
        chat() {},
        emit() {},
        on() {},
        removeListener() {},
    };
    return b;
}

export function toolsFor(b, { visible = () => true, attackRefusal, homeZones } = {}) {
    const perception = {
        isBlockVisible: () => true,
        isEntityVisible: (_b, e) => visible(e),
        supportFaceSight: () => ({ valid: true, facing: true, clear: true, distance: 1 }),
        placementReach: () => 4.5,
    };
    const skills = {
        placeAt: async (_bot, type, x, y, z, face) => {
            b.calls.push(['place', type, x, y, z]);
            b.set(x, y, z, type === 'torch' && face !== 'bottom' ? 'wall_torch' : type);
            b.take(type);
            return true;
        },
    };
    const tools = createGameTools({
        bot: b,
        perception,
        skills,
        attackRefusal,
        ...(homeZones ? { homeZones } : {}),
        observe: async () => ({ state: {}, frame: null }),
    });
    return (name, args, signal = new AbortController().signal) =>
        tools.find(t => t.name === name).execute('id', args, signal);
}

export const resultOf = r => {
    const v = JSON.parse(r.content[0].text);
    return v.result ?? v;
};
export const digs = b => b.calls.filter(c => c[0] === 'dig').map(c => c.slice(1, 4).join(','));
export const places = b => b.calls.filter(c => c[0] === 'place').map(c => `${c[1]}@${c.slice(2).join(',')}`);

// Shift Date.now for tests of time limits; returns a restore function.
export function shiftClock() {
    const real = Date.now;
    let offset = 0;
    Date.now = () => real() + offset;
    return {
        advance: ms => {
            offset += ms;
        },
        restore: () => {
            Date.now = real;
        },
    };
}
