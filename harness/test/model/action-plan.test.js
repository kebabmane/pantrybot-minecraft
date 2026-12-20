import test from 'node:test';
import assert from 'node:assert/strict';
import { createActionPlanTool } from '../../src/model/action-plan.js';
import { integer, object } from '../../src/tools/game/schema.js';

const spec = name => ({ name, parameters: object({ count: integer(1, 64) }), execute: async () => {} });
const step = (tool = 'gather', count = 2) => ({ tool, args: { count } });
const execute = (tool, steps, signal) => tool.execute('plan', { steps }, signal);
const fixture = (invokeTool = async () => ({ gathered: 2 }), options = {}) =>
    createActionPlanTool({ tools: [spec('gather'), spec('deposit')], invokeTool, ...options });

test('a valid plan executes once in order and returns observations without completing a work-memory goal', async () => {
    const calls = [];
    const tool = fixture(async (name, args, signal) => {
        calls.push([name, args.count]);
        assert.equal(signal.aborted, false);
        return { name, observedCount: args.count };
    });
    const response = await execute(tool, [step(), step('deposit', 3)]);
    assert.deepEqual(calls, [
        ['gather', 2],
        ['deposit', 3],
    ]);
    assert.equal(response.isError, undefined);
    assert.equal(response.details.completedSteps, 2);
    assert.equal(response.details.completed, true);
    assert.equal(response.details.results[1].result.observedCount, 3);
    assert.equal(response.details.goalCompleted, undefined);
    assert.deepEqual(JSON.parse(response.content[0].text), response.details);
});

test('invalid late steps are rejected before the first world change', async () => {
    let calls = 0;
    const tool = fixture(async () => calls++);
    for (const invalid of [
        step('deposit', 100),
        { tool: 'deposit', args: {} },
        { tool: 'deposit', args: { count: 1, actor: 'someone' } },
        { tool: 'deposit', args: { count: NaN } },
        { tool: 'deposit', args: { count: Infinity } },
        { tool: 'deposit', args: { count: undefined } },
        { tool: 'deposit', args: { count: 1 }, repeat: 5 },
    ]) {
        const response = await execute(tool, [step(), invalid]);
        assert.equal(response.isError, true);
        assert.equal(response.details.stoppedBecause, 'validation');
        assert.equal(response.details.completedSteps, 0);
    }
    assert.equal(calls, 0);
});

test('only explicitly supported game names enter the schema and unknown or execution tools never run', async () => {
    let calls = 0;
    const forbidden = [
        'execute_plan',
        'run_code',
        'run_tool',
        'shell',
        'manage_work',
        'wait',
        'standby',
        'send_dm',
        'workspace_write',
    ];
    const tool = fixture(async () => calls++, { tools: [spec('gather'), ...forbidden.map(spec)] });
    assert.deepEqual(tool.parameters.properties.steps.items.properties.tool.enum, ['gather']);
    for (const name of [...forbidden, 'remote_exec', 'not_a_tool']) {
        const response = await execute(tool, [step(), step(name)]);
        assert.equal(response.details.stoppedBecause, 'validation', name);
    }
    assert.equal(calls, 0);
});

test('plan length and shape, JSON input limits, and invalid construction options fail closed', async () => {
    let calls = 0;
    const tool = fixture(async () => calls++, { maxSteps: 2 });
    for (const args of [
        {},
        { steps: [] },
        { steps: [step(), step(), step()] },
        { steps: [step()], code: 'foo()' },
        { steps: [step('gather', 2)], note: 'x'.repeat(65537) },
    ]) {
        const response = await tool.execute('plan', args);
        assert.equal(response.details.stoppedBecause, 'validation');
    }
    const cyclic = { steps: [] };
    cyclic.steps.push(cyclic);
    assert.equal((await tool.execute('plan', cyclic)).details.stoppedBecause, 'validation');
    const inherited = Object.create({ count: 2 });
    assert.equal((await execute(tool, [{ tool: 'gather', args: inherited }])).details.stoppedBecause, 'validation');
    for (const options of [
        { maxSteps: 0 },
        { maxSteps: 11 },
        { maxSteps: 1.5 },
        { maxWallMs: 0 },
        { maxWallMs: Infinity },
        { maxWallMs: 600001 },
        { invokeTool: null },
        { tools: [] },
        { tools: [spec('gather'), spec('gather')] },
    ])
        assert.throws(() => fixture(undefined, options), /Invalid|require/);
    assert.equal(calls, 0);
});

test('the plan uses a snapshot, so a later caller mutation cannot change the next action', async () => {
    const steps = [step(), step('deposit', 3)];
    const counts = [];
    const tool = fixture(async (_name, args) => {
        counts.push(args.count);
        steps[1].args.count = 64;
        return { done: true };
    });
    assert.equal((await execute(tool, steps)).details.completedSteps, 2);
    assert.deepEqual(counts, [2, 3]);
});

test('a failed action preserves prior observations and prevents every later action', async () => {
    let calls = 0;
    const tool = fixture(async () => {
        if (++calls === 2) throw new Error('Chest was removed');
        return { actual: 7 };
    });
    const response = await execute(tool, [step(), step('deposit'), step()]);
    assert.equal(calls, 2);
    assert.equal(response.isError, true);
    assert.equal(response.details.completedSteps, 1);
    assert.equal(response.details.failedStep, 1);
    assert.equal(response.details.results[0].result.actual, 7);
    assert.match(response.details.error, /Chest was removed/);
});

test('an explicit failure result is bounded and never treated as successful execution', async () => {
    let calls = 0;
    const tool = fixture(async () => {
        calls++;
        return { completed: false, reason: 'Not enough food' };
    });
    const response = await execute(tool, [step(), step('deposit')]);
    assert.equal(calls, 1);
    assert.equal(response.details.stoppedBecause, 'action_failed');
    assert.equal(response.details.failedResult.reason, 'Not enough food');
    assert.equal(response.details.completedSteps, 0);
});

test('STOP aborts the active child and no later step starts', async () => {
    const stop = new AbortController();
    let calls = 0,
        childSignal;
    const tool = fixture(async (_name, _args, signal) => {
        calls++;
        childSignal = signal;
        stop.abort(new Error('Player STOP'));
        await Promise.resolve();
        if (signal.aborted) throw signal.reason;
        return {};
    });
    const response = await execute(tool, [step(), step('deposit')], stop.signal);
    assert.equal(childSignal.aborted, true);
    assert.equal(response.details.stoppedBecause, 'cancelled');
    assert.equal(calls, 1);
    assert.equal(response.details.completedSteps, 0);
    const alreadyStopped = await execute(tool, [step()], stop.signal);
    assert.equal(alreadyStopped.details.stoppedBecause, 'cancelled');
    assert.equal(calls, 1);
});

test('the finite plan deadline aborts a cooperative child and stops the remainder', async () => {
    let calls = 0,
        childSignal;
    const tool = fixture(
        (_name, _args, signal) => {
            calls++;
            childSignal = signal;
            return new Promise((_, reject) =>
                signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
            );
        },
        { maxWallMs: 10 },
    );
    const response = await execute(tool, [step(), step('deposit')]);
    assert.equal(response.details.stoppedBecause, 'timeout');
    assert.equal(childSignal.aborted, true);
    assert.equal(calls, 1);
});

test('STOP waits for native action cleanup before returning and blocks overlapping plans', async () => {
    const stop = new AbortController();
    let settle,
        started,
        childSignal,
        returned = false,
        calls = 0;
    const began = new Promise(resolve => {
        started = resolve;
    });
    const tool = fixture((_name, _args, signal) => {
        calls++;
        childSignal = signal;
        started();
        return new Promise(resolve => {
            settle = resolve;
        });
    });
    const pending = execute(tool, [step(), step('deposit')], stop.signal).then(response => {
        returned = true;
        return response;
    });
    await began;
    stop.abort(new Error('Player STOP'));
    await Promise.resolve();
    assert.equal(childSignal.aborted, true);
    assert.equal(returned, false, 'native action still owns cleanup');
    assert.equal((await execute(tool, [step()])).details.stoppedBecause, 'busy');
    settle({ observed: 2 });
    const response = await pending;
    assert.equal(response.details.stoppedBecause, 'cancelled');
    assert.equal(calls, 1, 'remaining steps never start');
});

test('large observations and errors remain bounded and truncation is explicit', async () => {
    const tool = fixture(async () => ({ observed: 'x'.repeat(100000) }));
    const response = await execute(tool, [step()]);
    assert.equal(response.details.results[0].result.truncated, true);
    assert.ok(response.content[0].text.length < 5000);
    const fail = fixture(async () => {
        throw new Error('x'.repeat(100000));
    });
    assert.ok((await execute(fail, [step()])).content[0].text.length < 1000);
});

test('partial game summaries stop before dependent steps and preserve the observation', async () => {
    const examples = [
        ['place_line', { placedCount: 2, failedCount: 1 }],
        ['place_line', { notAttempted: 3, stoppedEarly: 'ten_failures_in_a_row' }],
        ['break_area', { broke: 2, unfinished: 5 }],
        ['break_area', { broke: 2, skipped: [{ reason: 'protected build' }] }],
        ['flee', { safe: false }],
        ['gather', { mined: 1, requested: 2 }],
        ['gather', { mined: 2, dropsMissed: 'no pickup' }],
        ['attack', { stoppedBecause: 'lost_sight' }],
        ['craft', { crafted: 1, requested: 2 }],
    ];
    for (const [name, value] of examples) {
        let calls = 0;
        const tool = createActionPlanTool({
            tools: [spec(name), spec('deposit')],
            invokeTool: async () => {
                calls++;
                return value;
            },
        });
        const response = await execute(tool, [step(name), step('deposit')]);
        assert.equal(calls, 1, name);
        assert.equal(response.isError, true, name);
        assert.deepEqual(response.details.failedResult, value);
    }
    const tool = fixture(async () => ({
        placedCount: 2,
        failedCount: 0,
        notAttempted: 0,
        skipped: [{ alreadyPresent: true }],
    }));
    assert.equal((await execute(tool, [step(), step('deposit')])).details.completed, true);
});

test('the dashboard status note may ride along in a plan; chat and memory tools stay separate', () => {
    const tool = createActionPlanTool({
        tools: [spec('gather'), spec('publish_status'), spec('send_dm'), spec('record_work')],
        invokeTool: async () => null,
    });
    assert.deepEqual(tool.parameters.properties.steps.items.properties.tool.enum, ['gather', 'publish_status']);
});
