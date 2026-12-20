import { mkdir, chmod } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createSessionHistoryTool } from './session-history.js';
import { failureCode } from '../tools/game-tools.js';
import { findModel } from './extra-models.js';
import { sanitizeImages, isImageRejection, redactPayloads } from './image-guard.js';

export async function createMinecraftSession(options, dependencies = {}) {
    const runner = new MinecraftSession(options, dependencies);
    await runner.init();
    return runner;
}

export async function createPiSession(options, modules) {
    const sdk = modules?.sdk ?? (await import('@earendil-works/pi-coding-agent'));
    const directory = join(resolve(options.sessionDir), options.agentId);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    const settingsManager = sdk.SettingsManager.inMemory({
        compaction: {
            enabled: true,
            ...(options.compactionKeepRecentTokens ? { keepRecentTokens: options.compactionKeepRecentTokens } : {}),
        },
        retry: { enabled: false, provider: { maxRetries: 0 } },
        enableAnalytics: false,
        enableInstallTelemetry: false,
        enableSkillCommands: false,
    });
    const modelRuntime = await sdk.ModelRuntime.create({
        authPath: join(directory, 'auth.json'),
        modelsPath: options.modelsPath ?? null,
        allowModelNetwork: false,
    });
    const m = options.model ?? {};
    const model = m.baseUrl
        ? await registerCompatibleModel(modelRuntime, m, options, modules)
        : await resolveCatalogModel(modelRuntime, m, options);
    const resourceLoader = new sdk.DefaultResourceLoader({
        cwd: options.cwd,
        agentDir: directory,
        settingsManager,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        systemPrompt: options.systemPrompt,
    });
    await resourceLoader.reload();
    const sessionManager = sdk.SessionManager.continueRecent(options.cwd, directory);
    const { session } = await sdk.createAgentSession({
        cwd: options.cwd,
        agentDir: directory,
        modelRuntime,
        model,
        thinkingLevel: options.thinkingLevel ?? 'medium',
        sessionManager,
        settingsManager,
        resourceLoader,
        noTools: 'builtin',
        tools: options.tools.map(tool => tool.name),
        customTools: options.tools,
    });
    return { session, sessionManager, compatible: Boolean(m.baseUrl) };
}

async function resolveCatalogModel(modelRuntime, m, options) {
    if (!m.provider || !m.id)
        throw new Error('Model must be given as <provider>/<model-id>, for example openai/gpt-6.1-terra');
    if (options.apiKey) await modelRuntime.setRuntimeApiKey(m.provider, options.apiKey);
    const model = findModel(modelRuntime, m.provider, m.id);
    if (!model)
        throw new Error(
            `Unknown model ${m.provider}/${m.id}. Use a model from the pi catalog, a models.json entry, or set a base URL for an OpenAI Responses compatible endpoint.`,
        );
    return model;
}

async function registerCompatibleModel(modelRuntime, m, options, modules) {
    const responses = modules?.responses ?? (await import('@earendil-works/pi-ai/api/openai-responses'));
    const provider = m.provider || 'custom';
    let summaryRetryAt = 0;
    modelRuntime.registerProvider(provider, {
        api: 'openai-responses',
        baseUrl: m.baseUrl,
        models: [
            {
                contextWindow: options.contextWindow ?? m.contextWindow ?? 128000,
                maxTokens: m.maxTokens ?? 8192,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                ...options.modelConfig,
                thinkingLevelMap: { off: m.offEffort ?? 'low' },
                id: m.id,
                name: m.name ?? m.id,
                reasoning: true,
                input: m.input ?? ['text', 'image'],
                api: 'openai-responses',
            },
        ],
        streamSimple: (model, context, streamOptions) => {
            const summary = isSummaryRequest(context);
            if (summary && Date.now() < summaryRetryAt) return skippedSummary(model);
            // Summaries write far more text than a game turn; the ordinary turn deadline cut them off mid-sentence.
            const timeoutMs =
                m.requestTimeoutMs && (summary ? Math.max(m.requestTimeoutMs, SUMMARY_TIMEOUT_MS) : m.requestTimeoutMs);
            const stream = responses.stream(
                model,
                summary ? { ...context, systemPrompt: `${context.systemPrompt}${SUMMARY_BUDGET}` } : context,
                {
                    ...streamOptions,
                    maxTokens: Math.min(streamOptions?.maxTokens ?? model.maxTokens, model.maxTokens),
                    ...(m.headers ? { headers: { ...streamOptions?.headers, ...m.headers } } : {}),
                    ...(m.serviceTier ? { serviceTier: m.serviceTier } : {}),
                    ...(timeoutMs
                        ? {
                              signal: streamOptions?.signal
                                  ? AbortSignal.any([streamOptions.signal, AbortSignal.timeout(timeoutMs)])
                                  : AbortSignal.timeout(timeoutMs),
                          }
                        : {}),
                },
            );
            return summary
                ? guardSummaryStream(stream, ok => {
                      summaryRetryAt = ok ? 0 : Date.now() + SUMMARY_BACKOFF_MS;
                  })
                : stream;
        },
    });
    if (options.apiKey) await modelRuntime.setRuntimeApiKey(provider, options.apiKey);
    const model = modelRuntime.getModel(provider, m.id);
    if (!model) throw new Error('Model registration failed');
    return model;
}

// The SDK's compaction requests use this fixed system prompt; game turns never do.
const SUMMARY_SYSTEM_PREFIX = 'You are a context summarization assistant.';
// Above the relay's own 60 s request deadline, which therefore bounds a summary.
const SUMMARY_TIMEOUT_MS = 90000;
const SUMMARY_BUDGET =
    '\n\nKeep the whole summary under 700 words. Keep only what is needed to continue: active and queued goals with their ids and requesters, verified progress and stock, home, storage and route coordinates, current blockers and the next steps. Drop resolved history, repeated attempts and raw tool output.';
export function isSummaryRequest(context) {
    return typeof context?.systemPrompt === 'string' && context.systemPrompt.startsWith(SUMMARY_SYSTEM_PREFIX);
}
// The SDK keeps any summary that did not error, so a timed-out or length-capped stream would be saved as
// the bot's memory. The SDK reads the outcome from the stream's done/error events (its own wrapper settles
// on the first one), so rewrite those events: anything but a clean stop becomes an error and is not saved.
export function guardSummaryStream(stream, onOutcome = () => {}) {
    let final;
    const incomplete = message => ({
        ...message,
        stopReason: 'error',
        errorMessage: message?.errorMessage || `Summary incomplete (${message?.stopReason ?? 'unknown'})`,
    });
    const settle = message => {
        final = message;
        onOutcome(message.stopReason === 'stop');
        return message;
    };
    return {
        async *[Symbol.asyncIterator]() {
            for await (const event of stream) {
                if (event?.type === 'done' && event.message?.stopReason === 'stop') {
                    settle(event.message);
                    yield event;
                } else if (event?.type === 'done' || event?.type === 'error') {
                    const error = settle(incomplete(event.message ?? event.error));
                    yield { type: 'error', reason: 'error', error };
                    return;
                } else yield event;
            }
        },
        async result() {
            if (final) return final;
            const message = await stream.result();
            return settle(message?.stopReason === 'stop' ? message : incomplete(message));
        },
    };
}
// Without a pause the SDK would retry a failing summary before and after every turn.
const SUMMARY_BACKOFF_MS = 300000;
function skippedSummary(model) {
    const error = {
        role: 'assistant',
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'error',
        errorMessage: 'Summary skipped: a recent summary failed',
        timestamp: Date.now(),
    };
    return {
        async *[Symbol.asyncIterator]() {
            yield { type: 'error', reason: 'error', error };
        },
        result: async () => error,
    };
}

// Older tool results are shortened for the request only (the saved session keeps them in full for
// summaries and session_history). The trimmed span grows in whole blocks so the request prefix stays
// identical between block boundaries and the prompt cache keeps hitting.
const TRIM_KEEP = 8;
const TRIM_BLOCK = 12;
const TRIM_CHARS = 300;
export function trimOldToolResults(messages, { keep = TRIM_KEEP, block = TRIM_BLOCK, chars = TRIM_CHARS } = {}) {
    if (!Array.isArray(messages)) return messages;
    const results = messages.flatMap((m, i) => (m?.role === 'toolResult' ? [i] : []));
    const trimmed = Math.floor(Math.max(0, results.length - keep) / block) * block;
    if (!trimmed) return messages;
    const targets = new Set(results.slice(0, trimmed));
    return messages.map((m, i) => {
        if (!targets.has(i) || !Array.isArray(m.content)) return m;
        let changed = false;
        const content = m.content.map(part => {
            if (part?.type !== 'text' || typeof part.text !== 'string' || part.text.length <= chars + 100) return part;
            changed = true;
            return { ...part, text: `${part.text.slice(0, chars)}… [older result shortened; observe again if needed]` };
        });
        return changed ? { ...m, content } : m;
    });
}

// A stalled bot's history fills with check-ins it answered with standby, and the model starts copying them.
// While it is stuck, runs of such turns (before the newest) are folded into one line so it reasons afresh.
const STANDBY_TOOLS = new Set(['standby', 'wait']);
export function collapseIdleTurns(messages, { minRun = 3 } = {}) {
    if (!Array.isArray(messages)) return messages;
    const turns = [];
    for (const m of messages) {
        if (m?.role === 'user' || !turns.length) turns.push([]);
        turns.at(-1).push(m);
    }
    const calls = turn =>
        turn
            .filter(m => m?.role === 'assistant' && Array.isArray(m.content))
            .flatMap(m => m.content.filter(p => p?.type === 'toolCall').map(p => p.name));
    // A turn that carried a player's message is never folded, even if it was answered with standby.
    const fromPlayer = m =>
        (Array.isArray(m?.content) ? m.content : [{ text: m?.content }]).some(
            p => typeof p?.text === 'string' && /"kind":\s*"(direct|chat)"/.test(p.text),
        );
    const idle = turn => {
        if (turn[0]?.role !== 'user' || fromPlayer(turn[0])) return false;
        const names = calls(turn);
        return names.length > 0 && names.every(n => STANDBY_TOOLS.has(n));
    };
    const out = [];
    let run = [];
    const flush = () => {
        if (run.length >= minRun) {
            const first = run[0][0]?.timestamp,
                last = run.at(-1)[0]?.timestamp;
            const span =
                Number.isFinite(first) && Number.isFinite(last) && last > first
                    ? ` over ${Math.max(1, Math.round((last - first) / 60000))} min`
                    : '';
            out.push({
                role: 'user',
                timestamp: run[0][0]?.timestamp,
                content: [
                    {
                        type: 'text',
                        text: `[${run.length} earlier check-ins${span} all ended in standby or wait; folded into this line.]`,
                    },
                ],
            });
        } else for (const t of run) out.push(...t);
        run = [];
    };
    // The newest turn is always kept whole.
    turns.forEach((turn, i) => {
        if (i < turns.length - 1 && idle(turn)) run.push(turn);
        else {
            flush();
            out.push(...turn);
        }
    });
    flush();
    return out.length === messages.length ? messages : out;
}

const BREAKPOINT_TYPES = new Set(['input_text', 'input_image', 'input_file']);
function markParts(parts) {
    if (!Array.isArray(parts) || !parts.length) return null;
    const last = parts.at(-1);
    if (!last || !BREAKPOINT_TYPES.has(last.type)) return null;
    return [...parts.slice(0, -1), { ...last, prompt_cache_breakpoint: { mode: 'explicit' } }];
}
const TOOL_NOTE = '(tool results above)';
export function anthropicPayload(payload) {
    if (!payload || typeof payload !== 'object') return payload;
    const strip = parts =>
        Array.isArray(parts)
            ? parts.map(p => {
                  if (!p?.prompt_cache_breakpoint) return p;
                  const { prompt_cache_breakpoint, ...rest } = p;
                  return rest;
              })
            : parts;
    const { prompt_cache_key, ...rest } = payload;
    if (!Array.isArray(rest.input)) return rest;
    const src = rest.input,
        out = [];
    let lastNote = -1;
    for (let i = 0; i < src.length; i++) {
        const it = src[i];
        out.push(
            it?.type === 'function_call_output'
                ? { ...it, output: strip(it.output) }
                : Array.isArray(it?.content)
                  ? { ...it, content: strip(it.content) }
                  : it,
        );
        if (it?.type === 'function_call_output' && src[i + 1]?.type !== 'function_call_output') {
            out.push({ role: 'user', content: [{ type: 'input_text', text: TOOL_NOTE }] });
            if (i + 1 < src.length) lastNote = out.length - 1;
        }
    }
    if (lastNote >= 0)
        out[lastNote] = {
            role: 'user',
            content: [{ type: 'input_text', text: TOOL_NOTE, cache_control: { type: 'ephemeral' } }],
        };
    return { ...rest, input: out };
}
export function markCacheBreakpoint(payload) {
    const input = payload?.input;
    if (!Array.isArray(input) || input.length < 2) return payload;
    for (let i = input.length - 2; i >= 0; i--) {
        const item = input[i];
        let next = null;
        if (item?.type === 'function_call_output') {
            const parts = markParts(
                typeof item.output === 'string' ? [{ type: 'input_text', text: item.output }] : item.output,
            );
            if (parts) next = { ...item, output: parts };
        } else if (item?.role === 'user' || item?.role === 'developer' || item?.role === 'system') {
            const parts = markParts(
                typeof item.content === 'string' ? [{ type: 'input_text', text: item.content }] : item.content,
            );
            if (parts) next = { ...item, content: parts };
        }
        if (next) {
            const copy = [...input];
            copy[i] = next;
            return { ...payload, input: copy };
        }
    }
    return payload;
}

const STATE_TYPE = 'minecraft-scheduler-v1';
const CONDITION_PROBE_MS = 60000;
const defaultClock = { now: () => Date.now(), setTimeout, clearTimeout };
const stopError = () => new Error('Minecraft cycle stopped');
function safeErrorMetadata(error) {
    const names = new Set([
        'Error',
        'TypeError',
        'RangeError',
        'AbortError',
        'TimeoutError',
        'APIError',
        'APIConnectionError',
        'APIConnectionTimeoutError',
        'AuthenticationError',
        'PermissionDeniedError',
        'RateLimitError',
        'BadRequestError',
        'InternalServerError',
        'NotFoundError',
    ]);
    const codes = new Set([
        'ECONNRESET',
        'ECONNREFUSED',
        'ETIMEDOUT',
        'ENOTFOUND',
        'EAI_AGAIN',
        'ERR_MODULE_NOT_FOUND',
        'ERR_PACKAGE_PATH_NOT_EXPORTED',
        'ABORT_ERR',
        'invalid_api_key',
        'insufficient_quota',
        'rate_limit_exceeded',
        'model_not_found',
        'context_length_exceeded',
    ]);
    const metadata = { errorName: names.has(error?.name) ? error.name : 'Error' };
    if (codes.has(error?.code)) metadata.errorCode = error.code;
    const status = error?.status ?? error?.statusCode;
    if (Number.isInteger(status) && status >= 400 && status <= 599) metadata.httpStatus = status;
    return metadata;
}
const FATAL_MODEL_ERROR =
    /\b(401|403)\b|invalid.{0,3}(x-)?api.{0,3}key|incorrect api key|authentication|unauthori[sz]ed|permission_denied|no api key|api key not|credit balance|insufficient_quota|billing|model_not_found|not_found_error|model.{0,40}(not found|does not exist)/i;

// Check-in and continuation text: the surroundings, a progress check and the job itself.
const CHECK_IN_MAX = 1000;

export function interruptedTurn(entries, max = 1500) {
    const last = entries.filter(entry => entry.type === 'message').at(-1)?.message;
    if (last?.role !== 'assistant' || last.stopReason !== 'aborted') return null;
    const text = (last.content ?? [])
        .map(block => (block.type === 'thinking' ? block.thinking : block.type === 'text' ? block.text : ''))
        .filter(Boolean)
        .join('\n')
        .replace(/\s+/g, ' ')
        .trim();
    return { notes: text.length > max ? `...${text.slice(-max)}` : text };
}

export function resumePrompt({ reconnected = false, interrupted = null } = {}) {
    if (!reconnected && !interrupted) return '';
    const lines = [
        reconnected
            ? 'You were disconnected from the server and have just reconnected. Your body, inventory and sandbox are as you left them; check the observation for anything that changed.'
            : 'The harness restarted.',
    ];
    if (interrupted)
        lines.push(
            interrupted.notes
                ? `Your previous turn was cut off before you acted. Your reasoning so far, verbatim: <<${interrupted.notes}>>. Do not re-plan from scratch: continue that plan and make your next tool call right away.`
                : 'Your previous turn was cut off before you acted. Make your next tool call right away.',
        );
    return lines.join('\n');
}

export function isFatalModelError(message) {
    return FATAL_MODEL_ERROR.test(String(message ?? ''));
}

const textOf = result =>
    Array.isArray(result?.content)
        ? result.content
              .filter(c => c?.type === 'text')
              .map(c => c.text)
              .join('')
        : typeof result === 'string'
          ? result
          : '';
export function compactResult(text, max = 300) {
    let value;
    try {
        value = JSON.parse(text);
    } catch {
        return clip(String(text ?? '').replace(/\s+/g, ' '), max);
    }
    if (value && typeof value === 'object' && 'completed' in value && 'result' in value) value = value.result;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        const { log, note, ...rest } = value;
        value = rest;
    }
    return clip(value, max);
}

const clip = (value, max) => {
    const s = typeof value === 'string' ? value : JSON.stringify(value ?? null);
    return s.length > max ? `${s.slice(0, max)}...` : s;
};

function metric(callback, data) {
    try {
        void Promise.resolve(callback?.(data)).catch(() => {});
    } catch {}
}

function abortable(promise, signal) {
    if (signal.aborted) return Promise.reject(stopError());
    return new Promise((resolvePromise, reject) => {
        const stop = () => reject(stopError());
        signal.addEventListener('abort', stop, { once: true });
        Promise.resolve(promise)
            .then(resolvePromise, reject)
            .finally(() => signal.removeEventListener('abort', stop));
    });
}

const IDLE_TOOLS = new Set([
    'wait',
    'read_dms',
    'unread_dms',
    'dm_counts',
    'observe_world',
    'look',
    'look_around',
    'session_history',
    'directory',
    'directory_search',
    'inventory',
]);

class MinecraftSession {
    constructor(options, dependencies) {
        if (!/^[A-Za-z0-9_-]+$/.test(options.agentId ?? '')) throw new Error('Invalid agentId');
        if (!options.cwd || !options.sessionDir || !options.systemPrompt?.trim())
            throw new Error('Explicit paths and systemPrompt required');
        if (typeof options.observe !== 'function') throw new Error('observe required');
        this.options = {
            idleMs: 10000,
            minWakeMs: 1000,
            maxWallMs: 1800000,
            maxModelCalls: 400,
            maxToolCalls: 1200,
            maxQueue: 64,
            maxBackoffMs: 300000,
            idleBackoffMaxMs: 300000,
            cacheBreakpoint: true,
            continuous: false,
            resident: false,
            ...options,
        };
        for (const name of [
            'idleMs',
            'minWakeMs',
            'maxWallMs',
            'maxModelCalls',
            'maxToolCalls',
            'maxQueue',
            'maxBackoffMs',
        ]) {
            if (!Number.isSafeInteger(this.options[name]) || this.options[name] < 1) throw new Error(`Invalid ${name}`);
        }
        this.clock = dependencies.clock ?? defaultClock;
        this.createSession = dependencies.createSession ?? createPiSession;
        this.queue = new Map();
        this.paused = true;
        this.closed = false;
        this.timer = null;
        this.nextWakeAt = null;
        this.failures = 0;
        this.active = null;
        this.work = null;
        this.sequence = 0;
        this.standby = Boolean(this.options.resident);
        this.handledDmId = 0;
        this.seenDmId = 0;
        this.playerPaused = false;
        this.proactiveJob = null;
        this.proactiveFailures = 0;
        this.probeTimer = null;
        this.conditionTimer = null;
        this.standbyBaseline = null;
        this.standbyRetryOnStart = false;
    }

    async invokeTool(name, args, signal) {
        const tool = this.wrappedTools?.get(name);
        if (!tool) throw new Error(`Unknown tool: ${String(name).slice(0, 60)}`);
        if (name === 'session_history' || name === 'run_code' || name === 'run_tool')
            throw new Error(`Tool ${name} cannot be called from code.`);
        const result = await tool.execute('code', args, signal);
        const text = result?.content?.map(c => c.text ?? '').join('') ?? '';
        if (result?.isError) throw new Error(`${name}: ${text.slice(0, 2000)}`);
        if (result?.details && typeof result.details === 'object' && 'result' in result.details)
            return result.details.result;
        try {
            return JSON.parse(text);
        } catch {
            return text;
        }
    }

    async init() {
        const names = new Set();
        if (this.options.tools?.some(tool => tool.name === 'session_history'))
            throw new Error('Reserved native tool name: session_history');
        const tools = [...(this.options.tools ?? []), createSessionHistoryTool(() => this.manager.getEntries())].map(
            tool => {
                if (!tool.name || names.has(tool.name) || typeof tool.execute !== 'function')
                    throw new Error('Invalid or duplicate native tool');
                names.add(tool.name);
                return {
                    ...tool,
                    executionMode: 'sequential',
                    execute: async (...args) => {
                        const cycle = this.active;
                        if (cycle?.budgetExpired && !cycle.stop) this.stopCycle('budget');
                        if (!cycle || cycle.stop || cycle.controller.signal.aborted) throw stopError();
                        if (cycle.tools >= this.options.maxToolCalls) {
                            this.stopCycle('budget');
                            throw stopError();
                        }
                        cycle.tools++;
                        cycle.inTool = (cycle.inTool ?? 0) + 1;
                        (cycle.toolNames ??= []).push(tool.name);
                        const start = this.clock.now();
                        let success = false;
                        let code = 'unknown';
                        let signal, errorText, resultText;
                        try {
                            signal = args[2]
                                ? AbortSignal.any([args[2], cycle.controller.signal])
                                : cycle.controller.signal;
                            let result = await tool.execute(args[0], args[1], signal, args[3], args[4]);
                            success = !signal.aborted && !result?.isError;
                            resultText = textOf(result);
                            if (!success) {
                                code = failureCode(result, signal);
                                errorText =
                                    result?.details?.error ?? result?.content?.find?.(c => c.type === 'text')?.text;
                            }
                            // Nested calls return structured data through invokeTool, not SDK content.
                            // Keep queued player alerts for the outermost visible tool result.
                            const note = cycle.inTool === 1 ? this.options.toolResultNote?.() : null;
                            if (note)
                                result = {
                                    ...(result ?? {}),
                                    content: [
                                        ...(Array.isArray(result?.content) ? result.content : []),
                                        { type: 'text', text: note },
                                    ],
                                };
                            return result;
                        } catch (error) {
                            code = failureCode(error, signal);
                            errorText = error?.message ?? error;
                            throw error;
                        } finally {
                            cycle.inTool--;
                            if (cycle.budgetExpired && !cycle.inTool && !cycle.stop) this.stopCycle('budget');
                            metric(this.options.telemetry, {
                                tool: tool.name,
                                args: clip(args[1] ?? {}, 500),
                                timeMs: this.clock.now() - start,
                                success,
                                ...(!success ? { failureCode: code } : {}),
                                result: redactPayloads(compactResult(String(errorText ?? resultText ?? ''), 300)),
                            });
                            if (!success && !signal?.aborted)
                                this.diagnose({
                                    event: 'tool_error',
                                    tool: tool.name,
                                    failureCode: code,
                                    errorMessage: redactPayloads(String(errorText ?? '').slice(0, 400)),
                                });
                        }
                    },
                };
            },
        );
        this.wrappedTools = new Map(tools.map(tool => [tool.name, tool]));
        const result = await this.createSession({ ...this.options, tools });
        this.session = result.session;
        this.compatible = result.compatible !== false;
        this.manager = result.sessionManager ?? this.session.sessionManager;
        const messages = this.manager.getEntries().filter(entry => entry.type === 'message').length;
        this.sessionInfo = { file: this.manager.getSessionFile?.() ?? null, resumed: messages > 0, messages };
        const interrupted = messages > 0 ? interruptedTurn(this.manager.getEntries()) : null;
        this.resume = resumePrompt({ reconnected: Boolean(this.options.reconnected), interrupted });
        if (interrupted) this.sessionInfo.interrupted = true;
        const saved = this.manager
            .getEntries()
            .filter(entry => entry.type === 'custom' && entry.customType === STATE_TYPE)
            .at(-1)?.data;
        if (Number.isFinite(saved?.nextWakeAt)) this.nextWakeAt = saved.nextWakeAt;
        if (this.options.resident) this.standby = saved?.standby ?? true;
        if (this.options.resident) this.handledDmId = this.seenDmId = saved?.handledDmId ?? 0;
        if (this.options.resident) {
            this.playerPaused = saved?.playerPaused === true;
            this.standbyRetryOnStart = saved?.standby === true && saved?.standbyBaseline === null;
            if (typeof saved?.proactiveJob?.key === 'string' && typeof saved.proactiveJob.text === 'string')
                this.proactiveJob = {
                    key: saved.proactiveJob.key.slice(0, 60),
                    text: saved.proactiveJob.text.slice(0, CHECK_IN_MAX),
                };
            this.proactiveFailures = Number.isSafeInteger(saved?.proactiveFailures)
                ? Math.min(8, Math.max(0, saved.proactiveFailures))
                : 0;
            if (
                typeof saved?.standbyBaseline?.daylight === 'boolean' &&
                typeof saved?.standbyBaseline?.foodAvailable === 'boolean'
            )
                this.standbyBaseline = {
                    daylight: saved.standbyBaseline.daylight,
                    foodAvailable: saved.standbyBaseline.foodAvailable,
                    recovered:
                        typeof saved.standbyBaseline.recovered === 'boolean' ? saved.standbyBaseline.recovered : null,
                    matureHomeWheat: saved.standbyBaseline.matureHomeWheat === true,
                    ...(saved.standbyBaseline.allClear === true ? { allClear: true } : {}),
                };
        }
        const originalTransform = this.session.agent.transformContext?.bind(this.session.agent);
        this.session.agent.transformContext = async (messages, signal) => {
            const cycle = this.active;
            if (!cycle || cycle.stop || signal?.aborted) throw stopError();
            if (cycle.steps >= this.options.maxModelCalls) {
                this.stopCycle('budget');
                throw stopError();
            }
            cycle.steps++;
            const frameStart = this.clock.now();
            cycle.callStartedAt = frameStart;
            let observation;
            try {
                observation = await abortable(
                    this.options.observe({
                        events: cycle.events,
                        signal: cycle.controller.signal,
                        step: cycle.steps,
                    }),
                    cycle.controller.signal,
                );
                cycle.observations++;
            } finally {
                cycle.observationMs += this.clock.now() - frameStart;
            }
            if (cycle.stop || signal?.aborted) throw stopError();
            if (!observation || typeof observation.text !== 'string') throw new Error('Invalid observation');
            if (observation.waitUntil != null) {
                this.requestWait(observation.waitUntil);
                throw stopError();
            }
            const transformed = originalTransform ? await originalTransform(messages, signal) : messages;
            const trimmed = this.options.trimToolResults ? trimOldToolResults(transformed) : transformed;
            const previous = this.options.collapseIdle?.() ? collapseIdleTurns(trimmed) : trimmed;
            if (cycle.stop || signal?.aborted) throw stopError();
            const memory = this.options.workMemory?.();
            const { messages: outgoing, removed } = sanitizeImages(
                [
                    ...previous,
                    {
                        role: 'user',
                        timestamp: this.clock.now(),
                        content: [
                            {
                                type: 'text',
                                text: `Current observation (fresh for this decision):\n${observation.text}${memory ? `\n\n${memory}` : ''}`,
                            },
                            ...(observation.images ?? []),
                        ],
                    },
                ],
                { allowImages: !cycle.imagesDisabled },
            );
            if (removed.length)
                this.diagnose({
                    event: 'images_omitted',
                    step: cycle.steps,
                    retry: Boolean(cycle.imagesDisabled),
                    removed,
                });
            return outgoing;
        };
        const originalPayload = this.session.agent.onPayload?.bind(this.session.agent);
        this.session.agent.onPayload = async (payload, model) => {
            const base = originalPayload ? ((await originalPayload(payload, model)) ?? payload) : payload;
            if (!this.compatible) return base;
            if (/claude/i.test(String(base?.model ?? model?.id ?? ''))) return anthropicPayload(base);
            return this.options.cacheBreakpoint === false ? base : markCacheBreakpoint(base);
        };
        this.unsubscribe = this.session.subscribe(event => {
            if (event.type === 'tool_execution_end' && ['wait', 'standby'].includes(this.active?.stop))
                this.abortAgent();
            if (event.type === 'message_end' && event.message?.role === 'assistant') {
                const said = textOf(event.message).trim();
                if (said) metric(this.options.onText, said);
            }
            if (
                event.type === 'message_end' &&
                event.message?.role === 'assistant' &&
                event.message.stopReason === 'error' &&
                this.active &&
                !this.active.stop
            ) {
                this.active.failed = true;
                const errorMessage = redactPayloads(event.message.errorMessage);
                this.active.lastErrorMessage = event.message.errorMessage;
                this.diagnose({
                    event: 'model_error',
                    step: this.active.steps,
                    imageRetry: Boolean(this.active.imagesDisabled),
                    errorMessage,
                });
                this.active.error = { errorName: 'Error', errorCode: 'SDK_ASSISTANT_ERROR' };
                this.reportModelError(event.message.errorMessage);
            }
        });
    }

    reportModelError(message) {
        const text = redactPayloads(String(message ?? 'unknown model error')).slice(0, 600);
        if (isFatalModelError(text)) metric(this.options.onFatal, text);
        else metric(this.options.onModelError, text);
    }

    diagnose(event) {
        metric(this.options.diagnostics, { time: new Date(this.clock.now()).toISOString(), ...event });
    }

    save() {
        this.manager.appendCustomEntry(STATE_TYPE, {
            nextWakeAt: this.nextWakeAt,
            ...(this.options.resident
                ? {
                      standby: this.standby,
                      handledDmId: this.handledDmId,
                      playerPaused: this.playerPaused,
                      proactiveJob: this.proactiveJob,
                      proactiveFailures: this.proactiveFailures,
                      standbyBaseline: this.standbyBaseline,
                  }
                : {}),
        });
    }

    start() {
        if (this.closed) throw new Error('Session closed');
        this.paused = false;
        if (this.options.resident && this.playerPaused) return;
        if (
            this.options.resident &&
            this.standby &&
            (this.standbyBaseline || this.standbyRetryOnStart) &&
            typeof this.options.standbyConditions === 'function' &&
            this.options.resumeWork?.()
        ) {
            this.scheduleConditionCheck();
        } else if (this.options.resident && this.options.resumeWork?.()) {
            this.standby = false;
            this.proactiveJob = null;
            this.enqueue(
                { kind: 'continuation', text: this.options.resumeWork().slice(0, CHECK_IN_MAX) },
                { key: 'continuation', urgent: true },
            );
        } else if (this.options.resident && this.standby)
            // Reconnects are frequent; a restart must not skip the check-in back-off or burn the daily cap.
            this.probeProactive(true);
        else if (this.options.resident && this.proactiveJob && this.nextWakeAt == null)
            this.nextWakeAt = this.clock.now();
        if (!this.options.resident || !this.standby) this.arm(this.nextWakeAt ?? this.clock.now());
    }

    readStandbyConditions() {
        try {
            const conditions = this.options.standbyConditions?.();
            if (typeof conditions?.daylight === 'boolean' && typeof conditions?.foodAvailable === 'boolean')
                return {
                    daylight: conditions.daylight,
                    foodAvailable: conditions.foodAvailable,
                    recovered: typeof conditions.recovered === 'boolean' ? conditions.recovered : null,
                    matureHomeWheat: conditions.matureHomeWheat === true,
                    ...(conditions.allClear === true ? { allClear: true } : {}),
                };
        } catch {}
        return null;
    }

    clearConditionTimer() {
        if (this.conditionTimer !== null) this.clock.clearTimeout(this.conditionTimer);
        this.conditionTimer = null;
    }

    scheduleConditionCheck() {
        this.clearConditionTimer();
        if (
            this.paused ||
            this.closed ||
            this.playerPaused ||
            !this.options.resident ||
            typeof this.options.standbyConditions !== 'function' ||
            !this.standby ||
            !this.options.resumeWork?.()
        )
            return;
        this.standbySince ??= this.clock.now();
        this.conditionTimer = this.clock.setTimeout(() => {
            this.conditionTimer = null;
            if (this.paused || this.closed || this.playerPaused || !this.standby) return;
            const goal = this.options.resumeWork?.();
            if (!goal) {
                this.standbyBaseline = null;
                this.standbyRetryOnStart = false;
                this.save();
                this.probeProactive(true);
                return;
            }
            const current = this.readStandbyConditions();
            if (current) {
                const previous = this.standbyBaseline;
                this.standbyBaseline = current;
                if (!previous) {
                    this.standbyRetryOnStart = false;
                    this.save();
                    this.scheduleConditionCheck();
                    return;
                }
                // A blocked job is re-examined periodically too: conditions are triggers, not the only way back.
                const recheckMs =
                    typeof this.options.standbyRecheckMs === 'function'
                        ? this.options.standbyRecheckMs()
                        : this.options.standbyRecheckMs;
                const overdue = Number.isFinite(recheckMs) && this.clock.now() - this.standbySince >= recheckMs;
                if (
                    overdue ||
                    (!previous.daylight && current.daylight) ||
                    (!previous.foodAvailable && current.foodAvailable) ||
                    (!previous.matureHomeWheat && current.matureHomeWheat) ||
                    (!previous.allClear && current.allClear) ||
                    (previous.recovered === false && current.recovered === true)
                ) {
                    this.standbySince = null;
                    this.standbyBaseline = null;
                    this.standby = false;
                    this.proactiveJob = null;
                    this.enqueue(
                        { kind: 'continuation', text: goal.slice(0, CHECK_IN_MAX) },
                        { key: 'continuation', urgent: true },
                    );
                    return;
                }
                if (
                    previous.daylight !== current.daylight ||
                    previous.foodAvailable !== current.foodAvailable ||
                    previous.matureHomeWheat !== current.matureHomeWheat ||
                    previous.allClear !== current.allClear ||
                    previous.recovered !== current.recovered
                )
                    this.save();
            }
            this.scheduleConditionCheck();
        }, CONDITION_PROBE_MS);
    }

    probeProactive(defer = false) {
        if (this.probeTimer !== null) this.clock.clearTimeout(this.probeTimer);
        this.probeTimer = null;
        if (this.paused || this.closed || this.playerPaused || !this.standby || !this.options.proactiveWork) return;
        if (defer) {
            const delay = Math.min(
                21600000,
                Math.max(60000, this.options.proactiveProbeMs ?? 1800000) * 2 ** Math.min(1, this.proactiveFailures),
            );
            this.probeTimer = this.clock.setTimeout(() => {
                this.probeTimer = null;
                this.probeProactive();
            }, delay);
            return;
        }
        const goal = this.options.resumeWork?.();
        if (goal) {
            this.standby = false;
            this.proactiveJob = null;
            this.enqueue(
                { kind: 'continuation', text: goal.slice(0, CHECK_IN_MAX) },
                { key: 'continuation', urgent: true },
            );
            return;
        }
        let work;
        try {
            work = this.options.proactiveWork();
        } catch {
            work = null;
        }
        if (work && typeof work.key === 'string' && typeof work.text === 'string') {
            this.proactiveJob = { key: work.key.slice(0, 60), text: work.text.slice(0, CHECK_IN_MAX) };
            this.standby = false;
            this.nextWakeAt = this.clock.now();
            this.save();
            this.enqueue(
                { kind: 'proactive', text: this.proactiveJob.text },
                { key: `proactive:${this.proactiveJob.key}`, urgent: true },
            );
            // The probe is already the scheduled wake; don't defer it behind a second zero-delay timer.
            if (!this.active && this.timer !== null) {
                this.clock.clearTimeout(this.timer);
                this.timer = null;
                this.work = this.runCycle();
            }
            return;
        }
        // Inventory/world-only check. No model or mailbox requests on empty standby.
        const delay = Math.max(60000, this.options.proactiveProbeMs ?? 1800000);
        this.probeTimer = this.clock.setTimeout(() => {
            this.probeTimer = null;
            this.probeProactive();
        }, delay);
    }

    enqueue(event, { key, urgent = false, interrupt = true, restart = false } = {}) {
        if (this.closed) return false;
        if (this.options.resident && ['direct', 'chat'].includes(event?.kind) && urgent) {
            // A message wakes the model even after a player stop; only manage_work (resumeForPlayer) undoes the stop.
            this.proactiveJob = null;
            this.proactiveFailures = 0;
            if (this.probeTimer !== null) this.clock.clearTimeout(this.probeTimer);
            this.probeTimer = null;
        }
        if (
            this.options.resident &&
            this.standby &&
            !['direct', 'chat', 'continuation', 'proactive'].includes(event?.kind)
        )
            return false;
        if (this.options.resident && urgent) {
            this.standbySince = null;
            this.standby = false;
            this.clearConditionTimer();
            this.standbyBaseline = null;
            this.standbyRetryOnStart = false;
        }
        this.queue.set(key ?? `event:${++this.sequence}`, event);
        if (this.idleStreak) {
            this.idleStreak = 0;
            if (!this.active && Number.isFinite(this.idleWaitUntil) && this.nextWakeAt > this.idleWaitUntil) {
                this.nextWakeAt = Math.max(this.clock.now(), this.idleWaitUntil);
                this.save();
                this.arm(this.nextWakeAt);
            }
        }
        while (this.queue.size > this.options.maxQueue) this.queue.delete(this.queue.keys().next().value);
        if (
            !this.paused &&
            urgent &&
            (this.options.resident || !this.options.continuous || key === 'damage' || key === 'hit')
        ) {
            this.nextWakeAt = this.clock.now();
            this.save();
            if (this.active) {
                this.active.wakeAt ??= this.nextWakeAt;
                if (interrupt && !this.options.continuous) this.stopCycle('interrupt');
                else if (restart && !(this.active.inTool > 0) && !this.active.stop) {
                    const now = this.clock.now(),
                        gap = this.options.hitRestartMs ?? 2000;
                    const informed =
                        (this.options.hitInfoAt?.() ?? -Infinity) >= (this.active.callStartedAt ?? Infinity) - 10000;
                    if (!informed && now - (this.lastRestartAt ?? -Infinity) >= gap) {
                        this.lastRestartAt = now;
                        this.diagnose({ event: 'hit_restart', step: this.active.steps });
                        this.stopCycle('hit');
                    }
                }
            } else this.arm(this.nextWakeAt);
        }
        return true;
    }

    // A real goal, not the wake notes resumeWork may prepend (held claim, all clear): backoff and failure
    // accounting must not treat a bot that only holds a claim as busy with work.
    hasGoal() {
        return Boolean((this.options.pendingGoal ?? this.options.resumeWork)?.());
    }

    requestStandby() {
        if (!this.options.resident) throw new Error('Standby requires resident mode');
        if (!this.active) throw new Error('Standby requires active cycle');
        if (this.proactiveJob) {
            this.proactiveFailures = this.hasGoal() ? 0 : Math.min(8, this.proactiveFailures + 1);
            this.proactiveJob = null;
        }
        this.standby = true;
        this.standbySince = this.clock.now();
        this.clearConditionTimer();
        this.standbyBaseline = this.options.resumeWork?.() ? this.readStandbyConditions() : null;
        this.standbyRetryOnStart = !this.standbyBaseline && typeof this.options.standbyConditions === 'function';
        this.handledDmId = Math.max(this.handledDmId, this.seenDmId);
        this.nextWakeAt = null;
        this.save();
        this.active.stop = 'standby';
    }

    resumeForPlayer() {
        if (!this.options.resident || !this.playerPaused) return false;
        this.playerPaused = false;
        this.save();
        return true;
    }

    stopForPlayer(lastDmId = 0) {
        if (!this.options.resident) return false;
        this.standby = true;
        this.playerPaused = true;
        this.clearConditionTimer();
        this.standbyBaseline = null;
        this.standbyRetryOnStart = false;
        this.proactiveJob = null;
        if (this.probeTimer !== null) this.clock.clearTimeout(this.probeTimer);
        this.probeTimer = null;
        this.handledDmId = Math.max(this.handledDmId, lastDmId);
        this.nextWakeAt = null;
        // Preserve newer player messages when the model interprets an earlier stop.
        const newer = event =>
            ['direct', 'chat'].includes(event?.kind) && Number.isSafeInteger(event.id) && event.id > lastDmId;
        for (const [key, event] of this.queue) if (!newer(event)) this.queue.delete(key);
        for (const event of this.active?.events ?? []) if (newer(event)) this.queue.set(`direct:${event.id}`, event);
        this.stopCycle('player_stop');
        try {
            this.save();
        } catch {
            this.diagnose({ event: 'player_stop_save_failed' });
        }
        if (this.timer !== null) this.clock.clearTimeout(this.timer);
        this.timer = null;
        return true;
    }

    requestWait(untilMs) {
        if (!Number.isFinite(untilMs)) throw new Error('Wait requires finite epoch milliseconds');
        if (!this.active) throw new Error('Wait requires active cycle');
        this.nextWakeAt = Math.min(
            Math.max(untilMs, this.clock.now() + this.options.minWakeMs),
            this.active.wakeAt ?? Infinity,
        );
        this.save();
        this.active.stop = 'wait';
        return this.nextWakeAt;
    }

    arm(at) {
        if (this.timer !== null) this.clock.clearTimeout(this.timer);
        this.timer = null;
        if (this.paused || this.closed || this.active || (this.options.resident && this.standby)) return;
        const delay = Math.min(2147483647, Math.max(0, at - this.clock.now()));
        this.timer = this.clock.setTimeout(() => {
            this.timer = null;
            if (this.paused || this.closed) return;
            if (at > this.clock.now()) {
                this.arm(at);
                return;
            }
            this.work = this.runCycle();
        }, delay);
    }

    setThinking(level) {
        if (!level) return;
        try {
            this.session.setThinkingLevel?.(level);
        } catch {}
    }

    abortAgent() {
        try {
            void Promise.resolve(this.session.abort()).catch(() => {});
        } catch {}
    }

    stopCycle(reason) {
        if (!this.active) return;
        this.active.stop = reason;
        this.active.controller.abort();
        this.abortAgent();
    }

    async runCycle() {
        if (this.active || this.paused || this.closed) return;
        const cycle = {
            controller: new AbortController(),
            events: [...this.queue.values()],
            steps: 0,
            tools: 0,
            stop: null,
            failed: false,
            startedAt: this.clock.now(),
            observations: 0,
            observationMs: 0,
        };
        for (const event of cycle.events)
            if (['direct', 'chat'].includes(event?.kind) && Number.isSafeInteger(event.id))
                this.seenDmId = Math.max(this.seenDmId, event.id);
        this.queue.clear();
        this.active = cycle;
        this.nextWakeAt = null;
        const deadline = this.clock.setTimeout(() => {
            if (this.options.resident && cycle.inTool) cycle.budgetExpired = true;
            else this.stopCycle('budget');
        }, this.options.maxWallMs);
        const resume = this.resume;
        if (resume && this.options.resumeThinkingLevel) this.setThinking(this.options.resumeThinkingLevel);
        try {
            const headline = this.options.turnHeadline?.();
            await this.session.prompt(
                (resume ? `${resume}\n\n` : '') +
                    (headline ? `${headline}\n\n` : '') +
                    (this.options.continuous
                        ? `Next turn.${cycle.events.length ? `\nEvents since your last turn:\n${JSON.stringify(cycle.events)}` : ''}\nUse the current observation.`
                        : `Wake events:\n${JSON.stringify(cycle.events)}\nUse the current observation.`),
                { expandPromptTemplates: false },
            );
            await this.session.waitForIdle();
            const budgetLeftMs = cycle.startedAt + this.options.maxWallMs - this.clock.now();
            if (
                cycle.failed &&
                !cycle.stop &&
                !cycle.imagesDisabled &&
                isImageRejection(cycle.lastErrorMessage) &&
                (cycle.controller.signal.aborted || budgetLeftMs < 10000)
            ) {
                this.diagnose({
                    event: 'image_400_no_retry',
                    reason: cycle.controller.signal.aborted ? 'cycle aborted' : 'under 10 s of cycle budget left',
                    budgetLeftMs,
                });
            } else if (
                cycle.failed &&
                !cycle.stop &&
                !cycle.imagesDisabled &&
                isImageRejection(cycle.lastErrorMessage)
            ) {
                const messages = this.session.agent.state.messages;
                const last = messages.at(-1);
                if (last?.role === 'assistant' && last.stopReason === 'error') {
                    this.session.agent.state.messages = messages.slice(0, -1);
                    cycle.imagesDisabled = true;
                    cycle.failed = false;
                    cycle.firstError = cycle.error;
                    cycle.error = undefined;
                    cycle.imageRetries = 1;
                    this.diagnose({
                        event: 'image_400_retry',
                        step: cycle.steps,
                        action: 'retry same turn once without images',
                    });
                    await this.session.agent.continue();
                    await this.session.waitForIdle();
                }
            }
        } catch (error) {
            if (!cycle.stop) {
                cycle.failed = true;
                cycle.error = safeErrorMetadata(error);
                cycle.errorMessage = redactPayloads(String(error?.message ?? error)).slice(0, 600);
                this.diagnose({ event: 'cycle_error', step: cycle.steps, errorMessage: cycle.errorMessage });
                this.reportModelError(cycle.errorMessage);
            }
        } finally {
            this.clock.clearTimeout(deadline);
            if (resume && cycle.tools > 0) this.resume = '';
            if (resume && this.options.resumeThinkingLevel && !this.resume)
                this.setThinking(this.options.thinkingLevel);
            this.active = null;
            if (cycle.failed) {
                this.failures++;
                this.nextWakeAt =
                    this.clock.now() +
                    Math.max(
                        this.options.minWakeMs,
                        Math.min(this.options.maxBackoffMs, this.options.idleMs * 2 ** Math.min(this.failures - 1, 20)),
                    );
            } else if (cycle.stop === 'budget') {
                this.failures = 0;
                this.nextWakeAt = this.clock.now() + this.options.minWakeMs;
            } else {
                this.failures = 0;
                this.nextWakeAt ??=
                    this.options.resident && this.standby
                        ? null
                        : this.options.continuous
                          ? this.clock.now()
                          : this.clock.now() + Math.max(this.options.idleMs, this.options.minWakeMs);
            }
            if (this.options.resident && this.playerPaused) {
                // Still paused: drop autonomous wakes, but player messages that arrived during the turn get
                // their own turn, and a failed reply keeps its retry instead of falling silent.
                for (const [key, event] of this.queue)
                    if (!['direct', 'chat'].includes(event?.kind)) this.queue.delete(key);
                if (!this.queue.size && !cycle.failed) {
                    this.standby = true;
                    this.nextWakeAt = null;
                }
            }
            if (this.options.resident && this.standby && this.queue.size) {
                // A new assignment arrived while the previous turn was entering standby.
                this.standby = false;
                this.nextWakeAt = this.clock.now();
            }
            const idleOnly =
                cycle.stop === 'wait' &&
                !cycle.failed &&
                !cycle.events.length &&
                (cycle.toolNames ?? []).includes('wait') &&
                cycle.toolNames.every(n => IDLE_TOOLS.has(n));
            if (idleOnly && !this.hasGoal() && this.options.idleBackoffMaxMs > 0 && Number.isFinite(this.nextWakeAt)) {
                this.idleStreak = (this.idleStreak ?? 0) + 1;
                const now = this.clock.now();
                const requested = Math.max(0, this.nextWakeAt - now);
                this.idleWaitUntil = this.nextWakeAt;
                if (this.idleStreak > 1)
                    this.nextWakeAt =
                        now +
                        Math.max(
                            requested,
                            Math.min(
                                this.options.idleBackoffMaxMs,
                                Math.max(requested, 15000) * 2 ** Math.min(this.idleStreak - 1, 6),
                            ),
                        );
            } else if (!cycle.failed) {
                this.idleStreak = 0;
                this.idleWaitUntil = null;
            }
            if (
                this.options.resident &&
                this.proactiveJob &&
                !this.queue.size &&
                cycle.stop !== 'interrupt' &&
                cycle.stop !== 'player_stop'
            ) {
                // A check-in either produced a goal to keep working, or backs off before the next one.
                this.proactiveJob = null;
                if (this.hasGoal()) this.proactiveFailures = 0;
                else {
                    this.proactiveFailures = Math.min(8, this.proactiveFailures + 1);
                    this.standby = true;
                    this.nextWakeAt = null;
                }
            }
            try {
                this.save();
            } catch {
                this.paused = true;
            }
            if (!this.paused && !this.closed) {
                if (this.options.resident && this.standby && !this.playerPaused) {
                    if (this.options.resumeWork?.()) this.scheduleConditionCheck();
                    else this.probeProactive(true);
                } else this.arm(this.nextWakeAt);
            }
            metric(this.options.cycleTelemetry, {
                status: cycle.stop ?? (cycle.failed ? 'error' : 'complete'),
                ...(this.idleStreak ? { idleStreak: this.idleStreak } : {}),
                steps: cycle.steps,
                toolCalls: cycle.tools,
                observations: cycle.observations,
                observationMs: cycle.observationMs,
                timeMs: this.clock.now() - cycle.startedAt,
                nextWakeAt: !this.paused && !this.closed && Number.isFinite(this.nextWakeAt) ? this.nextWakeAt : null,
                ...cycle.error,
                ...(cycle.failed
                    ? {
                          errorMessage:
                              cycle.errorMessage ?? redactPayloads(String(cycle.lastErrorMessage ?? '')).slice(0, 600),
                      }
                    : {}),
                ...(cycle.imageRetries
                    ? { imageRetry: cycle.failed ? 'failed' : 'recovered', firstError: cycle.firstError }
                    : {}),
            });
        }
    }

    tryQuiesce() {
        if (
            this.active ||
            this.paused ||
            this.closed ||
            this.session.isIdle !== true ||
            !Number.isFinite(this.nextWakeAt)
        )
            return null;
        this.paused = true;
        this.closed = true;
        this.clearConditionTimer();
        if (this.timer !== null) this.clock.clearTimeout(this.timer);
        this.timer = null;
        this.save();
        return this.nextWakeAt;
    }

    async idle() {
        await this.work;
    }

    async cancel() {
        this.paused = true;
        if (this.timer !== null) this.clock.clearTimeout(this.timer);
        if (this.probeTimer !== null) this.clock.clearTimeout(this.probeTimer);
        this.clearConditionTimer();
        this.probeTimer = null;
        this.timer = null;
        this.queue.clear();
        this.nextWakeAt = null;
        this.stopCycle('cancel');
        await this.idle();
    }

    async close() {
        this.closed = true;
        await this.cancel();
        this.unsubscribe?.();
        this.session.dispose();
    }
}
