// Opt-in, fail-closed plan/act policy. No model selection by the model itself.
const MODELS = new Set(['gpt-6.1-sol', 'gpt-6-luna']);
const EFFORTS = new Set(['minimal', 'low', 'medium']);
const ACT_TOOLS = new Set([
    'observe_world',
    'inventory',
    'look',
    'inspect_block',
    'gather',
    'break_block',
    'craft',
    'equip',
    'go_to',
    'move',
    'stop_action',
    'place',
    'wait',
]);
const MAX_TEXT = 500;
const exactText = (value, name) => {
    if (typeof value !== 'string' || !value.trim() || value.length > MAX_TEXT) throw new Error(`Invalid ${name}`);
    return value;
};

function validateLane(lane, name) {
    if (
        !lane ||
        lane.provider !== 'openai' ||
        Object.keys(lane).some(k => !['provider', 'model', 'reasoning', 'maxOutputTokens'].includes(k))
    )
        throw new Error(`Lane ${name} must use configured OpenAI provider`);
    if (!MODELS.has(lane.model)) throw new Error(`Unconfigured OpenAI model in ${name}`);
    if (!EFFORTS.has(lane.reasoning) || (lane.model === 'gpt-6-luna' && lane.reasoning !== 'low'))
        throw new Error(`Unsupported reasoning in ${name}`);
    if (
        !Number.isInteger(lane.maxOutputTokens) ||
        lane.maxOutputTokens < 256 ||
        lane.maxOutputTokens > (lane.model === 'gpt-6-luna' ? 1024 : 4096)
    )
        throw new Error(`Unsupported output cap in ${name}`);
    return Object.freeze({ ...lane });
}

export function createPlanActPolicy({ lanes, maxReplans = 2 } = {}) {
    if (!lanes || Object.keys(lanes).sort().join(',') !== 'act,plan')
        throw new Error('Explicit plan and act lanes required');
    if (!Number.isInteger(maxReplans) || maxReplans < 0 || maxReplans > 2) throw new Error('Invalid replan bound');
    const configured = Object.freeze({ plan: validateLane(lanes.plan, 'plan'), act: validateLane(lanes.act, 'act') });
    let phase = 'plan';
    let handoff = null;
    let issued = false;
    let replans = 0;
    let goalId = null;
    return {
        get phase() {
            return phase;
        },
        lane(name) {
            if (name !== phase || !['plan', 'act'].includes(name)) throw new Error('Lane does not match phase');
            return configured[name];
        },
        handoff(candidate, currentGoalId) {
            if (phase !== 'plan') throw new Error('Not in plan phase');
            exactText(currentGoalId, 'current goal');
            if (!candidate || candidate.goalId !== currentGoalId || (goalId !== null && goalId !== currentGoalId))
                throw new Error('Plan goal mismatch; changedGoal must invalidate the previous assignment');
            exactText(candidate.goal, 'goal');
            if (!Array.isArray(candidate.steps) || candidate.steps.length !== 1)
                throw new Error('Exactly one bounded step required');
            const [step] = candidate.steps;
            exactText(step.id, 'step id');
            exactText(step.instruction, 'instruction');
            if (
                !Array.isArray(step.tools) ||
                step.tools.length < 1 ||
                step.tools.length > 4 ||
                new Set(step.tools).size !== step.tools.length ||
                step.tools.some(t => !ACT_TOOLS.has(t))
            )
                throw new Error('Invalid actor tool allowlist');
            handoff = Object.freeze({
                goalId: currentGoalId,
                stepId: step.id,
                instruction: step.instruction,
                tools: Object.freeze([...step.tools]),
                maxToolCalls: 4,
            });
            goalId = currentGoalId;
            issued = false;
            phase = 'act';
        },
        actorTask() {
            if (phase !== 'act') throw new Error('Actor task unavailable in this phase');
            if (issued) throw new Error('Actor must acknowledge result before next task');
            issued = true;
            return { ...handoff, tools: [...handoff.tools] };
        },
        result(outcome) {
            if (phase !== 'act' || !issued) throw new Error('Actor must acknowledge issued task');
            if (outcome?.goalId !== goalId || outcome?.stepId !== handoff.stepId) throw new Error('Stale actor result');
            if (!['complete', 'failed'].includes(outcome.status)) throw new Error('Invalid result status');
            if (outcome.status === 'failed') exactText(outcome.failureCode, 'failure code');
            handoff = null;
            issued = false;
            if (outcome.status === 'complete') {
                phase = 'plan';
                replans = 0;
                return 'complete';
            }
            if (replans >= maxReplans) {
                phase = 'paused';
                return 'paused';
            }
            replans++;
            phase = 'plan';
            return 'replan';
        },
        changedGoal(nextGoalId) {
            exactText(nextGoalId, 'goal id');
            if (nextGoalId === goalId) return false;
            goalId = nextGoalId;
            handoff = null;
            issued = false;
            replans = 0;
            phase = 'plan';
            return true;
        },
    };
}

// SDK 0.82 switch operations change the NEXT model call; they cannot retarget
// an in-flight tool loop. Caller owns an exclusive idle-to-prompt lock (see docs).
export async function applyLane(session, lane, { resolveModel } = {}) {
    validateLane(lane, 'selected');
    if (session?.isIdle !== true || session.isStreaming !== false)
        throw new Error('Lane switch requires idle SDK session');
    if (typeof resolveModel !== 'function') throw new Error('Explicit configured model resolver required');
    const model = await resolveModel(lane.provider, lane.model);
    if (!model || model.provider !== lane.provider || model.id !== lane.model)
        throw new Error('Missing configured model');
    if (session.isIdle !== true || session.isStreaming !== false) throw new Error('Lane switch lost idle boundary');
    if (session.model?.provider !== lane.provider || session.model?.id !== lane.model) {
        if (typeof session.setModel !== 'function') throw new Error('SDK setModel unavailable');
        await session.setModel(model);
        if (session.model?.provider !== lane.provider || session.model?.id !== lane.model)
            throw new Error('SDK model switch failed');
    }
    if (session.isIdle !== true || session.isStreaming !== false) throw new Error('Lane switch lost idle boundary');
    if (
        typeof session.getAvailableThinkingLevels !== 'function' ||
        !session.getAvailableThinkingLevels().includes(lane.reasoning)
    )
        throw new Error('Unsupported configured reasoning');
    if (typeof session.setThinkingLevel !== 'function') throw new Error('SDK setThinkingLevel unavailable');
    session.setThinkingLevel(lane.reasoning);
    if (session.thinkingLevel !== lane.reasoning || session.isIdle !== true || session.isStreaming !== false)
        throw new Error('SDK reasoning clamp or idle boundary refused configured lane');
}
