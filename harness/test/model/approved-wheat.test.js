import test from 'node:test';
import assert from 'node:assert/strict';
import minecraftData from 'minecraft-data';
import prismarineBlock from 'prismarine-block';
import { Vec3 } from 'vec3';
import { createWheatHarvestTool, validateApprovedWheat } from '../../src/model/approved-wheat.js';

const pos = { x: 20, y: 160, z: -28 };
const crop = age => ({ name: 'wheat', position: pos, getProperties: () => ({ age }) });
function fixture() {
    let block = crop(7);
    let wheat = 0;
    const calls = [];
    const bot = {
        entity: { position: { distanceTo: () => 3 } },
        inventory: {
            items: () => [
                { name: 'wheat_seeds', count: 1, type: 999 },
                ...(wheat ? [{ name: 'wheat', count: wheat }] : []),
            ],
        },
        blockAt: p => (p.y === 159 ? { name: 'farmland', position: p } : block),
        async dig() {
            calls.push('dig');
            block = { name: 'air', position: pos };
        },
        async equip() {
            calls.push('equip');
        },
        async placeBlock() {
            calls.push('plant');
            block = crop(0);
            wheat = 1;
        },
    };
    const tool = createWheatHarvestTool({ visible: () => true });
    return { bot, calls, tool, setBlock: b => (block = b), setWheat: n => (wheat = n) };
}

test('approval is bounded to exact integer crop cells, and rejects malformed settings', () => {
    assert.deepEqual(validateApprovedWheat([pos]), [pos]);
    for (const value of [[{ ...pos, x: 20.5 }], [pos, pos], Array.from({ length: 9 }, (_, x) => ({ ...pos, x }))])
        assert.throws(() => validateApprovedWheat(value), /approvedWheat/);
    assert.deepEqual(validateApprovedWheat(undefined), []);
});

test('guarded wheat harvest replants the same farmland and reports observed pickup', async () => {
    const f = fixture();
    const result = await f.tool.run(pos, { bot: f.bot });
    assert.deepEqual(f.calls, ['dig', 'equip', 'plant']);
    assert.deepEqual(result, { harvested: pos, replanted: true, wheatCollected: 1 });
});

test('native-style delayed block updates are observed before collection', async () => {
    const f = fixture();
    f.bot.dig = async () => {
        f.calls.push('dig');
        setTimeout(() => f.setBlock({ name: 'air', position: pos }), 80);
    };
    f.bot.placeBlock = async () => {
        f.calls.push('plant');
        setTimeout(() => {
            f.setBlock(crop(0));
            f.setWheat(1);
        }, 80);
    };
    assert.deepEqual(await f.tool.run(pos, { bot: f.bot }), { harvested: pos, replanted: true, wheatCollected: 1 });
    assert.deepEqual(f.calls, ['dig', 'equip', 'plant']);
});

test('inventory pickup is reported only if wheat count actually rises', async () => {
    const f = fixture();
    let wheat = 0;
    f.bot.inventory.items = () => [
        { name: 'wheat_seeds', count: 1 },
        { name: 'wheat', count: wheat },
    ];
    f.bot.placeBlock = async () => {
        f.calls.push('plant');
        f.setBlock(crop(0));
        wheat = 1;
    };
    assert.equal((await f.tool.run(pos, { bot: f.bot })).wheatCollected, 1);
});

test('native 26.3 wheat age properties arrive as numeric strings', async () => {
    const data = minecraftData('26.3');
    assert.equal(data.version.version, 777);
    const Block = prismarineBlock(data.version.minecraftVersion);
    const nativeCrop = age => {
        const block = Block.fromStateId(data.blocksByName.wheat.minStateId + age, 0);
        block.position = new Vec3(pos.x, pos.y, pos.z);
        return block;
    };
    const f = fixture();
    f.setBlock(nativeCrop(7));
    assert.equal(f.bot.blockAt(pos).getProperties().age, '7');
    f.bot.placeBlock = async () => {
        f.calls.push('plant');
        f.setBlock(nativeCrop(0));
        f.setWheat(1);
    };
    assert.equal((await f.tool.run(pos, { bot: f.bot })).replanted, true);
});

test('crop tool never breaks immature wheat, without seeds, or unsafe/hidden blocks', async () => {
    const f = fixture();
    f.setBlock(crop(6));
    await assert.rejects(f.tool.run(pos, { bot: f.bot }), /mature/);
    f.setBlock(crop(7));
    f.bot.inventory.items = () => [];
    await assert.rejects(f.tool.run(pos, { bot: f.bot }), /seeds/);
    f.bot.inventory.items = () => [{ name: 'wheat_seeds', count: 1 }];
    f.bot.blockAt = () => ({ name: 'dirt', position: pos });
    await assert.rejects(f.tool.run(pos, { bot: f.bot }), /farmland|mature/);
    assert.deepEqual(f.calls, []);
    const hidden = createWheatHarvestTool({ visible: () => false });
    await assert.rejects(hidden.run(pos, { bot: fixture().bot }), /visible/);
});

test('STOP before or after dig forbids further mutations', async () => {
    const f = fixture();
    f.bot.interrupt_code = 'stop';
    await assert.rejects(f.tool.run(pos, { bot: f.bot }), /interrupted/);
    assert.deepEqual(f.calls, []);
    f.bot.interrupt_code = null;
    f.bot.dig = async () => {
        f.calls.push('dig');
        f.bot.interrupt_code = 'stop';
    };
    await assert.rejects(f.tool.run(pos, { bot: f.bot }), /interrupted/);
    assert.deepEqual(f.calls, ['dig']);
});

test('any farm cell can be harvested and replanted, not only the configured home cells', async () => {
    const f = fixture();
    const elsewhere = { x: -40, y: 160, z: 77 };
    const at = age => ({ name: 'wheat', position: elsewhere, getProperties: () => ({ age }) });
    f.setBlock(at(7));
    const dig = f.bot.dig;
    f.bot.dig = async () => {
        await dig();
        f.setBlock({ name: 'air', position: elsewhere });
    };
    f.bot.placeBlock = async () => {
        f.calls.push('plant');
        f.setBlock(at(0));
        f.setWheat(1);
    };
    assert.equal((await f.tool.run(elsewhere, { bot: f.bot })).replanted, true);
    assert.deepEqual(f.calls, ['dig', 'equip', 'plant']);
});
