import { navigationHistory, recordNavigation, terrainSurvey } from './terrain.js';
import { abortError, failureCode, failureFacts, withFailureCode } from './failures.js';
import { CHEST_MS, CRAFT_MS, GATHER_MS, PLACE_LINE_MS, PLACE_MS, SMELT_MS, requireFunction } from './runtime.js';
import { integer, object, result, validate } from './schema.js';

// Long tools with their own time limits: their runner deadline is never shortened by timeout_ms.
const SELF_LIMITED = new Set(['mine_tunnel', 'light_area', 'guard', 'break_area']);

export function createCore(ctx) {
    const { bot, goToHint, perception, runner, skills, tools } = ctx;
    const leaveBed = async active => {
        let woke = false;
        const done = new Promise(r => {
            const t = setTimeout(r, 3000);
            active.once?.('wake', () => {
                woke = true;
                clearTimeout(t);
                r();
            });
        });
        const stopSleeping = active.registry?.version?.['>=']?.('1.21.6') ? 0 : 2;
        active._client.write('entity_action', { entityId: active.entity.id, actionId: stopSleeping, jumpBoost: 0 });
        await done;
        if (!woke) active.isSleeping = false;
    };
    const add = (toolName, description, properties, fn, { body = false, required } = {}) => {
        const parameters = object(properties, required);
        if (body) parameters.properties.timeout_ms = integer(1, 120000);
        tools.push({
            name: toolName,
            label: toolName.replaceAll('_', ' '),
            description,
            parameters,
            async execute(_id, args, signal) {
                let code = 'validation';
                try {
                    validate(parameters, args);
                    code = 'unknown';
                    if (signal?.aborted) throw abortError('Tool cancelled');
                    const invoke = async context => {
                        if (body) context.bot.output = '';
                        let leftBed = false;
                        if (body && toolName !== 'sleep' && toolName !== 'wake' && bot.isSleeping) {
                            await leaveBed(bot);
                            leftBed = true;
                        }
                        const value = await fn(args, context);
                        if (value === false) {
                            const missingItem =
                                ['place_block', 'place'].includes(toolName) &&
                                /^Don't have any [a-z0-9_]+ to place\.\n$/.test(context.bot.output);
                            throw withFailureCode(
                                new Error(context.bot.output || 'Action failed; inspect the world before retrying.'),
                                missingItem ? 'missing_item' : 'action_failed',
                            );
                        }
                        return body
                            ? {
                                  completed: true,
                                  result: value ?? null,
                                  log: context.bot.output,
                                  ...(leftBed ? { leftBed: 'You were in bed; got up first.' } : {}),
                              }
                            : value;
                    };
                    const hits = [];
                    const onHit = ev => hits.push(ev);
                    if (body) bot.on?.('pi_hit', onHit);
                    let value;
                    try {
                        value = body
                            ? await runner.run(toolName, invoke, {
                                  signal,
                                  // Tools that stop themselves within their own budget keep it: a model-supplied
                                  // timeout_ms (at most 120 s) would cut them off mid-run and lose their result.
                                  timeoutMs:
                                      (SELF_LIMITED.has(toolName) ? undefined : args.timeout_ms) ??
                                      {
                                          go_to: 90000,
                                          place: PLACE_MS,
                                          // Each cell may walk or scaffold: scale the budget with the line length.
                                          place_line: Math.min(
                                              300000,
                                              Math.max(PLACE_LINE_MS, Math.abs(args.count ?? 0) * 5000),
                                          ),
                                          // break_area works through up to AREA_MAX blocks in its own ~3 minute loop.
                                          break_area: 200000,
                                          // mine_tunnel and light_area stop themselves at ~4 and ~3 minutes.
                                          mine_tunnel: (args.rounds ?? 1) > 1 ? 600000 : 300000,
                                          light_area: 230000,
                                          guard: Math.min(630000, (args.minutes ?? 5) * 60000 + 30000),
                                          break_block: 60000,
                                          harvest_wheat: 60000,
                                          lead_animal: (args.seconds ?? 120) * 1000 + 10000,
                                          interact_entity: 45000,
                                          gather: GATHER_MS,
                                          return_to_surface: 120000,
                                          flee: 65000,
                                          attack: Math.min(65000, (args.seconds ?? 20) * 1000 + 5000),
                                          door: 30000,
                                          go_through_door: 45000,
                                          craft: CRAFT_MS,
                                          smelt: SMELT_MS,
                                          deposit: CHEST_MS,
                                          withdraw: CHEST_MS,
                                      }[toolName],
                              })
                            : await invoke({ bot, signal });
                    } finally {
                        if (body) bot.off?.('pi_hit', onHit);
                    }
                    if (bot.listenerCount?.('dashboard_evidence'))
                        bot.emit('dashboard_evidence', {
                            tool: toolName,
                            args,
                            success: true,
                            value: value?.result ?? value,
                        });
                    if (toolName === 'go_to')
                        recordNavigation(bot, {
                            target: args,
                            stoppedAt: value?.result?.stoppedAt,
                            outcome: 'reached',
                        });
                    if (hits.length && value && typeof value === 'object' && value.completed) {
                        value.hitsDuring = hits.map(h => ({
                            by: h.by,
                            ...(h.id != null ? { id: h.id } : {}),
                            ...(h.distance != null ? { distance: h.distance } : {}),
                            health: h.health,
                        }));
                        value.healthNow = Math.round(bot.health ?? 0);
                    }
                    if (value?.state && 'frame' in value) {
                        const output = result(value.state);
                        if (value.frame)
                            output.content.push({
                                type: 'image',
                                data: value.frame.data,
                                mimeType: value.frame.mimeType,
                            });
                        return output;
                    }
                    return result(value);
                } catch (error) {
                    if (code !== 'validation') {
                        code = failureCode(error, signal);
                        const reach = { inspect_block: 8, place: 64, break_block: 64, interact_block: 4.5 }[toolName];
                        if (
                            code === 'unknown' &&
                            reach &&
                            String(error.message).startsWith(
                                `Block at ${args.x}, ${args.y}, ${args.z} is not visible within ${reach} blocks.`,
                            )
                        ) {
                            code = 'not_visible_or_range';
                        }
                    }
                    let facts = failureFacts.get(error);
                    if (toolName === 'go_to' && code === 'timeout') {
                        try {
                            const p = bot.entity.position,
                                d = Math.round(Math.hypot(p.x - args.x, p.y - args.y, p.z - args.z));
                            const here = `${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}`;
                            const hint = goToHint(bot, args);
                            error = new Error(
                                `go_to ran out of time; you stopped at ${here}, ${d} blocks from ${args.x},${args.y},${args.z}. ${hint ?? 'Progress is kept: call go_to again to continue, or pick a closer waypoint.'}`,
                            );
                            facts = {
                                stoppedAt: { x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z) },
                                distanceToTarget: d,
                            };
                        } catch {}
                    }
                    if (code !== 'validation' && bot.listenerCount?.('dashboard_evidence'))
                        bot.emit('dashboard_evidence', { tool: toolName, args, success: false, code, value: facts });
                    if (toolName === 'go_to' && code !== 'validation') {
                        recordNavigation(bot, { target: args, outcome: code });
                        facts = {
                            ...facts,
                            terrain: terrainSurvey(bot, perception),
                            recentNavigation: navigationHistory(bot),
                        };
                    }
                    return withFailureCode(
                        {
                            ...result({
                                error: String(error.message),
                                cancelled: error.name === 'AbortError',
                                ...(facts ? { code, facts } : {}),
                            }),
                            isError: true,
                        },
                        code,
                    );
                }
            },
        });
    };
    const call =
        (method, args) =>
        (_a, { bot: active }) =>
            requireFunction(skills, method)(active, ...args(_a));
    const body = { body: true };
    const blockAt = (active, a, reach = 4.5) => {
        const pos = active.entity.position.offset(
            a.x - active.entity.position.x,
            a.y - active.entity.position.y,
            a.z - active.entity.position.z,
        );
        const block = active.blockAt(pos);
        if (!requireFunction(perception, 'isBlockVisible')(active, block, reach))
            throw withFailureCode(new Error('Block is not currently visible and in reach.'), 'not_visible_or_range');
        return block;
    };
    return { add, blockAt, body, call, leaveBed };
}
