import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    createWorkMemory,
    createWorkJournalTool,
    createWorkAssignmentTool,
    helperCheckIn,
    HELPER_CHECK_IN,
    sampleApprovedWheat,
    hasSafeInventoryFood,
    standbySurvivalConditions,
} from '../../src/model/work-memory.js';

const temporary = async fn => {
    const dir = mkdtempSync(join(tmpdir(), 'resident-memory-'));
    try {
        await fn(join(dir, 'work-memory.json'));
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
};

test('inventory food checks reject risky, valuable, missing or malformed food', () => {
    for (const name of ['bread', 'apple', 'carrot', 'cooked_beef', 'baked_potato', 'mushroom_stew', 'sweet_berries'])
        assert.equal(hasSafeInventoryFood([{ name, count: 1 }]), true, name);
    for (const name of [
        'rotten_flesh',
        'chicken',
        'pufferfish',
        'spider_eye',
        'poisonous_potato',
        'suspicious_stew',
        'golden_apple',
        'enchanted_golden_apple',
    ])
        assert.equal(hasSafeInventoryFood([{ name, count: 1 }]), false, name);
    for (const count of [0, -1, NaN, Infinity, '1', 0.5])
        assert.equal(hasSafeInventoryFood([{ name: 'bread', count }]), false);
    for (const items of [null, undefined, {}, [null]]) assert.equal(hasSafeInventoryFood(items), false);
});

test('standby survival conditions reject unavailable telemetry rather than inventing false transitions', () => {
    const bot = { health: 20, food: 20, time: { timeOfDay: 6000 }, inventory: { items: () => [] } };
    assert.deepEqual(standbySurvivalConditions(bot), {
        daylight: true,
        foodAvailable: false,
        recovered: true,
        matureHomeWheat: false,
    });
    for (const value of [undefined, null, NaN, Infinity, '20']) {
        assert.equal(standbySurvivalConditions({ ...bot, health: value }), null);
        assert.equal(standbySurvivalConditions({ ...bot, food: value }), null);
        assert.equal(standbySurvivalConditions({ ...bot, time: { timeOfDay: value } }), null);
    }
    assert.equal(standbySurvivalConditions({ ...bot, inventory: { items: () => null } }), null);
    assert.deepEqual(
        standbySurvivalConditions({
            ...bot,
            health: 8,
            food: 6,
            time: { timeOfDay: 18000 },
            inventory: { items: () => [{ name: 'bread', count: 1 }] },
        }),
        { daylight: false, foodAvailable: true, recovered: false, matureHomeWheat: false },
    );
});

test('standby crop readiness reads only approved loaded mature cells, even indoors without line of sight', () => {
    const approved = { x: 20, y: 160, z: -28 };
    let age = 6;
    const bot = {
        health: 20,
        food: 20,
        time: { timeOfDay: 6000 },
        inventory: { items: () => [] },
        blockAt: p => ({ name: 'wheat', position: p, getProperties: () => ({ age }) }),
    };
    assert.equal(standbySurvivalConditions(bot, [approved]).matureHomeWheat, false);
    age = 7;
    assert.equal(standbySurvivalConditions(bot, [approved]).matureHomeWheat, true);
    bot.blockAt = () => null;
    assert.equal(standbySurvivalConditions(bot, [approved]).matureHomeWheat, false);
});

test('observed inventory is factual memory and air events are not mining evidence', () =>
    temporary(file => {
        const memory = createWorkMemory(file);
        memory.recordEvidence('dug', 'air', { x: 1, y: 79, z: 0 });
        memory.recordInventory([
            { name: 'oak_log', count: 6 },
            { name: 'oak_log', count: 6 },
        ]);
        memory.recordInventory([{ name: 'oak_log', count: 12 }]);
        const restarted = createWorkMemory(file);
        assert.match(restarted.context(), /Inventory observed: oak_log=12/);
        assert.doesNotMatch(restarted.context(), /dug air/);
        assert.equal(JSON.parse(readFileSync(file, 'utf8')).activity.length, 1);
    }));

test('paused autonomy without a human goal can explicitly resume after restart', () =>
    temporary(file => {
        const memory = createWorkMemory(file);
        memory.pause();
        const restarted = createWorkMemory(file);
        assert.equal(restarted.isPaused, true);
        assert.equal(restarted.resume(), true);
        assert.equal(restarted.isPaused, false);
        assert.equal(restarted.activeGoal, null);
        assert.equal(createWorkMemory(file).isPaused, false);
    }));

test('assigned house survives resource progress and restart, with bounded factual context', () =>
    temporary(file => {
        const memory = createWorkMemory(file);
        memory.assign({ id: 7, text: 'Build a two-story house near spawn', from: 'Alex' });
        memory.update({ progress: 'Gathered 12 oak logs for the second floor', location: { x: 12, y: 64, z: -7 } });
        const restarted = createWorkMemory(file);
        assert.match(restarted.context(), /Build a two-story house near spawn/);
        assert.match(restarted.context(), /Gathered 12 oak logs/);
        assert.match(restarted.context(), /12,64,-7/);
        assert.match(restarted.context(), /Current goalId: 7/);
        assert.equal(restarted.activeGoal?.id, 7);
        assert.equal(restarted.assign({ id: 7, text: 'duplicate delivery', from: 'Alex' }), false);
        assert.doesNotMatch(restarted.context(), /duplicate delivery/);
        assert.ok(restarted.context().length <= 1800);
        assert.equal(JSON.parse(readFileSync(file, 'utf8')).version, 1);
    }));

test('legacy/corrupt memory loads safely; journal never stores arbitrary tool output or public message content', () =>
    temporary(file => {
        writeFileSync(file, '{"legacy":true}');
        const memory = createWorkMemory(file);
        assert.equal(memory.activeGoal, null);
        memory.assign({ id: 1, from: 'Alex', text: 'Build the house' });
        memory.update({ progress: 'Floor complete', location: { x: 1, y: 70, z: 3 } });
        assert.doesNotMatch(memory.context(), /legacy/);
        assert.equal(createWorkMemory(file).activeGoal.text, 'Build the house');
    }));

test('private journal tool archives only explicitly named human goal as unverified report', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'resident-memory-'));
    try {
        const memory = createWorkMemory(join(dir, 'work-memory.json'));
        memory.assign({ id: 3, text: 'Build a house', from: 'Alex' });
        const tool = createWorkJournalTool(memory, () => ({ x: 9.9, y: 64, z: -3.2 }));
        await tool.execute('id', { progress: 'Walls done' });
        assert.match(createWorkMemory(join(dir, 'work-memory.json')).context(), /9,64,-4/);
        await assert.rejects(tool.execute('id', { progress: 'x'.repeat(181) }), /180/);
        await assert.rejects(tool.execute('id', { progress: 'House finished', complete: true }), /goalId and goal/);
        await assert.rejects(
            tool.execute('id', { progress: 'Logs finished', complete: true, goalId: 3, goal: 'Gather logs' }),
            /current project/,
        );
        const result = await tool.execute('id', {
            progress: 'House finished',
            complete: true,
            goalId: 3,
            goal: 'Build a house',
        });
        assert.match(result.content[0].text, /Project reported complete\./);
        assert.doesNotMatch(result.content[0].text, /awaiting human review/);
        const restored = createWorkMemory(join(dir, 'work-memory.json'));
        assert.equal(restored.resumeWork(), '');
        assert.equal(restored.activeGoal, null);
        assert.match(restored.context(), /Build a house/);
        assert.match(restored.context(), /reported complete/);
        assert.doesNotMatch(restored.context(), /Recent factual progress.*House finished/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('new goals replace and queue the current project; one goal per message survives restart replay', () =>
    temporary(file => {
        const m = createWorkMemory(file);
        assert.equal(m.assign({ id: 1, from: 'Alex', text: 'Build a two-story house' }), true);
        m.recordEvidence('placed', 'oak_planks', { x: 1, y: 64, z: 2 });
        assert.equal(m.assign({ id: 2, from: 'Alex', text: 'Plant a wheat patch', queue: true }), true);
        assert.equal(m.activeGoal.text, 'Build a two-story house');
        assert.match(m.context(), /Queued work: Plant a wheat patch/);
        assert.equal(m.assign({ id: 6, from: 'Alex', text: 'Build a barn too' }), true);
        assert.equal(m.assign({ id: 6, from: 'Alex', text: 'Build a barn, reworded on replay' }), false);
        const restored = createWorkMemory(file);
        assert.match(restored.context(), /barn/);
        assert.match(restored.context(), /Queued work: Build a two-story house \(goalId 1\).*; Plant a wheat patch/);
        restored.update({ progress: 'Observed barn blocks placed' });
        restored.finish({ goalId: 6, goal: 'Build a barn too' });
        assert.equal(restored.activeGoal, null, 'the model chooses the next queued job');
        restored.activate({ goalId: 1 });
        assert.match(createWorkMemory(file).context(), /two-story house/);
        assert.match(createWorkMemory(file).context(), /Observed placed oak_planks/);
        assert.equal(restored.assign({ id: 3, from: 'Alex', text: 'stale job' }), false);
    }));

test('stop preserves paused goal across restart until explicit resume; rejects malformed persisted data', () =>
    temporary(file => {
        const m = createWorkMemory(file);
        m.assign({ id: 3, from: 'Alex', text: 'Build a house' });
        m.pause();
        assert.equal(createWorkMemory(file).resumeWork(), '');
        const again = createWorkMemory(file);
        assert.equal(again.resume(), true);
        assert.match(createWorkMemory(file).resumeWork(), /Build a house/);
        writeFileSync(file, JSON.stringify({ version: 1, goal: { id: 3, text: 'bad', from: {} }, pending: [] }));
        assert.equal(createWorkMemory(file).activeGoal, null);
        writeFileSync(file, '{broken');
        assert.equal(createWorkMemory(file).activeGoal, null);
    }));

test('LLM completion claim is archived only as unverified, never as factual progress', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'resident-memory-'));
    try {
        const m = createWorkMemory(join(dir, 'work-memory.json'));
        m.assign({ id: 1, from: 'Alex', text: 'Build house' });
        const tool = createWorkJournalTool(m, () => ({ x: 1, y: 64, z: 2 }));
        await tool.execute('id', {
            progress: 'I built the entire house',
            complete: true,
            goalId: 1,
            goal: 'Build house',
        });
        assert.match(m.context(), /Build house/);
        assert.doesNotMatch(m.context(), /Recent factual progress: I built/);
        assert.match(m.context(), /unverified notes/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('historical projects retain bounded observed and unverified notes after new work and restart', () =>
    temporary(file => {
        const m = createWorkMemory(file);
        m.assign({ id: 1, from: 'Alex', text: 'Build a two-story house' });
        m.recordEvidence('placed', 'oak_planks', { x: 1, y: 64, z: 2 });
        m.update({ progress: 'Roof allegedly finished', verified: false });
        assert.throws(() => m.update({ progress: 'Logs gathered', complete: true }), /explicit goal identity/);
        assert.equal(m.activeGoal.text, 'Build a two-story house');
        m.finish({ goalId: 1, goal: 'Build a two-story house', reported: true });
        assert.equal(m.resumeWork(), '');
        assert.equal(m.resume(), false, 'resume does not reopen an arbitrary completed project');
        assert.equal(m.review({ goalId: 1, confirmed: false }), true);
        assert.equal(createWorkMemory(file).resumeWork(), 'Build a two-story house');
        m.finish({ goalId: 1, goal: 'Build a two-story house', reported: true });
        m.assign({ id: 2, from: 'Alex', text: 'Build a barn' });
        const restarted = createWorkMemory(file);
        assert.match(
            restarted.context(),
            /two-story house.*reported complete.*Observed placed oak_planks.*unverified notes: Roof allegedly finished/,
        );
        assert.equal(restarted.review({ goalId: 1, confirmed: false }), true);
        assert.equal(createWorkMemory(file).resumeWork(), 'Build a two-story house');
        assert.match(createWorkMemory(file).context(), /Queued work: Build a barn/);
        restarted.finish({ goalId: 1, goal: 'Build a two-story house', reported: true });
        assert.equal(restarted.review({ goalId: 1 }), true);
        assert.match(createWorkMemory(file).context(), /confirmed complete/);
        for (let id = 3; id <= 14; id++) {
            const goal = `Build project ${id}`;
            restarted.assign({ id, from: 'Alex', text: goal });
            restarted.finish({ goalId: id, goal, reported: true });
        }
        const persisted = JSON.parse(readFileSync(file, 'utf8'));
        assert.ok(persisted.history.length <= 8);
        assert.ok(persisted.history.every(g => g.journal.length <= 8 && g.unverified.length <= 4));
    }));

test('manage_work only records goals and resumes that cite a received player request', async () =>
    temporary(async file => {
        const m = createWorkMemory(file);
        const requests = new Map([[4, { sender: 'AlexCraft' }]]);
        let accepted = 0;
        const tool = createWorkAssignmentTool(m, { request: id => requests.get(id), onAccepted: () => accepted++ });
        await assert.rejects(
            tool.execute('id', { action: 'assign', messageId: 9, goal: 'Get wood' }),
            /player's request/,
        );
        await assert.rejects(tool.execute('id', { action: 'assign', messageId: 4 }), /goal/);
        await assert.rejects(tool.execute('id', { action: 'teleport', messageId: 4 }), /action/);
        assert.equal(accepted, 0);
        const result = await tool.execute('id', {
            action: 'assign',
            messageId: 4,
            goal: 'Gather about 16 logs from trees away from the house',
        });
        assert.match(result.content[0].text, /goalId 4/);
        assert.equal(m.activeGoal.from, 'AlexCraft', 'sender comes from the message, not the model');
        await assert.rejects(tool.execute('id', { action: 'queue', messageId: 4, goal: 'again' }), /already produced/);
        m.pause();
        requests.set(5, { sender: 'AlexCraft' });
        await tool.execute('id', { action: 'resume', messageId: 5 });
        assert.equal(m.isPaused, false);
        assert.equal(accepted, 2);
    }));

test('autonomous observed activity and unverified notes survive restart without inventing a human goal', async () =>
    temporary(async file => {
        const m = createWorkMemory(file);
        m.recordEvidence('dug', 'oak_log', { x: 4, y: 65, z: 8 });
        m.recordEvidence('placed', 'crafting_table', { x: 5, y: 65, z: 8 });
        const tool = createWorkJournalTool(m, () => ({ x: 5, y: 65, z: 8 }));
        const result = await tool.execute('id', { progress: 'Crafted a wooden pickaxe for later' });
        assert.match(result.content[0].text, /Unverified/);
        const restarted = createWorkMemory(file);
        assert.equal(restarted.activeGoal, null);
        assert.equal(restarted.resumeWork(), '');
        assert.match(restarted.context(), /Observed dug oak_log/);
        assert.match(restarted.context(), /Observed placed crafting_table/);
        assert.match(restarted.context(), /Unverified autonomous notes: Crafted a wooden pickaxe/);
        assert.match(restarted.context(), /Current goal: none/);
        await assert.rejects(
            tool.execute('id', { progress: 'All done', complete: true, goalId: 0, goal: 'Build a house' }),
            /current project/,
        );
        for (let i = 0; i < 12; i++) m.recordEvidence('dug', 'stone', { x: i, y: 65, z: 8 });
        assert.equal(JSON.parse(readFileSync(file, 'utf8')).activity.length, 8);
    }));

test('idle check-ins only happen with no family work and respect a rolling daily cap', () =>
    temporary(file => {
        const m = createWorkMemory(file);
        const day = 86400000;
        assert.deepEqual(helperCheckIn(m, { now: 1000, dailyCap: 2 }), { key: 'helper', text: HELPER_CHECK_IN });
        assert.ok(HELPER_CHECK_IN.length <= 500, 'fits the session proactive text bound');
        assert.ok(helperCheckIn(m, { now: 2000, dailyCap: 2 }));
        assert.equal(helperCheckIn(createWorkMemory(file), { now: 3000, dailyCap: 2 }), null, 'cap survives restart');
        assert.ok(helperCheckIn(m, { now: 1000 + day + 1, dailyCap: 2 }), 'rolling window frees a slot');
        m.assign({ id: 1, from: 'Alex', text: 'Build a barn' });
        assert.equal(helperCheckIn(m, { now: 3 * day, dailyCap: 2 }), null, 'family work comes first');
        m.clear();
        m.pause();
        assert.equal(helperCheckIn(m, { now: 4 * day, dailyCap: 2 }), null, 'a player stop also stops check-ins');
        assert.equal(helperCheckIn(createWorkMemory(file), { now: 5 * day, dailyCap: 0 }), null);
    }));

test('own-initiative jobs give way to family requests and are reported once when finished', () =>
    temporary(file => {
        const m = createWorkMemory(file);
        assert.equal(m.assign({ id: 0, from: 'PantryBot', text: 'Craft a full set of iron armour', own: true }), true);
        assert.match(m.context(), /Craft a full set of iron armour \(your own initiative\)/);
        assert.equal(m.resumeWork(), 'Craft a full set of iron armour', 'own work continues like any job');
        assert.equal(m.assign({ id: 0, from: 'PantryBot', text: 'Second own job', own: true }), false);
        assert.equal(m.assign({ id: 4, from: 'Alex', text: 'Fence the sheep pen' }), true);
        assert.match(m.context(), /Fence the sheep pen \(family request from Alex\)/);
        assert.match(
            m.context(),
            /Queued work: Craft a full set of iron armour/,
            'unfinished own work is preserved for model selection',
        );
        assert.equal(m.assign({ id: 0, from: 'PantryBot', text: 'Restock bread', own: true }), false);
        m.finish({ goalId: 4, goal: 'Fence the sheep pen' });
        m.assign({ id: 0, from: 'PantryBot', text: 'Restock 16 bread', own: true });
        assert.equal(m.finish({ goalId: 0, goal: 'Restock 16 bread' }), 'done on own initiative');
        const restored = createWorkMemory(file);
        assert.match(restored.context(), /Restock 16 bread \[done on own initiative/);
        assert.deepEqual(restored.takeUnreported(), ['Restock 16 bread']);
        assert.deepEqual(createWorkMemory(file).takeUnreported(), []);
    }));

test('home trail records a bounded route back and resets near home or after a teleport', () =>
    temporary(file => {
        const m = createWorkMemory(file);
        m.recordPosition({ x: 500, y: 64, z: 0 });
        assert.match(m.context(), /Home: not set/);
        assert.deepEqual(m.setHome({ x: 10.7, y: 64.2, z: -3.1 }), { x: 10, y: 64, z: -4 });
        for (let x = 10; x <= 130; x += 4) m.recordPosition({ x, y: 64, z: -4 });
        const route = createWorkMemory(file)
            .context()
            .match(/Route home \(go_to in this order\): ([^.]+)\./)[1];
        assert.deepEqual(route.split(' > '), [
            '130,64,-4',
            '106,64,-4',
            '82,64,-4',
            '58,64,-4',
            '34,64,-4',
            '10,64,-4',
        ]);
        m.recordPosition({ x: 20, y: 64, z: -4 });
        m.recordPosition({ x: 15, y: 64, z: -4 });
        assert.doesNotMatch(m.context(), /Route home/, 'back home clears the trail');
        for (let x = 10; x <= 4000; x += 30) m.recordPosition({ x, y: 64, z: -4 });
        assert.ok(JSON.parse(readFileSync(file, 'utf8')).trail.length <= 32);
        const length = JSON.parse(readFileSync(file, 'utf8')).trail.length;
        m.recordPosition({ x: 4200, y: 70, z: 900 });
        assert.equal(JSON.parse(readFileSync(file, 'utf8')).trail.length, length + 1, 'a long go_to extends the route');
        m.resetTrail();
        assert.doesNotMatch(m.context(), /Route home/, 'death or respawn invalidates the trail');
    }));

test('manage_work own, stock targets and home: provenance where the family is involved', async () =>
    temporary(async file => {
        const m = createWorkMemory(file);
        const requests = new Map([[7, { sender: 'AlexCraft' }]]);
        let at = { x: 1.5, y: 64, z: 2.5 },
            resumed = 0;
        const tool = createWorkAssignmentTool(m, {
            request: id => requests.get(id),
            onAccepted: () => resumed++,
            position: () => at,
            self: 'PantryBot',
        });
        assert.match((await tool.execute('id', { action: 'set_home' })).content[0].text, /1,64,2/);
        at = { x: 300, y: 70, z: 300 };
        await assert.rejects(tool.execute('id', { action: 'set_home' }), /player's request/, 'cannot move home alone');
        await tool.execute('id', { action: 'set_home', messageId: 7 });
        assert.match(m.context(), /Home: 300,70,300/);
        await assert.rejects(tool.execute('id', { action: 'keep_stocked', goal: 'keep 16 bread' }), /player's request/);
        await tool.execute('id', { action: 'keep_stocked', messageId: 7, goal: 'Keep 16 bread' });
        await assert.rejects(
            tool.execute('id', { action: 'keep_stocked', messageId: 7, goal: 'keep 16 BREAD' }),
            /already/,
        );
        assert.match(m.context(), /Standing family stock targets: Keep 16 bread \(AlexCraft\)/);
        const own = await tool.execute('id', { action: 'own', goal: 'Smelt iron for armour' });
        assert.match(own.content[0].text, /goalId 0/);
        assert.equal(m.activeGoal.from, 'PantryBot');
        await tool.execute('id', { action: 'drop_stocked', messageId: 7, goal: 'bread' });
        assert.doesNotMatch(m.context(), /Standing family stock targets/);
        m.pause();
        await assert.rejects(tool.execute('id', { action: 'own', goal: 'Mine' }), /no player pause/);
        assert.equal(resumed, 0, 'own work and stock targets never lift a player stop');
    }));

test('only exact explicitly approved, loaded, visible, age-seven wheat is sampled and cued at a check-in', () =>
    temporary(file => {
        const approved = [{ x: 20, y: 160, z: -28 }];
        const at = { name: 'wheat', position: approved[0], getProperties: () => ({ age: 7 }) };
        const bot = { blockAt: () => at };
        const sample = sampleApprovedWheat(bot, approved, { visible: () => true });
        assert.deepEqual(sample, approved);
        assert.deepEqual(
            sampleApprovedWheat({ blockAt: () => ({ ...at, getProperties: () => ({ age: '7' }) }) }, approved, {
                visible: () => true,
            }),
            approved,
        );
        for (const age of [0, 6, undefined, '6', 8]) {
            const crop = { ...at, getProperties: () => ({ age }) };
            assert.deepEqual(sampleApprovedWheat({ blockAt: () => crop }, approved, { visible: () => true }), []);
        }
        assert.deepEqual(sampleApprovedWheat(bot, approved, { visible: () => false }), []);
        assert.deepEqual(sampleApprovedWheat(bot, [{ x: 21, y: 160, z: -28 }], { visible: () => true }), []);
        assert.deepEqual(sampleApprovedWheat(bot, [{ x: 20.5, y: 160, z: -28 }], { visible: () => true }), []);
        const m = createWorkMemory(file);
        assert.match(helperCheckIn(m, { now: 1, dailyCap: 9, matureWheat: sample.length }).text, /harvest_wheat/);
        assert.doesNotMatch(helperCheckIn(m, { now: 2, dailyCap: 9 }).text, /harvest_wheat/);
        assert.ok(helperCheckIn(m, { now: 3, dailyCap: 9, matureWheat: 1 }).text.length <= 500);
    }));

test('a player stop can only be lifted by a message sent after it, and finishing work never lifts it', async () =>
    temporary(async file => {
        const m = createWorkMemory(file);
        const requests = new Map([
            [5, { sender: 'Alex' }],
            [8, { sender: 'Alex' }],
        ]);
        let lifted = 0;
        const tool = createWorkAssignmentTool(m, { request: id => requests.get(id), onAccepted: () => lifted++ });
        await tool.execute('id', { action: 'assign', messageId: 5, goal: 'Build a barn' });
        lifted = 0;
        m.pause(6);
        assert.equal(createWorkMemory(file).pausedThrough, 6, 'the stop boundary survives restart');
        await assert.rejects(tool.execute('id', { action: 'resume', messageId: 5 }), /after the stop/);
        await assert.rejects(tool.execute('id', { action: 'assign', messageId: 5, goal: 'Old job' }), /after the stop/);
        assert.equal(m.isPaused, true);
        assert.equal(lifted, 0);
        m.finish({ goalId: 5, goal: 'Build a barn' });
        assert.equal(m.isPaused, true, 'reporting a job done does not lift the stop');
        await tool.execute('id', { action: 'resume', messageId: 8 });
        assert.equal(m.isPaused, false);
        assert.equal(lifted, 1);
        assert.equal(m.pausedThrough, 0);
    }));

test('the model defers blocked work, selects queued work and preserves progress across restart', () =>
    temporary(file => {
        const m = createWorkMemory(file);
        m.assign({ id: 1, from: 'Alex', text: 'Stock eight bread' });
        m.update({ progress: 'Two bread stored; crops are growing', verified: false });
        m.assign({ id: 2, from: 'Alex', text: 'Use the family bed', queue: true });
        m.assign({ id: 3, from: 'Alex', text: 'Collect stone', queue: true });
        m.defer({ goalId: 1, goal: 'Stock eight bread', reason: 'Waiting for crop growth' });
        const restored = createWorkMemory(file);
        assert.equal(restored.activeGoal, null);
        assert.match(restored.context(), /Deferred work: Stock eight bread \(goalId 1\).*Waiting for crop growth/);
        restored.activate({ goalId: 3 });
        assert.equal(restored.activeGoal.text, 'Collect stone', 'the model can choose out of queue order');
        restored.finish({ goalId: 3, goal: 'Collect stone' });
        assert.equal(restored.activeGoal, null, 'completion never chooses the next job');
        restored.activate({ goalId: 1 });
        assert.match(restored.context(), /Two bread stored; crops are growing/);
        assert.equal(
            JSON.parse(readFileSync(file)).history.some(g => g.id === 1),
            false,
            'deferral is not completion',
        );
        assert.equal(restored.assign({ id: 1, from: 'Alex', text: 'replay' }), false);
    }));

test('deferred family needs do not prevent model-chosen preparation and cannot bypass STOP', () =>
    temporary(file => {
        const m = createWorkMemory(file);
        m.assign({ id: 10, from: 'Alex', text: 'Wait for crops' });
        m.defer({ goalId: 10, goal: 'Wait for crops', reason: 'Still growing' });
        assert.ok(helperCheckIn(m, { now: 100000, dailyCap: 96 }));
        assert.equal(m.assign({ id: 0, from: 'PantryBot', text: 'Prepare spare tools', own: true }), true);
        m.pause(11);
        assert.throws(() => m.defer({ goalId: 0, goal: 'Prepare spare tools', reason: 'Other work' }), /paused/);
        assert.throws(() => m.activate({ goalId: 10 }), /paused/);
        assert.equal(m.isPaused, true);
    }));

test('available own jobs sharing id zero require unambiguous selection', () =>
    temporary(file => {
        const m = createWorkMemory(file);
        for (const text of ['Prepare tools', 'Prepare armour']) {
            m.assign({ id: 0, from: 'PantryBot', text, own: true });
            m.defer({ goalId: 0, goal: text, reason: 'Missing supplies' });
        }
        assert.throws(() => m.activate({ goalId: 0 }), /ambiguous/);
        m.activate({ goalId: 0, goal: 'Prepare armour' });
        assert.equal(m.activeGoal.text, 'Prepare armour');
        assert.match(m.context(), /Prepare tools/);
        assert.throws(() => m.activate({ goalId: 0, goal: 'Prepare tools' }), /Defer or finish/);
    }));

test('manage_work pause cites the model-interpreted player message and halts before persisting', async () =>
    temporary(async file => {
        const m = createWorkMemory(file);
        m.assign({ id: 1, from: 'Alex', text: 'Build a barn' });
        let halted = 0,
            resumed = 0;
        const tool = createWorkAssignmentTool(m, {
            request: id => ([4, 5].includes(id) ? { sender: 'Alex' } : null),
            onPausing: id => {
                assert.equal(id, 4);
                assert.equal(m.isPaused, false);
                halted++;
            },
            onAccepted: () => resumed++,
        });
        await assert.rejects(tool.execute('x', { action: 'pause', messageId: 99 }), /messageId/);
        await tool.execute('x', { action: 'pause', messageId: 4 });
        assert.equal(halted, 1);
        assert.equal(resumed, 0);
        assert.equal(createWorkMemory(file).isPaused, true);
        await assert.rejects(tool.execute('x', { action: 'resume', messageId: 4 }), /after the stop/);
        await assert.rejects(
            tool.execute('x', { action: 'defer', goalId: 1, goal: 'Build a barn', reason: 'blocked' }),
            /paused/,
        );
        await tool.execute('x', { action: 'resume', messageId: 5 });
        assert.equal(m.isPaused, false);
        assert.equal(resumed, 1);
    }));

test('a failed pause write cannot prevent the halt callback', async () =>
    temporary(async file => {
        const m = createWorkMemory(file);
        let halted = false;
        const tool = createWorkAssignmentTool(m, {
            request: () => ({ sender: 'Alex' }),
            onPausing: () => {
                halted = true;
            },
        });
        rmSync(file.substring(0, file.lastIndexOf('/')), { recursive: true, force: true });
        await assert.rejects(tool.execute('x', { action: 'pause', messageId: 4 }));
        assert.equal(halted, true);
        assert.equal(m.isPaused, true);
    }));

test('duplicate own identities cannot become impossible-to-select deferred jobs', () =>
    temporary(file => {
        const m = createWorkMemory(file);
        m.assign({ id: 0, from: 'PantryBot', text: 'Prepare tools', own: true });
        m.defer({ goalId: 0, goal: 'Prepare tools', reason: 'Missing supplies' });
        assert.equal(m.assign({ id: 0, from: 'PantryBot', text: 'Prepare tools', own: true }), false);
        assert.equal(m.activate({ goalId: 0, goal: 'Prepare tools' }).text, 'Prepare tools');
    }));

test('an explicitly queued family request does not override the model-selected active own job', () =>
    temporary(file => {
        const m = createWorkMemory(file);
        m.assign({ id: 0, from: 'PantryBot', text: 'Prepare armour', own: true });
        m.assign({ id: 12, from: 'Alex', text: 'Build a pen', queue: true });
        assert.equal(m.activeGoal.text, 'Prepare armour');
        assert.match(m.context(), /Queued work: Build a pen \(goalId 12\)/);
        m.defer({ goalId: 0, goal: 'Prepare armour', reason: 'Choosing the family job first' });
        m.activate({ goalId: 12 });
        assert.equal(m.activeGoal.text, 'Build a pen');
    }));

test('a cited player correction revises the existing goal without queuing obsolete instructions', async () =>
    temporary(async file => {
        const m = createWorkMemory(file);
        m.assign({ id: 93, from: 'Alex', text: 'Stock eight bread' });
        m.update({ progress: 'Logs and tools stocked', verified: true });
        m.assign({ id: 104, from: 'Alex', text: 'Use the bed', queue: true });
        let resumes = 0;
        const tool = createWorkAssignmentTool(m, {
            request: id => (id === 120 ? { sender: 'Alex' } : null),
            onAccepted: () => resumes++,
        });
        await assert.rejects(
            tool.execute('x', { action: 'revise', goalId: 93, goal: 'Stock useful food' }),
            /messageId/,
        );
        await tool.execute('x', {
            action: 'revise',
            messageId: 120,
            goalId: 93,
            goal: 'Stock useful food; choose farming or hunting',
        });
        const saved = JSON.parse(readFileSync(file));
        assert.equal(saved.goal.id, 93);
        assert.equal(saved.goal.text, 'Stock useful food; choose farming or hunting');
        assert.deepEqual(saved.journal, ['Logs and tools stocked']);
        assert.deepEqual(
            saved.pending.map(g => g.id),
            [104],
        );
        assert.equal(resumes, 0);
        assert.doesNotMatch(createWorkMemory(file).context(), /Stock eight bread/);
        await assert.rejects(
            tool.execute('x', { action: 'revise', messageId: 120, goalId: 93, goal: 'Replay' }),
            /stale/,
        );
        assert.throws(() => m.finish({ goalId: 93, goal: 'Stock eight bread' }), /exactly/);
    }));

test('revision preserves deferred progress and a player STOP', async () =>
    temporary(async file => {
        const m = createWorkMemory(file);
        m.assign({ id: 1, from: 'Alex', text: 'Stock bread' });
        m.update({ progress: 'One loaf stored', verified: false });
        m.defer({ goalId: 1, goal: 'Stock bread', reason: 'Crops growing' });
        m.pause(4);
        let resumes = 0;
        const tool = createWorkAssignmentTool(m, {
            request: id => ([3, 5].includes(id) ? { sender: 'Alex' } : null),
            onAccepted: () => resumes++,
        });
        await assert.rejects(
            tool.execute('x', { action: 'revise', messageId: 3, goalId: 1, goal: 'Food' }),
            /after the stop/,
        );
        await tool.execute('x', { action: 'revise', messageId: 5, goalId: 1, goal: 'Stock edible food' });
        const saved = JSON.parse(readFileSync(file));
        assert.equal(saved.paused, true);
        assert.equal(resumes, 0);
        assert.equal(saved.goal, null);
        assert.equal(saved.deferred[0].text, 'Stock edible food');
        assert.deepEqual(saved.deferred[0].unverified, ['One loaf stored']);
    }));

test('legacy "awaiting human review" history loads as reported complete', () =>
    temporary(file => {
        const m = createWorkMemory(file);
        m.assign({ id: 7, text: 'Build a wall', from: 'Alex' });
        m.finish({ goalId: 7, goal: 'Build a wall' });
        const saved = JSON.parse(readFileSync(file, 'utf8'));
        saved.history[0].status = 'reported complete; awaiting human review';
        writeFileSync(file, JSON.stringify(saved));
        const restored = createWorkMemory(file);
        assert.doesNotMatch(restored.context(), /awaiting human review/);
        assert.match(restored.context(), /Build a wall \[reported complete/);
    }));

test('deaths are remembered with place and cause, survive a restart, and fade after 12 hours', () =>
    temporary(file => {
        const m = createWorkMemory(file);
        m.recordDeath({ position: { x: 109.7, y: 136.2, z: 4.4 }, by: 'Skeleton', at: Date.now() - 5 * 60000 });
        m.recordDeath({ position: { x: 1, y: 64, z: 1 }, by: 'Zombie', at: Date.now() - 13 * 3600000 });
        const restored = createWorkMemory(file);
        const context = restored.context();
        assert.match(context, /Recent deaths \(avoid these areas[^)]*\): near 109,136,4 by Skeleton 5 min ago\./);
        assert.doesNotMatch(context, /Zombie/, 'older than 12 hours is forgotten');
        for (let i = 0; i < 10; i++) restored.recordDeath({ position: { x: i, y: 64, z: 0 }, by: 'Creeper' });
        assert.equal(
            (
                createWorkMemory(file)
                    .context()
                    .match(/by Creeper/g) ?? []
            ).length,
            6,
            'at most six remembered',
        );
        assert.match(
            createWorkMemory(file).context(),
            /You died 0 min ago at 9,64,0; everything you carried is on the ground/,
        );
        assert.doesNotMatch(context, /You died/, 'items are gone 5 minutes after a death');
    }));
