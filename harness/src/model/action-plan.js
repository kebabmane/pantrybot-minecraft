import { result, validate } from '../tools/game/schema.js';

// Only ordinary game tools may be batched. Identity, memory, chat, scheduling and
// execution tools must remain separate model decisions. publish_status only writes the
// family dashboard note, so it can ride along instead of costing its own model call.
export const GAME_TOOLS = new Set(
    'publish_status observe_world inventory look inspect_block go_to move gather break_block break_area mine_tunnel find_ore lookup light_area place place_line door go_through_door equip eat use_item select_hotbar interact_block interact_entity view_window click_slot close_window open_container deposit withdraw drop_item craft furnace smelt sleep wake attack shoot flee return_to_surface harvest_wheat lead_animal'.split(
        ' ',
    ),
);
const MAX_INPUT_BYTES = 65536;
const MAX_RESULT_CHARS = 4000;

function jsonSnapshot(value) {
    const seen = new Set();
    let nodes = 0;
    const check = (item, depth = 0) => {
        if (++nodes > 10000 || depth > 32) throw new Error('Plan is too complex');
        if (item === null || typeof item === 'string' || typeof item === 'boolean') return;
        if (typeof item === 'number' && Number.isFinite(item)) return;
        if (!item || typeof item !== 'object') throw new Error('Plan must contain only finite JSON values');
        if (seen.has(item)) throw new Error('Plan must not contain cycles');
        const proto = Object.getPrototypeOf(item);
        if (!Array.isArray(item) && proto !== Object.prototype && proto !== null)
            throw new Error('Plan must contain only plain JSON objects');
        if (Object.getOwnPropertySymbols(item).length) throw new Error('Plan must contain only JSON keys');
        seen.add(item);
        const descriptors = Object.getOwnPropertyDescriptors(item);
        for (const [key, descriptor] of Object.entries(descriptors)) {
            if (Array.isArray(item) && key === 'length') continue;
            if (!descriptor.enumerable || !('value' in descriptor)) throw new Error('Plan must contain JSON data');
            check(descriptor.value, depth + 1);
        }
        if (Array.isArray(item)) {
            if (item.length > 10000 || Object.keys(item).length !== item.length)
                throw new Error('Plan arrays must not contain holes or extra keys');
            for (let i = 0; i < item.length; i++)
                if (!Object.hasOwn(item, i)) throw new Error('Plan arrays must not contain holes or extra keys');
        }
        seen.delete(item);
    };
    check(value);
    const json = JSON.stringify(value);
    if (Buffer.byteLength(json) > MAX_INPUT_BYTES) throw new Error('Plan exceeds the input size limit');
    return JSON.parse(json);
}

const message = error => String(error?.message ?? error ?? 'Action failed').slice(0, 512);
function boundedResult(value) {
    try {
        const json = JSON.stringify(value ?? null);
        return json.length > MAX_RESULT_CHARS
            ? { truncated: true, jsonPreview: json.slice(0, MAX_RESULT_CHARS) }
            : JSON.parse(json);
    } catch {
        return { unavailable: true, reason: 'Result could not be represented as JSON' };
    }
}

function incomplete(step, value) {
    if (!value || typeof value !== 'object') return value === false;
    if (
        value.isError === true ||
        value.completed === false ||
        value.ok === false ||
        value.reached === false ||
        value.safe === false
    )
        return true;
    if (value.failedCount > 0 || value.notAttempted > 0 || value.unfinished || value.stoppedEarly || value.dropsMissed)
        return true;
    if (Array.isArray(value.failures) && value.failures.length) return true;
    if (step.tool === 'break_area' && (value.skipped?.length || value.moreSkipped > 0)) return true;
    if (step.tool === 'gather' && Number.isFinite(value.mined) && value.mined < step.args.count) return true;
    if (step.tool === 'craft' && Number.isFinite(value.crafted) && value.crafted < value.requested) return true;
    if (step.tool === 'mine_tunnel' && value.stoppedBecause !== 'done') return true;
    if (step.tool === 'light_area' && !['done', 'max'].includes(value.stoppedBecause)) return true;
    if (
        ['attack', 'shoot'].includes(step.tool) &&
        value.stoppedBecause &&
        !['killed', 'swings', 'shots'].includes(value.stoppedBecause)
    )
        return true;
    return false;
}

export function createActionPlanTool({ tools, invokeTool, maxSteps = 10, maxWallMs = 600000 } = {}) {
    if (
        !Array.isArray(tools) ||
        typeof invokeTool !== 'function' ||
        !Number.isSafeInteger(maxSteps) ||
        maxSteps < 1 ||
        maxSteps > 10 ||
        !Number.isSafeInteger(maxWallMs) ||
        maxWallMs < 1 ||
        maxWallMs > 600000
    )
        throw new Error('Invalid action plan options');
    const allowed = new Map();
    for (const tool of tools) {
        if (!GAME_TOOLS.has(tool?.name)) continue;
        if (
            allowed.has(tool.name) ||
            typeof tool.execute !== 'function' ||
            tool.parameters?.type !== 'object' ||
            !tool.parameters.properties ||
            !Array.isArray(tool.parameters.required)
        )
            throw new Error('Invalid or duplicate game tool for action plans');
        allowed.set(tool.name, tool);
    }
    if (!allowed.size) throw new Error('Action plans require at least one permitted game tool');
    let busy = false;
    return {
        name: 'execute_plan',
        label: 'execute plan',
        description:
            `Execute up to ${maxSteps} already planned game actions in order without another model call between them, for example gather then deposit, or travel then craft. ` +
            'Every argument is checked before any action starts. Stops at the first failure, STOP or the overall deadline (at most ten minutes). ' +
            'Use explicit tool names and arguments; no code, loops, result references or conditional steps. Inspect the returned observations before claiming the family job is done.',
        parameters: {
            type: 'object',
            properties: {
                steps: {
                    type: 'array',
                    minItems: 1,
                    maxItems: maxSteps,
                    items: {
                        type: 'object',
                        properties: {
                            tool: { type: 'string', enum: [...allowed.keys()] },
                            args: { type: 'object', additionalProperties: true },
                        },
                        required: ['tool', 'args'],
                        additionalProperties: false,
                    },
                },
            },
            required: ['steps'],
            additionalProperties: false,
        },
        async execute(_id, args, externalSignal) {
            const results = [];
            let failedResult;
            const response = (completed, stoppedBecause, error, failedStep) => ({
                ...result({
                    completed,
                    completedSteps: results.length,
                    results,
                    ...(failedResult !== undefined ? { failedResult } : {}),
                    ...(stoppedBecause ? { stoppedBecause } : {}),
                    ...(error ? { error: message(error) } : {}),
                    ...(failedStep !== undefined ? { failedStep } : {}),
                }),
                ...(!completed ? { isError: true } : {}),
            });
            if (busy) return response(false, 'busy', 'The prior plan action has not settled yet');
            let steps;
            try {
                const snapshot = jsonSnapshot(args);
                if (Object.keys(snapshot).join(',') !== 'steps') throw new Error('Only steps is accepted');
                steps = snapshot.steps;
                if (!Array.isArray(steps) || steps.length < 1 || steps.length > maxSteps)
                    throw new Error(`Plan must contain 1-${maxSteps} steps`);
                for (const step of steps) {
                    if (
                        !step ||
                        typeof step !== 'object' ||
                        Array.isArray(step) ||
                        Object.keys(step).sort().join(',') !== 'args,tool' ||
                        !allowed.has(step.tool)
                    )
                        throw new Error('Each step must name a permitted game tool and its args');
                    validate(allowed.get(step.tool).parameters, step.args);
                }
                if (externalSignal !== undefined && !(externalSignal instanceof AbortSignal))
                    throw new Error('Invalid action plan signal');
            } catch (error) {
                return response(false, 'validation', error);
            }
            busy = true;
            const deadline = new AbortController();
            const timer = setTimeout(() => deadline.abort(new Error('Action plan timed out')), maxWallMs);
            const signal = externalSignal ? AbortSignal.any([externalSignal, deadline.signal]) : deadline.signal;
            try {
                for (let i = 0; i < steps.length; i++) {
                    if (signal.aborted) throw signal.reason;
                    const step = steps[i];
                    // Native invocation owns cancellation settlement and poisoning. Wait
                    // for it to drain before returning or starting the next action.
                    const value = await invokeTool(step.tool, step.args, signal);
                    if (signal.aborted) throw signal.reason;
                    if (incomplete(step, value)) {
                        failedResult = boundedResult(value);
                        throw new Error(
                            'Nested action failed or only partially completed; inspect its result before retrying',
                        );
                    }
                    results.push({ step: i, tool: step.tool, result: boundedResult(value) });
                }
                return response(true);
            } catch (error) {
                return response(
                    false,
                    externalSignal?.aborted ? 'cancelled' : deadline.signal.aborted ? 'timeout' : 'action_failed',
                    error,
                    results.length,
                );
            } finally {
                clearTimeout(timer);
                busy = false;
            }
        },
    };
}
