import test from 'node:test';
import assert from 'node:assert/strict';
import { createMinecraftSession } from '../../src/model/session.js';
import { createActionPlanTool } from '../../src/model/action-plan.js';

class Clock {
    time = 100000;
    tasks = new Map();
    seq = 0;
    now = () => this.time;
    setTimeout = (fn, delay) => {
        const id = ++this.seq;
        this.tasks.set(id, { at: this.time + delay, fn });
        return id;
    };
    clearTimeout = id => this.tasks.delete(id);
    async advance(ms = 0) {
        this.time += ms;
        for (let i = 0; i < 30; i++) await Promise.resolve();
        const due = [...this.tasks.entries()]
            .filter(([, task]) => task.at <= this.time)
            .sort((a, b) => a[1].at - b[1].at)[0];
        if (due) {
            this.tasks.delete(due[0]);
            due[1].fn();
        }
        for (let i = 0; i < 30; i++) await Promise.resolve();
    }
}
const store = () => {
    const entries = [];
    return {
        getEntries: () => entries,
        appendCustomEntry: (customType, data) => entries.push({ type: 'custom', customType, data }),
    };
};
async function fixture({
    clock = new Clock(),
    manager = store(),
    resident = true,
    script = async () => {},
    tools = [],
    residentOptions = {},
} = {}) {
    const prompts = [];
    let listener, installed;
    const session = {
        isIdle: true,
        agent: { transformContext: async messages => messages },
        subscribe: fn => {
            listener = fn;
            return () => {
                listener = null;
            };
        },
        prompt: async text => {
            prompts.push(text);
            return script({ call, context: () => session.agent.transformContext([], new AbortController().signal) });
        },
        waitForIdle: async () => {},
        abort: async () => {
            session.aborts++;
        },
        aborts: 0,
        dispose: () => {},
    };
    const call = async (name, args = {}) => {
        const result = await installed.find(t => t.name === name).execute('call', args);
        listener?.({ type: 'tool_execution_end', toolName: name, result });
        return result;
    };
    const runner = await createMinecraftSession(
        {
            agentId: 'resident',
            cwd: '/synthetic',
            sessionDir: '/synthetic/sessions',
            systemPrompt: 'Test resident',
            continuous: true,
            resident,
            tools,
            observe: async () => ({ text: 'world state' }),
            ...residentOptions,
        },
        {
            clock,
            createSession: async opts => {
                installed = opts.tools;
                return { session, sessionManager: manager };
            },
        },
    );
    return { runner, clock, manager, prompts, session };
}

test('pre-resident message history alone does not fabricate an active job', async () => {
    const manager = store();
    manager.getEntries().push({ type: 'message', message: { role: 'user', content: 'old session' } });
    const f = await fixture({ manager });
    assert.equal(f.runner.sessionInfo.resumed, true);
    f.runner.start();
    await f.clock.advance(86400000);
    assert.equal(f.prompts.length, 0);
    await f.runner.close();
});

test('resident starts standby and persists zero-prompt idle over long clocks and restart', async () => {
    const f = await fixture();
    f.runner.start();
    await f.clock.advance(86400000);
    assert.equal(f.prompts.length, 0);
    assert.equal(f.clock.tasks.size, 0);
    assert.equal(f.runner.standby, true);
    await f.runner.close();
    const again = await fixture({ manager: f.manager, clock: f.clock });
    again.runner.start();
    await again.clock.advance(86400000);
    assert.equal(again.prompts.length, 0);
    await again.runner.close();
});

test('direct assignment wakes standby immediately and remains active with no players', async () => {
    const f = await fixture();
    f.runner.start();
    f.runner.enqueue({ source: 'Alex', kind: 'direct', text: 'build a house' }, { key: 'direct:Alex', urgent: true });
    await f.clock.advance();
    assert.match(f.prompts[0], /build a house/);
    await f.clock.advance();
    assert.equal(f.prompts.length, 2);
    await f.runner.close();
});

test('standby tool stops cycle and restart stays idle until assignment', async () => {
    let runner;
    const standby = {
        name: 'standby',
        execute: async () => {
            runner.requestStandby();
            return { content: [{ type: 'text', text: 'Standby' }] };
        },
    };
    const f = await fixture({
        tools: [standby],
        script: async ({ call }) => {
            await call('standby');
        },
    });
    runner = f.runner;
    f.runner.start();
    f.runner.enqueue({ kind: 'direct', text: 'task' }, { urgent: true });
    await f.clock.advance();
    assert.equal(f.prompts.length, 1);
    assert.equal(f.runner.standby, true);
    assert.equal(f.clock.tasks.size, 0);
    assert.equal(f.session.aborts, 1, 'standby must end the SDK tool loop before it requests another completion');
    const again = await fixture({ manager: f.manager, clock: f.clock });
    again.runner.start();
    await again.clock.advance(86400000);
    assert.equal(again.prompts.length, 0);
    await again.runner.close();
    await f.runner.close();
});

test('unfinished human job wakes once when night becomes day, not while conditions stay unchanged', async () => {
    let runner;
    const conditions = { daylight: false, foodAvailable: false };
    const f = await fixture({
        residentOptions: { resumeWork: () => 'Build the house', standbyConditions: () => ({ ...conditions }) },
        script: async () => {
            if (!runner.standby) runner.requestStandby();
        },
    });
    runner = f.runner;
    runner.start();
    await f.clock.advance();
    assert.equal(f.prompts.length, 1);
    assert.equal(runner.nextWakeAt, null);
    await f.clock.advance(60000);
    assert.equal(f.prompts.length, 1);
    conditions.daylight = true;
    await f.clock.advance(60000);
    await f.clock.advance();
    assert.equal(f.prompts.length, 2);
    assert.match(f.prompts[1], /Build the house/);
    await f.clock.advance(60000);
    assert.equal(f.prompts.length, 2);
    await runner.close();
});

test('newly mature approved wheat wakes unfinished food goal once, without waking after STOP', async () => {
    let runner;
    const conditions = { daylight: true, foodAvailable: false, matureHomeWheat: false };
    const f = await fixture({
        residentOptions: {
            resumeWork: () => 'Collect approved wheat for bread',
            standbyConditions: () => ({ ...conditions }),
        },
        script: async () => {
            if (!runner.standby) runner.requestStandby();
        },
    });
    runner = f.runner;
    runner.start();
    await f.clock.advance();
    await f.clock.advance(60000);
    assert.equal(f.prompts.length, 1);
    conditions.matureHomeWheat = true;
    await f.clock.advance(60000);
    await f.clock.advance();
    assert.equal(f.prompts.length, 2);
    assert.match(f.prompts[1], /Collect approved wheat/);
    runner.stopForPlayer();
    await f.clock.advance(60000);
    assert.equal(f.prompts.length, 2);
    await runner.close();
});

test('recovered health and hunger wakes unfinished work once, but worsening and unknown recovery do not', async () => {
    let runner;
    const conditions = { daylight: false, foodAvailable: false, recovered: true };
    const f = await fixture({
        residentOptions: { resumeWork: () => 'Finish the house', standbyConditions: () => ({ ...conditions }) },
        script: async () => {
            if (!runner.standby) runner.requestStandby();
        },
    });
    runner = f.runner;
    runner.start();
    await f.clock.advance();
    conditions.recovered = false;
    await f.clock.advance(60000);
    assert.equal(f.prompts.length, 1, 'worsening health/food must not wake');
    conditions.recovered = undefined;
    await f.clock.advance(60000);
    conditions.recovered = true;
    await f.clock.advance(60000);
    assert.equal(f.prompts.length, 1, 'unknown to true is not a known favourable transition');
    conditions.recovered = false;
    await f.clock.advance(60000);
    conditions.recovered = true;
    await f.clock.advance(60000);
    await f.clock.advance();
    assert.equal(f.prompts.length, 2);
    await f.clock.advance(60000);
    assert.equal(f.prompts.length, 2);
    await runner.close();
});

test('food arriving wakes unfinished work once; worsening and unchanged conditions do not call the model', async () => {
    let runner;
    const conditions = { daylight: true, foodAvailable: false };
    const f = await fixture({
        residentOptions: { resumeWork: () => 'Finish the house', standbyConditions: () => ({ ...conditions }) },
        script: async () => {
            if (!runner.standby) runner.requestStandby();
        },
    });
    runner = f.runner;
    runner.start();
    await f.clock.advance();
    conditions.daylight = false;
    await f.clock.advance(60000);
    assert.equal(f.prompts.length, 1, 'nightfall is not a safe transition');
    await f.clock.advance(60000);
    assert.equal(f.prompts.length, 1);
    conditions.foodAvailable = true;
    await f.clock.advance(60000);
    await f.clock.advance();
    assert.equal(f.prompts.length, 2);
    await f.clock.advance(60000);
    assert.equal(f.prompts.length, 2);
    await runner.close();
});

test('failed initial condition read retries without a model call and establishes a quiet baseline', async () => {
    let runner,
        reads = 0;
    const conditions = { daylight: false, foodAvailable: false };
    const f = await fixture({
        residentOptions: {
            resumeWork: () => 'Find food',
            standbyConditions: () => {
                if (++reads === 1) throw new Error('world unavailable');
                return { ...conditions };
            },
        },
        script: async () => {
            if (!runner.standby) runner.requestStandby();
        },
    });
    runner = f.runner;
    runner.start();
    await f.clock.advance();
    assert.equal(reads, 1);
    assert.equal(f.prompts.length, 1);
    assert.equal(f.clock.tasks.size, 1, 'missing baseline must schedule a bounded retry');
    assert.equal(f.manager.getEntries().at(-1).data.standbyBaseline, null);
    await f.clock.advance(60000);
    assert.equal(reads, 2);
    assert.deepEqual(f.manager.getEntries().at(-1).data.standbyBaseline, {
        ...conditions,
        recovered: null,
        matureHomeWheat: false,
    });
    assert.equal(f.prompts.length, 1, 'first valid read cannot wake the model');
    conditions.foodAvailable = true;
    await f.clock.advance(60000);
    await f.clock.advance();
    assert.equal(f.prompts.length, 2);
    assert.match(f.prompts[1], /Find food/);
    await f.clock.advance(60000);
    assert.equal(f.prompts.length, 2, 'favourable transition wakes once');
    await runner.close();
});

test('malformed initial conditions and repeated callback errors retry at 60 seconds without model spins', async () => {
    let runner,
        reads = 0;
    const conditions = { daylight: false, foodAvailable: false, recovered: false };
    const f = await fixture({
        residentOptions: {
            resumeWork: () => 'Find food',
            standbyConditions: () => {
                reads++;
                if (reads === 1) return { daylight: false, foodAvailable: 'false' };
                if (reads < 4) throw new Error('world unavailable');
                return { ...conditions };
            },
        },
        script: async () => {
            if (!runner.standby) runner.requestStandby();
        },
    });
    runner = f.runner;
    runner.start();
    await f.clock.advance();
    assert.equal(f.manager.getEntries().at(-1).data.standbyBaseline, null);
    for (let count = 2; count <= 3; count++) {
        await f.clock.advance(60000);
        assert.equal(reads, count);
        assert.equal(f.prompts.length, 1);
        assert.equal(f.clock.tasks.size, 1);
        assert.equal(f.manager.getEntries().at(-1).data.standbyBaseline, null);
    }
    conditions.foodAvailable = true;
    await f.clock.advance(60000);
    assert.equal(f.prompts.length, 1, 'first valid read, even if favourable, only establishes the baseline');
    assert.deepEqual(f.manager.getEntries().at(-1).data.standbyBaseline, { ...conditions, matureHomeWheat: false });
    conditions.foodAvailable = false;
    await f.clock.advance(60000);
    assert.equal(f.prompts.length, 1);
    conditions.foodAvailable = true;
    await f.clock.advance(60000);
    await f.clock.advance();
    assert.equal(f.prompts.length, 2);
    await runner.close();
});

test('missing baseline retries across restart; STOP, cancel and close disarm pending probes', async () => {
    const manager = store(),
        clock = new Clock();
    let firstRunner,
        reads = 0;
    const conditions = { daylight: false, foodAvailable: false };
    const options = {
        resumeWork: () => 'Find food',
        standbyConditions: () => {
            reads++;
            if (reads < 4) throw new Error('world unavailable');
            return { ...conditions };
        },
    };
    const first = await fixture({
        manager,
        clock,
        residentOptions: options,
        script: async () => firstRunner.requestStandby(),
    });
    firstRunner = first.runner;
    firstRunner.start();
    await clock.advance();
    assert.equal(manager.getEntries().at(-1).data.standbyBaseline, null);
    await firstRunner.close();
    assert.equal(clock.tasks.size, 0);
    const second = await fixture({ manager, clock, residentOptions: options });
    second.runner.start();
    assert.equal(second.prompts.length, 0, 'saved null baseline with callback must not resume immediately');
    assert.equal(clock.tasks.size, 1);
    await clock.advance(60000);
    assert.equal(reads, 2);
    assert.equal(second.prompts.length, 0);
    await second.runner.cancel();
    assert.equal(clock.tasks.size, 0);
    second.runner.start();
    assert.equal(clock.tasks.size, 1);
    await clock.advance(60000);
    assert.equal(reads, 3);
    assert.equal(second.prompts.length, 0);
    await clock.advance(60000);
    assert.deepEqual(manager.getEntries().at(-1).data.standbyBaseline, {
        ...conditions,
        recovered: null,
        matureHomeWheat: false,
    });
    assert.equal(second.prompts.length, 0);
    second.runner.stopForPlayer();
    assert.equal(clock.tasks.size, 0);
    conditions.foodAvailable = true;
    await clock.advance(60000);
    assert.equal(second.prompts.length, 0);
    await second.runner.close();
    const paused = await fixture({ manager, clock, residentOptions: options });
    paused.runner.start();
    assert.equal(clock.tasks.size, 0);
    await paused.runner.close();
});

test('explicit STOP with a missing baseline clears the retry and remains paused after restart', async () => {
    const manager = store(),
        clock = new Clock();
    let runner,
        reads = 0;
    const options = {
        resumeWork: () => 'Find food',
        standbyConditions: () => {
            reads++;
            throw new Error('world unavailable');
        },
    };
    const f = await fixture({
        manager,
        clock,
        residentOptions: options,
        script: async () => runner.requestStandby(),
    });
    runner = f.runner;
    runner.start();
    await clock.advance();
    assert.equal(reads, 1);
    assert.equal(clock.tasks.size, 1);
    runner.stopForPlayer();
    assert.equal(clock.tasks.size, 0);
    await clock.advance(60000);
    assert.equal(reads, 1);
    await runner.close();
    const again = await fixture({ manager, clock, residentOptions: options });
    again.runner.start();
    assert.equal(clock.tasks.size, 0);
    await clock.advance(60000);
    assert.equal(reads, 1);
    assert.equal(again.prompts.length, 0);
    await again.runner.close();
});

test('legacy standby with a saved null baseline and no callback still resumes immediately', async () => {
    const manager = store();
    manager.appendCustomEntry('minecraft-scheduler-v1', {
        standby: true,
        standbyBaseline: null,
        playerPaused: false,
    });
    const f = await fixture({ manager, residentOptions: { resumeWork: () => 'Find food' } });
    f.runner.start();
    await f.clock.advance();
    assert.equal(f.prompts.length, 1);
    assert.match(f.prompts[0], /Find food/);
    await f.runner.close();
});

test('standby baseline survives restart, while explicit STOP stays paused across restart', async () => {
    const manager = store(),
        clock = new Clock();
    const conditions = { daylight: false, foodAvailable: false, recovered: false };
    const options = { resumeWork: () => 'Build the house', standbyConditions: () => ({ ...conditions }) };
    let firstRunner;
    const first = await fixture({
        manager,
        clock,
        residentOptions: options,
        script: async () => firstRunner.requestStandby(),
    });
    firstRunner = first.runner;
    firstRunner.start();
    await clock.advance();
    assert.deepEqual(manager.getEntries().at(-1).data.standbyBaseline, { ...conditions, matureHomeWheat: false });
    await firstRunner.close();
    const second = await fixture({ manager, clock, residentOptions: options });
    second.runner.start();
    await clock.advance(60000);
    assert.equal(second.prompts.length, 0);
    conditions.recovered = true;
    await clock.advance(60000);
    await clock.advance();
    assert.equal(second.prompts.length, 1);
    second.runner.stopForPlayer();
    assert.equal(clock.tasks.size, 0);
    await second.runner.close();
    const third = await fixture({ manager, clock, residentOptions: options });
    third.runner.start();
    conditions.foodAvailable = true;
    await clock.advance(60000);
    assert.equal(third.prompts.length, 0);
    assert.equal(clock.tasks.size, 0);
    await third.runner.close();
});

test('condition timer is cleaned by cancel and close; model error and failing condition read do not spin', async () => {
    let runner,
        reads = 0,
        attempts = 0;
    const conditions = { daylight: false, foodAvailable: false };
    const f = await fixture({
        residentOptions: {
            resumeWork: () => 'Build the house',
            standbyConditions: () => {
                if (++reads === 2) throw new Error('world unavailable');
                return { ...conditions };
            },
        },
        script: async () => {
            if (attempts++ === 0) throw new Error('model unavailable');
            if (!runner.standby) runner.requestStandby();
        },
    });
    runner = f.runner;
    runner.start();
    await f.clock.advance();
    assert.equal(f.prompts.length, 1);
    await f.clock.advance(10000);
    assert.equal(f.prompts.length, 2);
    await f.clock.advance(60000);
    assert.equal(f.prompts.length, 2);
    conditions.daylight = true;
    await f.clock.advance(60000);
    await f.clock.advance();
    assert.equal(f.prompts.length, 3);
    assert.equal(f.clock.tasks.size, 1, 'only the bounded condition timer remains');
    await runner.cancel();
    assert.equal(f.clock.tasks.size, 0);
    await f.clock.advance(60000);
    assert.equal(f.prompts.length, 3);
    runner.start();
    assert.equal(f.clock.tasks.size, 1);
    await runner.close();
    assert.equal(f.clock.tasks.size, 0);
});

test('direct assignment disarms the condition timer without queueing a stale continuation', async () => {
    let runner;
    const conditions = { daylight: false, foodAvailable: false };
    const f = await fixture({
        residentOptions: { resumeWork: () => 'Old house goal', standbyConditions: () => ({ ...conditions }) },
        script: async () => {
            if (!runner.standby) runner.requestStandby();
        },
    });
    runner = f.runner;
    runner.start();
    await f.clock.advance();
    runner.enqueue({ kind: 'direct', text: 'New assignment' }, { key: 'direct:new', urgent: true });
    conditions.daylight = true;
    await f.clock.advance();
    assert.equal(f.prompts.length, 2);
    assert.match(f.prompts[1], /New assignment/);
    await f.clock.advance(60000);
    assert.equal(f.prompts.length, 2);
    await runner.close();
});

test('resident DM interrupts finite wait but passive chat does not', async () => {
    let runner;
    const f = await fixture({
        script: async () => {
            runner.requestWait(500000);
        },
    });
    runner = f.runner;
    runner.start();
    runner.enqueue({ kind: 'direct', text: 'first' }, { urgent: true });
    await f.clock.advance();
    runner.enqueue({ kind: 'chat', text: 'ambient' });
    await f.clock.advance(1000);
    assert.equal(f.prompts.length, 1);
    runner.enqueue({ kind: 'direct', text: 'second' }, { key: 'direct:Alex', urgent: true, interrupt: false });
    await f.clock.advance();
    assert.equal(f.prompts.length, 2);
    assert.match(f.prompts[1], /second/);
    await f.runner.close();
});

test('stop interrupts work and enters persistent standby without another prompt', async () => {
    let resume;
    const f = await fixture({
        script: async () => {
            await new Promise(resolve => {
                resume = resolve;
            });
        },
    });
    f.runner.start();
    f.runner.enqueue({ kind: 'direct', text: 'mine' }, { urgent: true });
    await f.clock.advance();
    assert.equal(f.prompts.length, 1);
    f.runner.stopForPlayer();
    resume();
    await f.clock.advance(86400000);
    assert.equal(f.session.aborts, 1);
    assert.equal(f.runner.standby, true);
    assert.equal(f.prompts.length, 1);
    await f.runner.close();
});

test('standby records completed DM cursor without consuming later queued jobs', async () => {
    let runner;
    const f = await fixture({
        script: async () => {
            runner.requestStandby();
        },
    });
    runner = f.runner;
    runner.start();
    runner.enqueue({ kind: 'direct', text: 'job 4', id: 4 }, { urgent: true });
    await f.clock.advance();
    assert.equal(runner.handledDmId, 4);
    const restored = await fixture({ manager: f.manager, clock: f.clock });
    assert.equal(restored.runner.handledDmId, 4);
    await restored.runner.close();
    await runner.close();
});

test('completed and explicitly stopped DM IDs persist so startup can exclude stale assignments', async () => {
    const clock = new Clock(),
        manager = store();
    const first = await fixture({ clock, manager });
    first.runner.start();
    first.runner.enqueue({ kind: 'direct', text: 'old work', id: 10 }, { urgent: true });
    await clock.advance();
    first.runner.stopForPlayer(11);
    await first.runner.close();
    const again = await fixture({ clock, manager });
    assert.equal(again.runner.handledDmId, 11);
    again.runner.start();
    await clock.advance(86400000);
    assert.equal(again.prompts.length, 0);
    await again.runner.close();
});

test('standby does not revive cancelled work for damage, hits or respawn', async () => {
    const f = await fixture();
    f.runner.start();
    for (const kind of ['damage', 'hit', 'respawn'])
        assert.equal(f.runner.enqueue({ kind }, { key: kind, urgent: true }), false);
    await f.clock.advance(3600000);
    assert.equal(f.prompts.length, 0);
    assert.equal(f.runner.standby, true);
    await f.runner.close();
});

test('idle check-ins wake the model only when offered, back off when nothing is chosen, and stop for a player pause', async () => {
    let work = null,
        goal = '',
        probes = 0;
    const manager = store(),
        clock = new Clock();
    const options = {
        proactiveWork: () => {
            probes++;
            return work;
        },
        resumeWork: () => goal,
        proactiveProbeMs: 1800000,
    };
    const first = await fixture({ manager, clock, residentOptions: options });
    first.runner.start();
    await clock.advance();
    assert.equal(probes, 0, 'startup defers the first check-in');
    await clock.advance(1800000);
    assert.equal(first.prompts.length, 0, 'no check-in offered: no model call');
    assert.equal(probes, 1);
    work = { key: 'helper', text: 'Idle check-in' };
    await clock.advance(1800000);
    assert.equal(first.prompts.length, 1);
    assert.match(first.prompts[0], /Idle check-in/);
    await clock.advance(1800000);
    assert.equal(first.prompts.length, 1, 'a check-in that chose nothing backs off beyond the base interval');
    await clock.advance(1800000);
    assert.equal(first.prompts.length, 2);
    await first.runner.close();
    const second = await fixture({ manager, clock, residentOptions: options });
    second.runner.start();
    second.runner.stopForPlayer(5);
    await clock.advance(6 * 3600000);
    assert.equal(second.prompts.length, 0, 'no check-ins while paused by a player');
    await second.runner.close();
});

test('interrupted human goal resumes on restart, takes priority over proactive selection', async () => {
    const manager = store(),
        clock = new Clock();
    let goal = 'Build a two-story house',
        proactiveCalls = 0;
    const options = {
        resumeWork: () => goal,
        proactiveWork: () => {
            proactiveCalls++;
            return { key: 'logs', text: 'logs' };
        },
    };
    const first = await fixture({ manager, clock, residentOptions: options });
    first.runner.start();
    await clock.advance();
    assert.match(first.prompts[0], /two-story house/);
    assert.equal(proactiveCalls, 0);
    await first.runner.close();
    const second = await fixture({ manager, clock, residentOptions: options });
    second.runner.start();
    await clock.advance();
    assert.match(second.prompts[0], /two-story house/);
    await second.runner.close();
});

test('player pause persists across restart; messages wake the model but only resumeForPlayer ends the pause', async () => {
    const clock = new Clock(),
        manager = store();
    const first = await fixture({ clock, manager, residentOptions: { resumeWork: () => 'Build the house' } });
    first.runner.start();
    await clock.advance();
    first.runner.stopForPlayer(3);
    await first.runner.close();
    const second = await fixture({ clock, manager, residentOptions: { resumeWork: () => 'Build the house' } });
    second.runner.start();
    await clock.advance(3600000);
    assert.equal(second.prompts.length, 0, 'no autonomous wake while paused');
    assert.equal(second.runner.enqueue({ kind: 'direct', id: 5, text: 'hello' }, { urgent: true }), true);
    await clock.advance();
    assert.equal(second.prompts.length, 1);
    assert.match(second.prompts[0], /hello/);
    assert.equal(second.runner.playerPaused, true, 'a reply does not undo the stop');
    await clock.advance(3600000);
    assert.equal(second.prompts.length, 1, 'back to zero-call standby after replying');
    assert.equal(second.runner.resumeForPlayer(), true);
    assert.equal(second.runner.playerPaused, false);
    await second.runner.close();
});

test('a player message that arrives during a paused reply gets its own turn instead of being dropped', async () => {
    let release;
    const script = async () => {
        if (!release) await new Promise(resolve => (release = resolve));
    };
    const f = await fixture({ script, residentOptions: { resumeWork: () => 'Build the house' } });
    f.runner.start();
    f.runner.stopForPlayer(3);
    f.runner.enqueue({ kind: 'direct', id: 4, text: 'hey' }, { urgent: true });
    await f.clock.advance();
    assert.equal(f.prompts.length, 1);
    f.runner.enqueue({ kind: 'direct', id: 5, text: 'ok go back to building' }, { urgent: true, interrupt: false });
    f.runner.enqueue({ kind: 'proactive', text: 'welcome' }, { key: 'welcome', urgent: true, interrupt: false });
    release();
    await f.clock.advance();
    await f.clock.advance();
    assert.equal(f.prompts.length, 2);
    assert.match(f.prompts[1], /go back to building/);
    assert.doesNotMatch(f.prompts[1], /welcome/, 'autonomous wakes are dropped while paused');
    assert.equal(f.runner.playerPaused, true);
    await f.clock.advance(3600000);
    assert.equal(f.prompts.length, 2, 'then back to zero-call standby');
    await f.runner.close();
});

test('standby with unfinished work is re-examined on a timer, not only on condition changes', async () => {
    let runner;
    const f = await fixture({
        script: async () => runner.requestStandby(),
        residentOptions: {
            resumeWork: () => 'Build the barn',
            standbyConditions: () => ({ daylight: true, foodAvailable: false, recovered: true }),
            standbyRecheckMs: 1200000,
        },
    });
    runner = f.runner;
    f.runner.start();
    await f.clock.advance();
    assert.equal(f.prompts.length, 1);
    // The condition probe re-arms every minute; step through time the way the real clock does.
    for (let minute = 0; minute < 10; minute++) await f.clock.advance(60000);
    assert.equal(f.prompts.length, 1, 'no wake before the recheck interval');
    for (let minute = 0; minute < 12; minute++) await f.clock.advance(60000);
    assert.equal(f.prompts.length, 2, 'blocked work is looked at again without waiting for dawn');
    await f.runner.close();
});

test('the standby recheck interval can depend on state, so a held board job is looked at again sooner', async () => {
    let runner;
    const f = await fixture({
        script: async () => runner.requestStandby(),
        residentOptions: {
            resumeWork: () => 'You hold board job #1 (Iron for armour): work on it now.',
            standbyConditions: () => ({ daylight: true, foodAvailable: false, recovered: true }),
            standbyRecheckMs: () => 150000,
        },
    });
    runner = f.runner;
    f.runner.start();
    await f.clock.advance();
    assert.equal(f.prompts.length, 1);
    for (let minute = 0; minute < 4; minute++) await f.clock.advance(60000);
    assert.equal(f.prompts.length, 2, 'woken within minutes, not after twenty');
    assert.match(f.prompts[1], /board job #1/);
    await f.runner.close();
});

test('wake notes in resumeWork do not count as a goal for idle backoff', async () => {
    const f = await fixture({
        residentOptions: {
            resumeWork: () => 'You hold board job #1 (Iron for armour): work on it now.',
            pendingGoal: () => null,
        },
    });
    assert.equal(f.runner.hasGoal(), false);
    await f.runner.close();
    const g = await fixture({ residentOptions: { resumeWork: () => 'Mine iron' } });
    assert.equal(g.runner.hasGoal(), true, 'without pendingGoal, resumeWork is the goal');
    await g.runner.close();
});

test('standby wakes when the all-clear appears, without waiting for the long recheck', async () => {
    let runner,
        clear = false;
    const f = await fixture({
        script: async () => runner.requestStandby(),
        residentOptions: {
            resumeWork: () => (clear ? 'All clear: head home. Mine iron' : 'Mine iron'),
            standbyConditions: () => ({ daylight: true, foodAvailable: false, recovered: false, allClear: clear }),
            standbyRecheckMs: 1200000,
        },
    });
    runner = f.runner;
    f.runner.start();
    await f.clock.advance();
    assert.equal(f.prompts.length, 1);
    for (let minute = 0; minute < 3; minute++) await f.clock.advance(60000);
    assert.equal(f.prompts.length, 1);
    clear = true;
    for (let minute = 0; minute < 2; minute++) await f.clock.advance(60000);
    assert.equal(f.prompts.length, 2);
    assert.match(f.prompts[1], /All clear: head home/);
    await f.runner.close();
});

test('every fresh decision includes bounded private goal context, including after restart', async () => {
    const manager = store(),
        clock = new Clock();
    const options = {
        resumeWork: () => 'Build a two-story house',
        workMemory: () => 'Private work memory: two-story house',
    };
    let observed = '';
    const script = async ({ context }) => {
        observed = JSON.stringify(await context());
    };
    const first = await fixture({ manager, clock, script, residentOptions: options });
    first.runner.start();
    await clock.advance();
    assert.match(observed, /Private work memory: two-story house/);
    await first.runner.close();
    const second = await fixture({ manager, clock, script, residentOptions: options });
    second.runner.start();
    await clock.advance();
    assert.match(second.prompts[0], /two-story house/);
    assert.match(observed, /Private work memory: two-story house/);
    await second.runner.close();
});

test('proactive blocked work backs off and never creates mailbox polling or repeated model calls', async () => {
    const clock = new Clock();
    const f = await fixture({ clock, residentOptions: { proactiveWork: () => ({ key: 'logs', text: 'logs' }) } });
    f.runner.start();
    await clock.advance();
    assert.equal(f.prompts.length, 0, 'startup waits out the check-in interval');
    await clock.advance(1800000);
    assert.equal(f.prompts.length, 1);
    await clock.advance(10000);
    assert.equal(f.prompts.length, 1);
    assert.ok(clock.tasks.size <= 1);
    await clock.advance(3600000);
    assert.equal(f.prompts.length, 2);
    await f.runner.close();
});

test('legacy continuous mode still prompts immediately and schedules next turn', async () => {
    const f = await fixture({ resident: false });
    f.runner.start();
    await f.clock.advance();
    assert.ok(f.prompts.length >= 1);
    await f.runner.close();
});

test('resident wall budget lets the current action finish before ending the cycle', async () => {
    let finish, actionSignal;
    const f = await fixture({
        tools: [
            {
                name: 'gather',
                execute: async (_id, _args, signal) => {
                    actionSignal = signal;
                    await new Promise(resolve => {
                        finish = resolve;
                    });
                    return { content: [{ type: 'text', text: 'gathered' }] };
                },
            },
        ],
        script: async ({ call }) => {
            await call('gather');
        },
        residentOptions: { maxWallMs: 1000 },
    });
    f.runner.start();
    f.runner.enqueue({ kind: 'direct', text: 'gather wood' }, { urgent: true });
    await f.clock.advance();
    assert.ok(finish);
    await f.clock.advance(1000);
    assert.equal(actionSignal.aborted, false, 'the action keeps its own timeout and STOP signal');
    finish();
    await f.clock.advance();
    assert.equal(actionSignal.aborted, true, 'cycle ends as soon as the action finishes');
    assert.ok(f.session.aborts > 0);
    await f.runner.close();
});

test('a batched plan finishes the active child at the cycle budget but never starts its next step', async () => {
    let finish,
        laterCalls = 0,
        f;
    const parameters = { type: 'object', properties: {}, required: [], additionalProperties: false };
    const gather = {
        name: 'gather',
        parameters,
        execute: async () => {
            await new Promise(resolve => {
                finish = resolve;
            });
            return { content: [{ type: 'text', text: '{"gathered":true}' }] };
        },
    };
    const deposit = {
        name: 'deposit',
        parameters,
        execute: async () => {
            laterCalls++;
        },
    };
    const plan = createActionPlanTool({
        tools: [gather, deposit],
        invokeTool: (...args) => f.runner.invokeTool(...args),
    });
    f = await fixture({
        tools: [gather, deposit, plan],
        script: async ({ call }) => {
            await call('execute_plan', {
                steps: [
                    { tool: 'gather', args: {} },
                    { tool: 'deposit', args: {} },
                ],
            });
        },
        residentOptions: { maxWallMs: 1000 },
    });
    f.runner.start();
    f.runner.enqueue({ kind: 'direct', text: 'get supplies' }, { urgent: true });
    await f.clock.advance();
    assert.ok(finish);
    await f.clock.advance(1000);
    finish();
    await f.clock.advance();
    assert.equal(laterCalls, 0);
    assert.ok(f.session.aborts > 0);
    await f.runner.close();
});

test('nested plan actions leave private-message alerts for the outer visible result', async () => {
    let f,
        pending = '',
        drains = 0,
        outer;
    const gather = {
        name: 'gather',
        parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
        execute: async () => {
            pending = 'NEW PRIVATE MESSAGE: please get bread';
            return { content: [{ type: 'text', text: '{"gathered":true}' }], details: { result: { gathered: true } } };
        },
    };
    const plan = createActionPlanTool({ tools: [gather], invokeTool: (...args) => f.runner.invokeTool(...args) });
    f = await fixture({
        tools: [gather, plan],
        script: async ({ call }) => {
            outer = await call('execute_plan', { steps: [{ tool: 'gather', args: {} }] });
        },
        residentOptions: {
            toolResultNote: () => {
                if (!pending) return null;
                drains++;
                const note = pending;
                pending = '';
                return note;
            },
        },
    });
    f.runner.start();
    f.runner.enqueue({ kind: 'direct', text: 'get supplies' }, { urgent: true });
    await f.clock.advance();
    assert.equal(drains, 1);
    assert.match(outer.content.map(c => c.text).join('\n'), /NEW PRIVATE MESSAGE: please get bread/);
    await f.runner.close();
});

test('a model-interpreted stop retains newer messages queued during interpretation', async () => {
    let f;
    f = await fixture({
        script: async () => {
            if (f.prompts.length === 1) {
                f.runner.enqueue({ kind: 'direct', id: 5, text: 'please resume' }, { key: 'direct:5', urgent: true });
                f.runner.stopForPlayer(4);
            }
        },
    });
    f.runner.start();
    f.runner.enqueue({ kind: 'direct', id: 4, text: 'please hold off' }, { key: 'direct:4', urgent: true });
    await f.clock.advance();
    await f.clock.advance();
    assert.equal(f.prompts.length, 2);
    assert.match(f.prompts[1], /please resume/);
    assert.equal(f.runner.playerPaused, true);
    await f.runner.close();
});

test('a conversational stop requeues newer messages already included in its active turn', async () => {
    let f;
    f = await fixture({
        script: async () => {
            if (f.prompts.length === 1) f.runner.stopForPlayer(4);
        },
    });
    f.runner.start();
    f.runner.enqueue({ kind: 'direct', id: 4, text: 'please hold off' }, { key: 'direct:4', urgent: true });
    f.runner.enqueue({ kind: 'direct', id: 5, text: 'please resume' }, { key: 'direct:5', urgent: true });
    await f.clock.advance();
    await f.clock.advance();
    assert.equal(f.prompts.length, 2);
    assert.match(f.prompts[1], /please resume/);
    await f.runner.close();
});

test('player stop aborts its cycle even if saving session state throws', async () => {
    let finish;
    const f = await fixture({
        script: async () =>
            new Promise(resolve => {
                finish = resolve;
            }),
    });
    f.runner.start();
    f.runner.enqueue({ kind: 'direct', id: 4, text: 'work' }, { key: 'direct:4', urgent: true });
    await f.clock.advance();
    const cycle = f.runner.active;
    const original = f.manager.appendCustomEntry;
    f.manager.appendCustomEntry = () => {
        throw new Error('disk unavailable');
    };
    assert.doesNotThrow(() => f.runner.stopForPlayer(4));
    assert.equal(cycle.controller.signal.aborted, true);
    assert.equal(f.runner.playerPaused, true);
    f.manager.appendCustomEntry = original;
    finish();
    await f.clock.advance();
    await f.runner.close();
});
