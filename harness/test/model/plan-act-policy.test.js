import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlanActPolicy, applyLane } from '../../src/model/plan-act-policy.js';
import { createPiSession } from '../../src/model/session.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const lanes = {
    plan: { provider: 'openai', model: 'gpt-6.1-sol', reasoning: 'medium', maxOutputTokens: 4096 },
    act: { provider: 'openai', model: 'gpt-6.1-sol', reasoning: 'low', maxOutputTokens: 2048 },
};
const plan = {
    goalId: 'dm-42',
    goal: 'Collect stone for a shelter',
    steps: [{ id: 'stone', instruction: 'Gather 12 cobblestone', tools: ['inventory', 'gather'] }],
};

test('strict configured OpenAI lanes and SDK switch verification; no fallback', async () => {
    const policy = createPlanActPolicy({ lanes });
    policy.handoff(plan, 'dm-42');
    const calls = [];
    const session = {
        model: { provider: 'openai', id: 'gpt-6.1-sol' },
        isIdle: true,
        isStreaming: false,
        setThinkingLevel(level) {
            calls.push(level);
            this.thinkingLevel = level;
        },
        getAvailableThinkingLevels() {
            return ['low', 'medium'];
        },
    };
    await applyLane(session, policy.lane('act'), { resolveModel: () => session.model });
    assert.deepEqual(calls, ['low']);
    assert.throws(
        () => createPlanActPolicy({ lanes: { ...lanes, act: { ...lanes.act, provider: 'local' } } }),
        /OpenAI/,
    );
    assert.throws(() => createPlanActPolicy({ lanes: { ...lanes, act: { ...lanes.act, model: 'unknown' } } }), /model/);
    await assert.rejects(
        applyLane({ ...session, getAvailableThinkingLevels: () => ['medium'] }, policy.lane('act'), {
            resolveModel: () => session.model,
        }),
        /reasoning/,
    );
    await assert.rejects(applyLane(session, policy.lane('act'), { resolveModel: () => null }), /configured model/);
});

test('handoff requires goal match, bounded single step/tool list, explicit acknowledgement', () => {
    const policy = createPlanActPolicy({ lanes });
    assert.equal(policy.phase, 'plan');
    assert.throws(() => policy.handoff({ ...plan, goalId: 'other' }, 'dm-42'), /goal/);
    assert.throws(
        () => policy.handoff({ ...plan, steps: [{ ...plan.steps[0], tools: ['read_dms'] }] }, 'dm-42'),
        /tool/,
    );
    policy.handoff(plan, 'dm-42');
    assert.equal(policy.phase, 'act');
    assert.deepEqual(policy.actorTask(), {
        goalId: 'dm-42',
        stepId: 'stone',
        instruction: 'Gather 12 cobblestone',
        tools: ['inventory', 'gather'],
        maxToolCalls: 4,
    });
    assert.throws(() => policy.actorTask(), /acknowledge/);
    policy.result({ goalId: 'dm-42', stepId: 'stone', status: 'complete' });
    assert.equal(policy.phase, 'plan');
});

test('failure escalation is bounded and changed human goal invalidates actor handoff', () => {
    const policy = createPlanActPolicy({ lanes, maxReplans: 2 });
    for (let i = 0; i < 2; i++) {
        policy.handoff(plan, 'dm-42');
        policy.actorTask();
        assert.equal(
            policy.result({ goalId: 'dm-42', stepId: 'stone', status: 'failed', failureCode: 'blocked' }),
            'replan',
        );
    }
    policy.handoff(plan, 'dm-42');
    policy.actorTask();
    assert.equal(
        policy.result({ goalId: 'dm-42', stepId: 'stone', status: 'failed', failureCode: 'blocked' }),
        'paused',
    );
    assert.equal(policy.phase, 'paused');
    policy.changedGoal('dm-43');
    assert.equal(policy.phase, 'plan');
    assert.throws(() => policy.handoff(plan, 'dm-43'), /goal/);
});

test('malformed and stale results fail closed, actor cannot poll mailbox', () => {
    const policy = createPlanActPolicy({ lanes });
    assert.throws(() => policy.handoff({ ...plan, steps: [] }, 'dm-42'), /step/);
    policy.handoff(plan, 'dm-42');
    assert.throws(() => policy.result({ goalId: 'dm-42', stepId: 'stone', status: 'complete' }), /acknowledge/);
    policy.actorTask();
    assert.throws(() => policy.result({ goalId: 'dm-41', stepId: 'stone', status: 'complete' }), /Stale/);
    policy.changedGoal('dm-43');
    assert.throws(() => policy.actorTask(), /phase/);
});

test('idle boundary is mandatory and asynchronous model changes cannot race a prompt', async () => {
    const policy = createPlanActPolicy({ lanes });
    let switched = 0;
    const session = {
        isIdle: false,
        isStreaming: true,
        model: { provider: 'openai', id: 'gpt-6-luna' },
        async setModel(model) {
            switched++;
            this.model = model;
        },
        getAvailableThinkingLevels: () => ['low', 'medium'],
        setThinkingLevel(level) {
            this.thinkingLevel = level;
        },
    };
    await assert.rejects(applyLane(session, policy.lane('plan'), { resolveModel: () => lanes.plan }), /idle/);
    assert.equal(switched, 0);
    session.isIdle = true;
    session.isStreaming = false;
    await assert.rejects(
        applyLane(session, policy.lane('plan'), {
            resolveModel: async () => {
                session.isIdle = false;
                return { provider: 'openai', id: lanes.plan.model };
            },
        }),
        /idle boundary/,
    );
    assert.equal(switched, 0);
    session.isIdle = true;
    await applyLane(session, policy.lane('plan'), {
        resolveModel: () => ({ provider: 'openai', id: lanes.plan.model }),
    });
    assert.equal(switched, 1);
    assert.equal(session.thinkingLevel, 'medium');
});

test('real installed SDK session switches reasoning only at idle; persisted state does not resume actor handoff', async () => {
    const root = await mkdtemp(join(tmpdir(), 'plan-act-sdk-'));
    let session;
    try {
        const created = await createPiSession({
            agentId: 'probe',
            sessionDir: root,
            cwd: root,
            systemPrompt: 'Synthetic SDK boundary check.',
            model: {
                provider: 'openai',
                id: 'gpt-6.1-sol',
                baseUrl: 'http://127.0.0.1:1/v1',
                maxTokens: 4096,
                headers: { 'X-Model-Lane': 'plan' },
            },
            apiKey: 'synthetic-not-a-provider-secret',
            tools: [],
        });
        session = created.session;
        const resolveModel = (provider, id) => session.modelRuntime.getModel(provider, id);
        assert.equal(session.isIdle, true);
        assert.equal(session.isStreaming, false);
        await applyLane(session, lanes.plan, { resolveModel });
        assert.equal(session.thinkingLevel, 'medium');
        const policy = createPlanActPolicy({ lanes });
        policy.handoff(plan, 'dm-42');
        await applyLane(session, policy.lane('act'), { resolveModel });
        assert.equal(session.thinkingLevel, 'low');
        assert.equal(session.isIdle, true);
        const entries = created.sessionManager.getEntries();
        assert.ok(entries.some(e => e.type === 'thinking_level_change'));
        const restartedPolicy = createPlanActPolicy({ lanes });
        assert.equal(restartedPolicy.phase, 'plan');
        assert.throws(() => restartedPolicy.actorTask(), /phase/);
        assert.equal(
            entries.some(e => e.customType === 'plan-act-handoff'),
            false,
        );
    } finally {
        session?.dispose();
        await rm(root, { recursive: true, force: true });
    }
});

test('a fresh goal requires explicit invalidation, not only a new plan identifier', () => {
    const policy = createPlanActPolicy({ lanes });
    policy.handoff(plan, 'dm-42');
    policy.actorTask();
    policy.result({ goalId: 'dm-42', stepId: 'stone', status: 'complete' });
    assert.throws(() => policy.handoff({ ...plan, goalId: 'dm-43' }, 'dm-43'), /changedGoal/);
    assert.equal(policy.changedGoal('dm-43'), true);
    policy.handoff({ ...plan, goalId: 'dm-43' }, 'dm-43');
});
