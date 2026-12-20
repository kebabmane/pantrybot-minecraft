import { createDashboard } from './model/dashboard.js';
import { installRespawn } from './body/respawn.js';
import { once } from 'node:events';
import { installOxygenIsolation } from './body/oxygen.js';
import { installDamageTypes, causeLabel, formatHitAlert } from './body/hurt-cause.js';
import { installDifficulty, currentDifficulty } from './body/difficulty.js';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { initBot } from './body/bot.js';
import * as skills from './skills/skills.js';
import * as survival from './skills/survival.js';
import * as perception from './skills/perception.js';
import * as world from './skills/world.js';
import { guardPlayerChat } from './body/chat-guard.js';
import { MailboxStore } from './comms/mailbox-store.js';
import { createVoiceInterface } from './comms/voice.js';
import { renderPlan } from './comms/plan.js';
import {
    createGameTools,
    createObservation,
    createActionRunner,
    installSkillCompatibility,
    KEEP_MOVING_TOOLS,
    interruptsOnHit,
} from './tools/game-tools.js';
import { AWARE_RANGE, createThreatMemory, surroundings } from './tools/game/observation.js';
import { createProgressWatch } from './model/progress-watch.js';
import { createWorkspaceTools } from './tools/workspace-tools.js';
import { createDirectoryTools } from './tools/directory-tools.js';
import { createShellTools } from './tools/shell-tools.js';
import { loadToolsModule } from './tools/extra-tools.js';
import { createSharedExecTool } from './tools/shared-exec.js';
import { createE2bBackend, createLocalBackend } from './sandbox/shell-sandbox.js';
import { createDockerBackend } from './sandbox/docker.js';
import { createMinecraftSession } from './model/session.js';
import { createActionPlanTool } from './model/action-plan.js';
import { createExperienceMemory } from './model/experience-memory.js';
import { createWheatHarvestTool } from './model/approved-wheat.js';
import { createLeadAnimalTool } from './model/animals.js';
import { createReflexes } from './model/reflexes.js';
import { createRecipeBook, createRecipeTools } from './model/recipes.js';
import { createBoard, createBoardTool } from './model/board.js';
import { createHouseholdView } from './model/household.js';
import {
    createWorkMemory,
    createWorkJournalTool,
    helperCheckIn,
    sampleApprovedWheat,
    standbySurvivalConditions,
    createWorkAssignmentTool,
} from './model/work-memory.js';
import { createMoments } from './vision/moments.js';
import {
    classifyResidentMessage,
    recoverResidentDMs,
    createPendingPlayerStop,
    guardUnheardPlayerMessages,
    createPeerGate,
    chatPeer,
    createChatBudget,
} from './resident-policy.js';
import { paceBot } from './body/tickpace.js';
import { installMovementDiagnostics } from './body/movement-diagnostics.js';
import { installDamageWake } from './body/damage.js';
import { buildSystemPrompt } from './prompt.js';
import { setSettings } from './skills/settings.js';
import {
    validateAgentConfig,
    safeError,
    runtimeStatus,
    isRefusedLateMutation,
    installShutdownDeadline,
} from './lifecycle.js';
import { EXIT, kickText, isFatalKick, connectionMessage, activityLine } from './startup.js';

const EXIT_FOR = {
    startup_error: EXIT.error,
    unsafe_action: EXIT.error,
    uncaught_error: EXIT.error,
    unhandled_error: EXIT.error,
    checkpoint_error: EXIT.error,
    model_error: EXIT.error,
    connection_failed: EXIT.error,
    kicked: EXIT.reconnect,
    disconnected: EXIT.reconnect,
    kicked_fatal: EXIT.fatalKick,
};

const atom = (file, value) => {
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
    renameSync(tmp, file);
};

// Tools usable while a player stop is in effect: conversation, observation and accepting new work.
const PAUSED_TOOLS = new Set([
    'manage_work',
    'record_work',
    'publish_status',
    'standby',
    'observe_world',
    'inventory',
    'look',
    'inspect_block',
    'read_chat',
    'read_dms',
    'send_dm',
    'post_chat',
    'message_status',
    'read_plan',
    'session_history',
]);

// Family rails stay in code: never fight players or pets. Everything else is the bot's call.
const PETS = new Set(['wolf', 'cat', 'parrot', 'horse', 'donkey', 'mule', 'llama', 'trader_llama', 'camel']);
// A sword sweep also hits creatures within about a block of the target.
const SWEEP_RADIUS = 2;
export function protectedEntity(entity) {
    if (!entity) return null;
    if (entity.type === 'player' || entity.username) return 'that is a player';
    if (PETS.has(entity.name)) return `${entity.name} may be someone's pet`;
    return null;
}

export function residentAttackRefusal(bot, target) {
    const reason = protectedEntity(target);
    if (reason) return reason;
    if (bot.heldItem?.name?.endsWith('_sword') && target?.position) {
        for (const entity of Object.values(bot.entities ?? {})) {
            if (entity === bot.entity || entity === target || entity.isValid === false) continue;
            if (protectedEntity(entity) && entity.position?.distanceTo(target.position) <= SWEEP_RADIUS)
                return 'a player or pet is right next to the target and a sword sweep would hit it; equip an axe (or empty your hand) and attack again';
        }
    }
    return null;
}

// Passive client tab-list observation, not an authoritative server occupancy query.
// Never record names, UUIDs or chat. Until player_info arrives, zero is unknown.
export function installPresenceAudit(bot, selfName, record, { heartbeatMs = 60000, settleMs = 3000, peers = [] } = {}) {
    const bots = new Set([selfName, ...peers].map(n => n.toLowerCase()));
    let seenInfo = false,
        spawned = false,
        closed = false,
        settle,
        pulse,
        pending;
    const emit = () => {
        if (closed) return;
        try {
            const players = bot.players;
            const known = seenInfo && spawned && players && typeof players === 'object';
            record('presence', {
                source: 'client_tab_list',
                state: known ? 'observed' : 'unknown',
                humans: known
                    ? Object.keys(players).filter(
                          player => !bots.has(player.toLowerCase()) && players[player]?.listed !== false,
                      ).length
                    : null,
            });
        } catch {
            // Instrumentation must not interrupt the agent.
        }
    };
    const changed = () => {
        if (closed || !spawned) return;
        clearTimeout(pending);
        pending = setTimeout(emit, 500);
        pending.unref?.();
    };
    bot._client.on('player_info', packet => {
        // A latency/listed update alone does not establish an initial tab-list snapshot.
        if (packet?.action?.add_player === true || packet?.action === 'add_player') seenInfo = true;
        changed();
    });
    bot.on('spawn', () => {
        spawned = true;
        emit();
        settle = setTimeout(emit, settleMs);
        settle.unref?.();
    });
    bot.on('playerJoined', changed);
    bot.on('playerLeft', changed);
    bot.on('playerUpdated', changed);
    pulse = setInterval(emit, heartbeatMs);
    pulse.unref?.();
    bot.once('end', () => {
        closed = true;
        clearTimeout(settle);
        clearTimeout(pending);
        clearInterval(pulse);
        try {
            record('presence', {
                source: 'client_tab_list',
                state: 'unknown',
                humans: null,
            });
        } catch {
            /* passive */
        }
    });
    emit();
}

export function createExperienceAudit({ root, resident, enabled = process.env.AGENT_EXPERIENCE_SHADOW }) {
    if (resident !== true || enabled !== '1') return () => {};
    const memory = createExperienceMemory({
        file: path.join(root, 'experience-memory.json'),
        enabled: true,
        mode: 'shadow',
    });
    return event => memory.record(event);
}

export function restrictTools(tools, allowed) {
    const known = new Set(tools.map(tool => tool.name));
    if (
        !Array.isArray(allowed) ||
        !allowed.length ||
        new Set(allowed).size !== allowed.length ||
        allowed.some(name => typeof name !== 'string' || !known.has(name))
    ) {
        throw new Error('Invalid tool allowlist');
    }
    return tools.filter(tool => allowed.includes(tool.name));
}

export async function startAgent(settings, options = {}) {
    setSettings({ ...settings });
    const c = validateAgentConfig(settings),
        profile = settings.profile,
        name = profile.name;
    let shellTools = [],
        runShell = null;
    const root = c.stateRoot;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (existsSync(path.join(root, 'retired.json')))
        throw new Error(
            `Agent ${name} died with respawn disabled; delete ${path.join(root, 'retired.json')} to bring it back`,
        );
    const model = options.model ?? {};
    const apiKey = options.apiKey;
    const withImages = options.vision === true;
    const tickRate = Number(options.tickRate ?? 20);
    const telemetryPath = path.join(root, 'telemetry.jsonl');
    const experienceAudit = createExperienceAudit({
        root,
        resident: options.resident,
    });
    const record = (event, fields = {}) => {
        const row = {
            time: new Date().toISOString(),
            agent: name,
            event,
            ...fields,
        };
        experienceAudit(row);
        appendFileSync(telemetryPath, JSON.stringify(row) + '\n', { mode: 0o600 });
    };
    let runner,
        camera,
        moments,
        dashboard,
        mailbox,
        voice,
        reflexes,
        recipeBook,
        board,
        reflexTools = new Map(),
        closing = false,
        status = 'starting';
    const timers = [],
        peers = [...(Array.isArray(profile.peers) ? profile.peers : [])];
    const team = profile.team === true;
    const resident = options.resident === true;
    const workMemory = resident ? createWorkMemory(path.join(root, 'work-memory.json')) : null;
    // Long stretches without real work: ask the bot to rethink, then to tell the family (see progress-watch.js).
    const progress = resident ? createProgressWatch() : null;
    // Family members already asked for help during the current stall.
    const stuckTold = new Set();
    const threatMemory = createThreatMemory();
    // The bot's own latest dashboard note, quoted back to it when it has stalled.
    const lastStatusNote = () => {
        try {
            const note = JSON.parse(readFileSync(path.join(root, 'dashboard.json'), 'utf8'))?.note;
            return note && typeof note.summary === 'string' ? { summary: note.summary, state: note.state } : null;
        } catch {
            return null;
        }
    };
    const progressNote = () => {
        try {
            return progress?.checkIn(lastStatusNote()) ?? null;
        } catch {
            return null;
        }
    };
    // On the hourly rethink of a stalled bot, going idle is refused once (by day), so the model has to reason about
    // the blocker instead of repeating its last answer. Sleeping through the night stays allowed.
    let heldWindow = null;
    const holdIdle = kind => {
        try {
            const key = progress?.rethinkWindow();
            if (!key || key === heldWindow) return null;
            const t = bot?.time?.timeOfDay;
            if (Number.isFinite(t) && t >= 12542 && t <= 23460) return null;
            heldWindow = key;
            record('idle_held', { kind, idleHours: Math.round(progress.idleMs() / 360000) / 10 });
            return `Not now: this is your hourly rethink and you have done almost nothing for ${Math.round(progress.idleMs() / 360000) / 10} h. Do not ${kind}: work out what exactly stops you and the first concrete step that could remove it (better gear, materials, another route, another job, help from the other bots), and take that step; or send_dm the family what help you need. Going idle is allowed again after this turn.`;
        } catch {
            return null;
        }
    };
    const proactive = resident && options.proactive === true;
    // Directed, non-stop player messages that manage_work may cite as the source of a goal or resume.
    const playerRequests = new Map();
    const notePlayerRequest = (id, sender) => {
        if (!resident || !Number.isSafeInteger(id) || id <= 0) return;
        const fresh = !playerRequests.has(id);
        playerRequests.set(id, { sender });
        // Hear every directed message promptly; the model interprets its meaning.
        if (fresh && actionRunner.status.active)
            actionRunner.interrupt('Directed player message: interpret before continuing');
        while (playerRequests.size > 64) playerRequests.delete(playerRequests.keys().next().value);
    };
    checkpoint();
    const bot = initBot(name);
    if (options.resident === true) installPresenceAudit(bot, name, record, { peers });
    bot.pi_no_flight = options.allowFlight !== true;
    const pacer = paceBot(bot, { tickRate, emit: (e, f) => record(e, f) });
    installMovementDiagnostics(bot, ({ event, ...fields }) => record(event, fields));
    installOxygenIsolation(bot);
    installDamageTypes(bot);
    installDifficulty(bot);
    {
        const INTERACTIVE =
            /bed$|chest|door|gate|button|lever|furnace|crafting_table|anvil|barrel|shulker|hopper|dispenser|dropper|enchanting|smoker|loom|stonecutter|grindstone|cartography|smithing|note_block|repeater|comparator|bell|lectern|cake|beacon|brewing/;
        const wrap = () => {
            if (typeof bot.placeBlock !== 'function' || bot.placeBlock.sneakWrapped) return;
            const origPlace = bot.placeBlock.bind(bot);
            const wrapped = async (ref, face, ...rest) => {
                if (!INTERACTIVE.test(ref?.name ?? '')) return origPlace(ref, face, ...rest);
                const was = bot.getControlState('sneak');
                bot.setControlState('sneak', true);
                await new Promise(r => setTimeout(r, 120));
                try {
                    return await origPlace(ref, face, ...rest);
                } finally {
                    if (!was) bot.setControlState('sneak', false);
                }
            };
            wrapped.sneakWrapped = true;
            bot.placeBlock = wrapped;
        };
        wrap();
        bot.once('login', wrap);
        bot.once('spawn', wrap);
    }
    guardPlayerChat(bot._client);
    const actionRunner = createActionRunner(bot, {
        settleTimeoutMs: 8000,
        onFatal: () => void finish('unsafe_action'),
    });
    function checkpoint() {
        atom(path.join(root, 'status.json'), {
            agent: name,
            status,
            objective: profile.objective,
            updatedAt: new Date().toISOString(),
        });
    }
    async function finish(reason, { retired = false, message, exitCode } = {}) {
        if (closing) return;
        closing = true;
        status = reason;
        if (retired)
            atom(path.join(root, 'retired.json'), {
                at: new Date().toISOString(),
                reason,
            });
        record('stopping', {
            reason,
            ...(message ? { message: String(message).slice(0, 500) } : {}),
        });
        options.onStop?.(reason, message);
        timers.forEach(clearTimeout);
        reflexes?.stop();
        const intendedExitCode = exitCode ?? EXIT_FOR[reason] ?? EXIT.ok;
        const hardStop = installShutdownDeadline(intendedExitCode);
        try {
            await voice?.close();
            await actionRunner.stop();
            await runner?.close();
            dashboard?.close();
            await camera?.close();
            await moments?.close();
            pacer.close();
            for (const t of shellTools) await t.close?.();
        } catch {
            record('cleanup_error');
        }
        try {
            checkpoint();
            mailbox?.close();
            board?.close();
            bot.quit('Agent stopped');
        } finally {
            clearTimeout(hardStop);
            process.exit(intendedExitCode);
        }
    }
    const receive = (source, text, kind = 'chat') => {
        if (closing || String(source).toLowerCase() === name.toLowerCase() || typeof text !== 'string' || !text.trim())
            return;
        const bounded = text.slice(0, 2000);
        const request = resident
            ? classifyResidentMessage({
                  botName: name,
                  from: source,
                  text: bounded,
                  kind,
                  peers,
              })
            : null;
        // Another household bot is never family: its whispers are capped notes, never stops, jobs or interrupts.
        if (request === 'peer') {
            notePeer(source, bounded);
            return;
        }
        if (kind === 'chat') mailbox?.receiveChat(source, bounded);
        let id;
        if (kind === 'direct' || (resident && request)) {
            // Addressed public work/stop requests share the durable job inbox.
            id = mailbox?.receiveDM(source, bounded);
            if (id) seenDmId = Math.max(seenDmId, id);
            if ((!resident && kind === 'direct') || (resident && request === 'assignment'))
                notifyMessage(source, bounded, id);
        }
        if (resident && request === 'stop') {
            pauseForPlayer(seenDmId);
            record('player_stop', { source });
            return { stopped: true };
        }
        if (resident && request === 'assignment') notePlayerRequest(id, source);
        if (!resident || request === 'assignment')
            runner?.enqueue(
                {
                    source,
                    kind,
                    text: bounded,
                    ...(id ? { id } : {}),
                },
                {
                    key: resident && id ? `direct:${id}` : `${kind}:${source}`,
                    urgent: resident || kind === 'direct',
                    interrupt: !resident,
                },
            );
    };
    const peerGate = createPeerGate({ peers, record });
    const peerSet = peerGate.names;
    const notePeer = peerGate.note;
    const peerAlert = peerGate.alert;
    const PEER_WAKE_DELAY_MS = 10000,
        PEER_WAKE_GAP_MS = 120000;
    const householdView =
        resident && peers.length
            ? createHouseholdView({ stateDir: path.dirname(root), self: name, peers, roles: profile.household ?? {} })
            : null;
    // A claimed board job must not sit in standby for the full recheck: others are waiting on it.
    const heldClaim = () => {
        try {
            const claim = board?.myClaims?.()?.[0];
            return claim
                ? `You hold board job #${claim.id} (${claim.title.slice(0, 80)}): work on it now, or release it on the board if you cannot.`
                : null;
        } catch {
            return null;
        }
    };
    const surroundingsNote = () => {
        try {
            return surroundings(bot, e => perception.isEntityVisible(bot, e, AWARE_RANGE), threatMemory);
        } catch {
            return null;
        }
    };
    // Sheltering far from home, or at home after a mob hurt it: once it has been quiet for five minutes in daylight,
    // say so plainly. At home only to a bot with work to go back to; an idle one is not woken for it.
    const allClearNote = goal => {
        try {
            const c = reflexes?.allClear?.();
            if (c?.atHome)
                return (goal === undefined ? workMemory?.resumeWork() : goal)
                    ? `All clear: no hostile mob within 24 blocks (seen or heard) and no damage for ${c.minutes} minutes, in daylight, since a mob hurt you. If you are sheltering from it, it is safe to go back to work.`
                    : null;
            return c
                ? `All clear: no hostile mob within 24 blocks and no damage for ${c.minutes} minutes, in daylight. You are ${c.distance} blocks from home (${c.home.x},${c.home.y},${c.home.z}). A mob does not wait outside a shelter that long; staying hidden only wastes the day. Open your shelter now and head home (return_to_surface if underground, then go_to home in stages), and eat and recover there.`
                : null;
        } catch {
            return null;
        }
    };
    const boardContext = () => {
        try {
            return `${board?.context() ?? ''}${householdView?.context() ?? ''}`;
        } catch (error) {
            record('board_error', safeError(error));
            return '';
        }
    };
    let seenDmId = 0;
    const pendingPlayerStop = createPendingPlayerStop();
    // Stop the body first: a failed memory write must never leave the bot working after a player stop.
    const haltForPlayer = lastDmId => {
        void actionRunner.stop().catch(error => record('player_stop_error', safeError(error)));
        try {
            if (runner) runner.stopForPlayer(lastDmId);
            else pendingPlayerStop.mark(lastDmId);
        } catch (error) {
            record('player_stop_error', safeError(error));
        }
        void moments?.capture('stop');
    };
    const pauseForPlayer = lastDmId => {
        haltForPlayer(lastDmId);
        try {
            workMemory.pause(lastDmId);
        } catch (error) {
            record('work_memory_error', safeError(error));
        }
    };
    const pendingMessages = [];
    const lastInterruptBy = new Map();
    const notifyMessage = (from, text, id) => {
        pendingMessages.push({
            from,
            ...(Number.isSafeInteger(id) ? { id } : {}),
            text: text.length > 200 ? `${text.slice(0, 200)}...` : text,
        });
        if (pendingMessages.length > 10) pendingMessages.shift();
        record('message_received', { from, chars: text.length });
        const active = actionRunner.status.active;
        const now = Date.now();
        if (!resident && active && now - (lastInterruptBy.get(from) ?? 0) > 15000) {
            lastInterruptBy.set(from, now);
            actionRunner.interrupt(`Interrupted: private message from ${from}`);
        }
    };
    const messageAlert = () => {
        if (!pendingMessages.length) return null;
        const lines = pendingMessages.splice(0).map(m => `${m.from}${m.id ? ` (messageId ${m.id})` : ''}: "${m.text}"`);
        return `NEW PRIVATE MESSAGE${lines.length > 1 ? 'S' : ''} (also in read_dms): ${lines.join(' | ')}. A player is waiting; respond with send_dm if it needs an answer${team ? '' : ' (players receive it as a whisper)'}, then carry on.`;
    };
    process.once('SIGINT', () => void finish('operator_stop'));
    process.once('SIGTERM', () => void finish('operator_stop'));
    process.once('uncaughtException', error => {
        record('uncaught_error', safeError(error));
        void finish('uncaught_error');
    });
    process.on('unhandledRejection', error => {
        if (isRefusedLateMutation(error)) {
            record('late_mutation_refused', safeError(error));
            return;
        }
        record('unhandled_error', safeError(error));
        void finish('unhandled_error');
    });
    const respawn = options.respawn !== false;
    let deathInfo = null,
        lastDeathMsg = '';
    bot.on('messagestr', m => {
        if (typeof m === 'string' && m.includes(name)) lastDeathMsg = m.slice(0, 200);
    });
    bot.on('death', () => {
        const p = bot.entity?.position;
        deathInfo = {
            at: new Date().toISOString(),
            pos: p ? `${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}` : '?',
            food: bot.food,
            action: String(actionRunner?.status?.active?.name ?? actionRunner?.status?.active ?? '').slice(0, 80),
            msg: lastDeathMsg,
        };
    });
    const appendDeathLog = async () => {
        const d = deathInfo ?? { at: new Date().toISOString(), pos: '?', msg: '' };
        const line = `- ${d.at}: died at ${d.pos}${d.msg ? ` ("${d.msg}")` : ''}${d.action ? `; was doing ${d.action}` : ''}${d.food !== undefined ? `; hunger ${d.food}/20` : ''}. Respawned at world spawn.`;
        record('death_log', { line });
        try {
            if (runShell)
                await runShell.execute('death_log', {
                    cmd: `cd ~ && [ -f death_log.md ] || printf '# Death log\\n\\n' > death_log.md; printf '%s\\n' ${JSON.stringify(line).replace(/'/g, '')} >> death_log.md`,
                    timeoutSec: 30,
                });
        } catch (e) {
            record('death_log_failed', { e: String(e?.message ?? e).slice(0, 200) });
        }
        return line;
    };
    if (respawn)
        installRespawn(bot, {
            allowed: () => !closing && Date.now() < c.deadline,
            stopBody: () => actionRunner.stop(),
            pauseSession: () => runner?.cancel(),
            resumeSession: () => {
                void appendDeathLog().then(line => {
                    runner?.start();
                    runner?.enqueue(
                        { kind: 'respawn', text: `You ${line.replace(/^- [^ ]+: /, '')}` },
                        { key: 'respawn', urgent: true },
                    );
                });
            },
            record: event => record(event),
            finish: reason => void finish(reason),
        });
    else bot.on('death', () => void finish('death', { retired: true }));
    let spawned = false,
        connectionError = null;
    const reconnecting = Number(options.attempt ?? 0) > 0;
    const failConnect = error =>
        void finish('connection_failed', {
            message: connectionMessage(error, settings.host, settings.port),
            exitCode: reconnecting ? EXIT.reconnect : EXIT.error,
        });
    bot.once('kicked', reason => {
        const text = kickText(reason);
        record('kicked', { reason: text.slice(0, 300) });
        void finish(isFatalKick(text) ? 'kicked_fatal' : 'kicked', {
            message: text,
        });
    });
    bot.once('end', reason => {
        if (closing) return;
        if (!spawned) {
            failConnect(
                connectionError ?? new Error(`server closed the connection during login (${reason ?? 'no reason'})`),
            );
            return;
        }
        void finish('disconnected', {
            message: String(reason ?? 'connection closed'),
        });
    });
    // At most one report per packet type per minute, so a burst cannot crowd other telemetry out of the log tail.
    const lastDropReport = new Map();
    bot.on('pi_late_mutation_dropped', event => {
        const key = String(event?.packet ?? 'unknown');
        const now = Date.now();
        if (now - (lastDropReport.get(key) ?? 0) < 60000) return;
        lastDropReport.set(key, now);
        record('late_mutation_dropped', { packet: key, stack: String(event?.stack ?? '').slice(0, 1500) });
    });
    bot.on('error', error => {
        connectionError = error;
        record('connection_error', {
            code: error?.code ?? null,
            message: String(error?.message ?? error).slice(0, 300),
        });
    });
    if (Number.isFinite(c.deadline))
        timers.push(setTimeout(() => void finish('deadline'), Math.min(c.deadline - Date.now(), 2 ** 31 - 1)));
    try {
        try {
            await once(bot, 'spawn', { signal: AbortSignal.timeout(60000) });
        } catch (error) {
            if (error?.name === 'AbortError')
                throw new Error(`Timed out after 60s waiting to spawn on ${settings.host}:${settings.port}`);
            if (error?.code) {
                failConnect(error);
                return;
            }
            throw error;
        }
        spawned = true;
        const wantMode = profile.gameMode === 'creative' ? 'creative' : 'survival';
        bot.pi_game_mode = wantMode;
        if (bot.game.gameMode !== wantMode)
            throw new Error(
                `The server put ${name} in ${bot.game.gameMode} mode but the agent expects ${wantMode}. Pass --game-mode ${bot.game.gameMode}, or run "/gamemode ${wantMode} ${name}" on the server (or set its default game mode).`,
            );
        installSkillCompatibility(bot);
        record('spawn', {
            position: bot.entity.position,
            gameMode: bot.game.gameMode,
        });
        mailbox = new MailboxStore(c.mailboxPath, name);
        if (resident && !team && process.env.PANTRY_VOICE_SOCKET) {
            voice = await createVoiceInterface({
                socketPath: process.env.PANTRY_VOICE_SOCKET,
                players: (process.env.PANTRY_VOICE_PLAYERS ?? '').split(',').filter(Boolean),
                receive,
                ready: () => Boolean(runner) && !closing,
            });
        }
        if (!team) {
            bot.on('chat', (from, text) => receive(from, text));
            bot.on('whisper', (from, text) => {
                voice?.noteWhisper(from);
                receive(from, text, 'direct');
            });
        } else
            timers.push(
                setInterval(() => {
                    if (closing || !mailbox) return;
                    try {
                        for (const m of mailbox.unreadPreview(20, resident ? 2000 : 200, resident ? seenDmId : 0))
                            if (m.id > seenDmId) {
                                seenDmId = m.id;
                                if (
                                    resident &&
                                    classifyResidentMessage({
                                        botName: name,
                                        from: m.sender,
                                        text: m.text,
                                        kind: 'direct',
                                    }) === 'stop'
                                ) {
                                    pauseForPlayer(m.id);
                                    continue;
                                }
                                if (resident) notePlayerRequest(m.id, m.sender);
                                notifyMessage(m.sender, m.text, m.id);
                                runner?.enqueue(
                                    {
                                        source: m.sender,
                                        kind: 'direct',
                                        text: m.text,
                                        id: m.id,
                                    },
                                    {
                                        key: resident ? `direct:${m.id}` : `direct:${m.sender}`,
                                        urgent: true,
                                        interrupt: !resident,
                                    },
                                );
                            }
                    } catch (error) {
                        record('mailbox_poll_error', {
                            message: String(error?.message ?? error).slice(0, 200),
                        });
                    }
                }, 2000),
            );
        let lowOxygen = false;
        installDamageWake(bot, () => runner, actionRunner);
        if (resident) {
            // Tell a returning player about own-initiative work once; ignore the tab list sent on (re)spawn.
            let welcomeAfter = Date.now() + 30000;
            bot.on('spawn', () => (welcomeAfter = Date.now() + 30000));
            bot.on('playerJoined', player => {
                const who = player?.username;
                if (!runner || Date.now() < welcomeAfter || !who || who.toLowerCase() === name.toLowerCase()) return;
                if (peerSet.has(who.toLowerCase())) return;
                // A paused bot stays quiet until a player speaks to it; the summary waits for a later login.
                if (workMemory.isPaused || runner.playerPaused) return;
                let done;
                try {
                    done = workMemory.takeUnreported();
                } catch (error) {
                    record('work_memory_error', safeError(error));
                    return;
                }
                // A stalled bot asks for help even when it has nothing done to report.
                const stuck = progress?.alerting && !stuckTold.has(who.toLowerCase()) ? progress.status() : null;
                if (stuck) stuckTold.add(who.toLowerCase());
                else if (!progress?.alerting) stuckTold.clear();
                if (!done.length && !stuck) return;
                const ask = stuck
                    ? ` You have made almost no progress for ${stuck.hours} h: privately tell them what is blocking you and what help would unblock you.`
                    : '';
                const report = done.length
                    ? ` Privately tell them once, in a sentence or two, what you did while they were away, then carry on: ${done.join('; ')}`
                    : '';
                runner.enqueue(
                    {
                        kind: 'proactive',
                        text: `${who} just came online.${ask}${report}`.slice(0, 900),
                    },
                    { key: 'welcome', urgent: true, interrupt: false },
                );
            });
        }
        if (resident && typeof mailbox?.takeHeld === 'function')
            // Messages written while a family member was offline are whispered shortly after they log in.
            bot.on('playerJoined', player => {
                const who = player?.username;
                if (!who || who.toLowerCase() === name.toLowerCase() || peerSet.has(who.toLowerCase())) return;
                const later = setTimeout(async () => {
                    if (closing || !bot.players?.[who]) return;
                    try {
                        const held = mailbox.takeHeld(who);
                        for (const [i, m] of held.entries()) {
                            const mins = Math.round((Date.now() - m.createdAt) / 60000);
                            const ago = mins < 90 ? `${mins} min` : `${Math.round(mins / 60)} h`;
                            bot.whisper(who, `(${ago} ago) ${m.text}`.slice(0, 240));
                            if (i < held.length - 1) await new Promise(r => setTimeout(r, 1500));
                        }
                        if (held.length) record('held_dm_delivered', { to: who, count: held.length });
                    } catch (error) {
                        record('held_dm_error', safeError(error));
                    }
                }, 8000);
                later.unref?.();
            });
        const hurtLog = [];
        bot.on('death', () => {
            const fatal = hurtLog.at(-1);
            for (const ev of hurtLog) ev.shown = true;
            if (resident)
                try {
                    // A player's hit (often family play at home) does not make a place dangerous.
                    if (fatal?.kind !== 'player')
                        workMemory.recordDeath({ position: bot.entity?.position, by: fatal?.by });
                } catch (error) {
                    record('work_memory_error', safeError(error));
                }
            if (resident)
                try {
                    workMemory.resetTrail();
                } catch (error) {
                    record('work_memory_error', safeError(error));
                }
        });
        bot.on('spawn', () => {
            for (const ev of hurtLog) ev.shown = true;
        });
        bot.on('entityHurt', (entity, source) => {
            if (entity !== bot.entity) return;
            const p = bot.entity.position,
                s = source?.position;
            const cause = bot.pi_lastDamageType ?? null;
            bot.pi_lastDamageType = null;
            const ev = {
                cause,
                by: source ? (source.username ?? source.displayName ?? source.name ?? 'unknown') : causeLabel(cause),
                id: source?.id ?? null,
                kind: source?.type ?? null,
                shown: false,
                at: s ? { x: Math.round(s.x), y: Math.round(s.y), z: Math.round(s.z) } : null,
                offset:
                    s && p
                        ? {
                              dx: Math.round(s.x - p.x),
                              dy: Math.round(s.y - p.y),
                              dz: Math.round(s.z - p.z),
                              distance: Math.round(s.distanceTo(p) * 10) / 10,
                          }
                        : null,
            };
            hurtLog.push(ev);
            if (hurtLog.length > 40) hurtLog.shift();
            if (source) bot.pi_lastAttacker = source.id;
            record('hurt', {
                by: ev.by,
                cause,
                id: ev.id,
                kind: ev.kind,
                attackerPos: ev.at,
                offset: ev.offset,
                distance: ev.offset?.distance ?? null,
                health: bot.health,
            });
            const who = source
                ? `${ev.by} (entity id ${ev.id}${ev.at ? `, at ${ev.at.x},${ev.at.y},${ev.at.z}` : ''}${ev.offset ? `, ${ev.offset.distance} blocks away` : ''})`
                : ev.by;
            if (source)
                runner?.enqueue(
                    { kind: 'hit', by: ev.by, id: ev.id, at: ev.at, health: bot.health },
                    { key: 'hit', urgent: true, interrupt: false, restart: true },
                );
            const act = String(actionRunner.status.active ?? '');
            if (act === 'attack' || act === 'shoot') {
                if (!source && cause !== 'starve') bot.pi_attackStop = 'environment_damage';
                else if (source && source.id !== bot.pi_attackTargetId) bot.pi_attackStop = `hit_by_other: ${who}`;
            } else if (interruptsOnHit(act, Boolean(source)))
                actionRunner.interrupt(`Interrupted: you were hit by ${who}`);
            bot.emit('pi_hit', {
                by: ev.by,
                id: ev.id,
                distance: ev.offset?.distance ?? null,
                health: Math.round(bot.health),
            });
        });
        bot.on('pi_tool_result', (tool, result) => record('tool_result', { tool, result }));
        bot.on('breath', () => {
            const low = bot.oxygenLevel < 10;
            if (low && !lowOxygen)
                runner?.enqueue(
                    { kind: 'low_oxygen', oxygen: bot.oxygenLevel },
                    {
                        key: 'oxygen',
                        urgent: true,
                        interrupt:
                            Boolean(actionRunner.status.active) &&
                            !KEEP_MOVING_TOOLS.has(String(actionRunner.status.active)),
                    },
                );
            lowOxygen = low;
        });
        bot.on('diggingCompleted', block => {
            record('dig', { block: block.name, position: block.position });
            if (resident) workMemory.recordEvidence('dug', block.name, block.position);
        });
        bot.on('blockPlaced', (_old, block) => {
            record('place', { block: block.name, position: block.position });
            if (resident) workMemory.recordEvidence('placed', block.name, block.position);
        });
        const { Camera } = withImages || options.screenshots ? await import('./vision/camera.js') : {};
        moments = options.screenshots
            ? createMoments({
                  dir: path.join(root, 'screenshots'),
                  record,
                  openCamera: dir =>
                      new Camera(bot, dir, { viewDistance: 3, width: 960, height: 540, timeoutMs: 30000 }),
              })
            : null;
        if (moments) {
            bot.on('health', () => {
                if (bot.health > 0 && bot.health < 6) void moments.capture('danger');
            });
            // Progress shots only while working on a goal; standby and pauses stay quiet.
            timers.push(
                setInterval(() => {
                    if (runner && !runner.standby && !runner.playerPaused && workMemory?.activeGoal)
                        void moments.capture('progress');
                }, 300000),
            );
        }
        if (withImages)
            camera = new Camera(bot, path.join(root, 'frames'), {
                viewDistance: 3,
                width: 640,
                height: 416,
                timeoutMs: 20000,
            });
        let lastFrame;
        const captureFrame = async ({ signal }) => {
            signal?.throwIfAborted();
            const t0 = Date.now();
            const file = `${await camera.capture()}.jpg`;
            const filePath = path.join(camera.fp, file);
            const data = await readFile(filePath);
            signal?.throwIfAborted();
            if (lastFrame && lastFrame !== filePath) await unlink(lastFrame).catch(() => {});
            lastFrame = filePath;
            record('frame', { captureMs: Date.now() - t0, bytes: data.length });
            return {
                data: data.toString('base64'),
                mimeType: 'image/jpeg',
                ...camera.metadata,
                capturedAt: new Date().toISOString(),
            };
        };
        const observeWorld = createObservation({
            bot,
            approvedWheat: resident ? options.approvedWheat : undefined,
            perception,
            world,
            captureFrame: withImages ? captureFrame : undefined,
            mailbox,
        });
        let hitInfoAt = -Infinity;
        const hitAlert = () => {
            const unseen = hurtLog.filter(ev => !ev.shown);
            if (!unseen.length) return null;
            hitInfoAt = Date.now();
            for (const ev of unseen) ev.shown = true;
            return formatHitAlert(unseen, bot.health);
        };
        const alerts = () =>
            [hitAlert(), reflexes?.takeNotes(), messageAlert(), peerAlert()].filter(Boolean).join('\n') || null;
        const observe = async observationOptions => {
            const current = await observeWorld(observationOptions);
            const alert = [hitAlert(), reflexes?.takeNotes(), peerAlert()].filter(Boolean).join('\n');
            const state = { ...(alert ? { alert } : {}), ...current.state };
            if (resident && options.approvedWheat?.length) {
                state.matureHomeWheat = sampleApprovedWheat(bot, options.approvedWheat, { visible: () => true });
            }
            if (team) {
                delete state.recentPublicChat;
                if (typeof state.messaging === 'string') state.messaging = state.messaging.split(';')[0] + '.';
            }
            return { ...current, state };
        };
        const plan = {
            read: ({ query, before }) => {
                const text = existsSync(c.planPath) ? readFileSync(c.planPath, 'utf8') : '';
                return renderPlan(text, query, before);
            },
            append: text => {
                appendFileSync(c.planPath, `\n\n## Update from ${name}\n${text}\n`, {
                    mode: 0o600,
                });
                return { appended: true };
            },
        };
        const extraTools = options.toolsModule
            ? await loadToolsModule(options.toolsModule, {
                  bot,
                  name,
                  team,
                  options: options.toolOptions ?? {},
              })
            : [];
        const gameTools = createGameTools({
            extraTools: [
                ...extraTools,
                ...(resident
                    ? [createWheatHarvestTool({ visible: perception.isBlockVisible }), createLeadAnimalTool()]
                    : []),
            ],
            bot,
            mailbox,
            skills: { ...skills, ...survival },
            observe,
            actionRunner,
            attackRefusal: resident ? residentAttackRefusal : undefined,
            reserve: resident ? options.reserveChest : null,
            // Places tunnels keep their distance from: home, the watched farm cells and the shared chest.
            homeZones: () =>
                resident
                    ? [workMemory.home, options.reserveChest, ...(options.approvedWheat ?? [])].filter(Boolean)
                    : [],
            perception,
            world,
            plan: team ? undefined : plan,
            peers,
            perStepFrames: withImages,
            whisperPlayers: !team,
            family: resident ? (options.family ?? []) : [],
            voice,
        }).filter(t => !team || !['post_chat', 'read_chat'].includes(t.name));
        let workspaceTools = await createWorkspaceTools({
            privateRoot: path.join(root, 'workspace'),
            sharedRoot: team ? path.join(root, 'workspace-unshared') : c.sharedRoot,
            onWait: until => runner.requestWait(until),
            ...(resident ? { onStandby: () => runner.requestStandby(), holdIdle } : {}),
        });
        if (team)
            workspaceTools = workspaceTools.map(t => {
                if (!t.parameters?.properties?.scope) return t;
                const parameters = {
                    ...t.parameters,
                    properties: {
                        ...t.parameters.properties,
                        scope: { type: 'string', enum: ['private'] },
                    },
                };
                return {
                    ...t,
                    parameters,
                    description: t.description
                        .replace('your private or explicitly shared workspace', 'your private workspace')
                        .replace(/ or (the )?explicitly shared (artifacts|workspace)/, ''),
                    execute: (id, args, signal) =>
                        args?.scope === 'private'
                            ? t.execute(id, args, signal)
                            : Promise.reject(
                                  new Error('Only scope private exists; use shared_exec for the shared machine.'),
                              ),
                };
            });
        if (team)
            for (const t of gameTools)
                if (t.name === 'message_status') {
                    const run = t.execute;
                    t.description = 'Your unread DM counts; does not mark read.';
                    t.execute = async (...args) => {
                        const r = await run(...args);
                        const c = r?.content?.[0];
                        if (c?.type === 'text') c.text = c.text.replace(/; public chat: \d+ \(mentions: \d+\)/, '');
                        return r;
                    };
                }
        const tools = [...gameTools, ...workspaceTools];
        if (resident)
            dashboard = createDashboard({
                file: path.join(root, 'dashboard.json'),
                bot,
                goal: () => workMemory.activeGoal,
                record,
            });
        if (
            resident &&
            (options.toolOptions?.allowedTools === undefined ||
                options.toolOptions.allowedTools.includes('execute_plan'))
        ) {
            const planTool = createActionPlanTool({
                tools: [...gameTools, dashboard.tool].filter(
                    tool =>
                        options.toolOptions?.allowedTools === undefined ||
                        options.toolOptions.allowedTools.includes(tool.name),
                ),
                invokeTool: (name, args, signal) => runner.invokeTool(name, args, signal),
            });
            tools.push(planTool);
            recipeBook = createRecipeBook(path.join(root, 'recipes.json'));
            if (peers.length)
                try {
                    // Not under shared/, which the shared workspace tools can write.
                    board = createBoard(path.join(path.dirname(root), 'board', 'board.sqlite'), {
                        self: name,
                        peers,
                        roles: profile.household ?? {},
                    });
                    tools.push(createBoardTool(board, { record: data => record('board', data) }));
                } catch (error) {
                    record('board_error', safeError(error));
                }
            tools.push(
                ...createRecipeTools(recipeBook, planTool).filter(
                    tool =>
                        options.toolOptions?.allowedTools === undefined ||
                        options.toolOptions.allowedTools.includes(tool.name),
                ),
            );
        }
        if (resident) {
            tools.push(dashboard.tool);
            tools.push(
                createWorkJournalTool(workMemory, () => bot.entity?.position, {
                    onComplete: status => {
                        dashboard?.complete(status);
                        void moments?.capture(status === 'done on own initiative' ? 'own_done' : 'job_done');
                    },
                }),
                createWorkAssignmentTool(workMemory, {
                    request: id => playerRequests.get(id) ?? null,
                    onAccepted: () => runner?.resumeForPlayer(),
                    onPausing: haltForPlayer,
                    onHome: () => void moments?.capture('home'),
                    position: () => bot.entity?.position,
                    self: name,
                }),
            );
        }
        if (team) tools.push(...createDirectoryTools({ bot, peers, self: name }));
        if (team && options.sharedMachineSocket)
            tools.push(
                createSharedExecTool({
                    socketPath: options.sharedMachineSocket,
                    agentName: name,
                    record,
                    sharedPath: options.sharedMachinePath ?? '/shared',
                    vm: options.sharedMachineVm !== false,
                }),
            );
        const sandbox = options.sandbox ?? { kind: 'none' };
        if (sandbox.kind !== 'none') {
            const backend =
                sandbox.kind === 'e2b'
                    ? createE2bBackend({
                          apiKey: sandbox.apiKey,
                          template: sandbox.template || undefined,
                          agentName: name,
                          cohort: options.cohort,
                          sharedDir: c.sharedRoot,
                          privateDir: path.join(root, 'workspace', 'shell-bin'),
                          statePath: path.join(root, 'e2b-sandbox.json'),
                          sandboxTimeoutMs: 3 * 3600000,
                      })
                    : sandbox.kind === 'docker'
                      ? createDockerBackend({
                            agentName: name,
                            workdir: path.join(root, 'workspace', 'shell-home'),
                            sharedDir: c.sharedRoot,
                            image: sandbox.image || undefined,
                            memory: sandbox.memory || undefined,
                            cpus: sandbox.cpus || undefined,
                        })
                      : createLocalBackend({
                            workdir: path.join(root, 'workspace', 'shell-home'),
                            sharedDir: c.sharedRoot,
                        });
            shellTools = createShellTools({
                backend,
                invoke: (n, a) => runner.invokeTool(n, a),
                toolList: () => tools,
                log: m => record('shell_log', { message: String(m).slice(0, 500) }),
            });
            tools.push(...shellTools);
            runShell = shellTools.find(t => t.name === 'run_shell') ?? null;
            if (runShell)
                void runShell
                    .execute('memory', {
                        cmd: 'test -e ~/memory.md || printf "# memory\\n" > ~/memory.md; wc -c ~/memory.md',
                        timeoutSec: 60,
                    })
                    .then(r =>
                        record('memory_md_ready', {
                            text: String(r?.content?.[0]?.text ?? '').slice(0, 120),
                        }),
                    )
                    .catch(err =>
                        record('memory_md_failed', {
                            e: String(err?.message ?? err).slice(0, 200),
                        }),
                    );
            if (typeof profile.soul === 'string' && profile.soul && runShell)
                void runShell
                    .execute('soul', {
                        cmd: `printf %s ${Buffer.from(profile.soul + '\n').toString('base64')} | base64 -d > ~/soul.md && cat ~/soul.md`,
                        timeoutSec: 60,
                    })
                    .then(r =>
                        record(r?.isError || r?.details?.ok === false ? 'soul_write_failed' : 'soul_written', {
                            text: String(r?.content?.[0]?.text ?? '').slice(0, 200),
                        }),
                    )
                    .catch(err =>
                        record('soul_write_failed', {
                            e: String(err?.message ?? err).slice(0, 200),
                        }),
                    );
        }
        if (resident) {
            const attack = tools.find(t => t.name === 'attack');
            if (attack) {
                const run = attack.execute;
                attack.execute = async (id, args, ...rest) => {
                    const target = bot.entities?.[args?.id];
                    const reason = residentAttackRefusal(bot, target);
                    if (reason) throw new Error(`Refused: ${reason}. Never players or pets.`);
                    return run(id, args, ...rest);
                };
            }
        }
        if (resident && peers.length) {
            const dm = tools.find(t => t.name === 'send_dm');
            if (dm) {
                const run = dm.execute;
                dm.execute = async (id, args, ...rest) => {
                    const to = String(args?.to ?? '');
                    if (peerSet.has(to.toLowerCase())) {
                        if (!peerGate.allowOut(to))
                            throw new Error(
                                'Bot-to-bot message limit reached (3 per bot, 4 in total, per 10 minutes); use the work board instead.',
                            );
                    }
                    return run(id, args, ...rest);
                };
            }
            const chat = tools.find(t => t.name === 'post_chat');
            if (chat) {
                const run = chat.execute;
                const budget = createChatBudget();
                chat.execute = async (id, args, ...rest) => {
                    const familyOnline = Object.keys(bot.players ?? {}).some(
                        p => p.toLowerCase() !== name.toLowerCase() && !peerSet.has(p.toLowerCase()),
                    );
                    if (!budget.allow(familyOnline))
                        throw new Error(
                            'Not posted: nobody from the family is online, and public chat is for them (3 lines an hour while they are away). For something they need to know, send_dm them (it waits until they log in); talk to other bots on the work board.',
                        );
                    const to = chatPeer(args?.text, peers);
                    if (to && !peerGate.allowOut(to))
                        throw new Error(
                            `Not posted: public chat that talks to ${to} counts as a bot-to-bot message, and the limit is reached (3 per bot, 4 in total, per 10 minutes). Family read public chat; use the work board, or carry on with your own work.`,
                        );
                    return run(id, args, ...rest);
                };
            }
        }
        if (resident)
            // A player stop stays sticky in code: while paused the model may talk and look, not act on the world.
            // Wrap after every tool family is added so later additions (team, shell) cannot slip past.
            for (const tool of tools)
                if (!PAUSED_TOOLS.has(tool.name)) {
                    const run = tool.execute;
                    const stoppable = async (...args) => {
                        if (workMemory.isPaused || runner?.playerPaused)
                            throw new Error(
                                'Paused by a player stop. Reply or observe only; call manage_work if a player asked you to resume or gave new work.',
                            );
                        return run(...args);
                    };
                    // Reflexes keep the stop and attack refusal but must not take the model's pending messages.
                    reflexTools.set(tool.name, stoppable);
                    tool.execute = guardUnheardPlayerMessages(stoppable, messageAlert);
                }
        if (options.toolOptions?.allowedTools !== undefined) {
            const selected = restrictTools(tools, options.toolOptions.allowedTools);
            tools.splice(0, tools.length, ...selected);
            record('tool_policy', { allowedTools: tools.map(tool => tool.name) });
        }
        const prompt = buildSystemPrompt({
            name,
            objective: profile.objective,
            gameMode: wantMode,
            difficulty: currentDifficulty(bot),
            team,
            personality: profile.personality,
            soul: profile.soul,
            tickRate,
            vision: withImages,
            respawn,
            sandbox: Boolean(runShell),
            sharedMachine: tools.some(t => t.name === 'shared_exec'),
            sharedPath: options.sharedMachinePath ?? '/shared',
            canFly: !bot.pi_no_flight,
        });
        runner = await createMinecraftSession({
            agentId: name,
            cwd: process.cwd(),
            sessionDir: path.join(root, 'pi-sessions'),
            systemPrompt: resident
                ? `${prompt}\n\nResident mode: you live here and keep working unattended, even when nobody is online; keep durable progress in the plan, your workspace notes and your session. Family projects come first; resources and tools a project needs are steps within it. Batch known sequential game steps with execute_plan to avoid a model call between each action. It stops on failure; inspect results before choosing new steps or claiming success. record_work is a private unverified note, not proof of completion. wait pauses for a set time and keeps your place; standby stops model calls until something changes (a message, better conditions, a periodic recheck of unfinished work, or an idle check-in). Choose whichever fits. When a player's message asks for work, call manage_work with that message's id: assign for a new project, queue to add one after the current project, resume to continue paused work, keep_stocked for a standing stock request. Questions, greetings, status checks, permissions and information are not new work; reply instead. Interpret conversational requests to stop or pause with manage_work pause, citing the player messageId; literal STOP also halts immediately in code. While paused you can reply and observe, but only call manage_work when a player clearly asks you to resume or gives new work. If the current goal is blocked, use manage_work defer with its goalId, exact goal text and your reason. Choose another queued/deferred goal with activate, or useful own work while waiting. Finishing a goal does not choose the next one for you. With no active work, decide for yourself what would help most and record it with manage_work own; chain jobs as long as they are useful. You may roam anywhere, but keep a way home: set_home at the family base, follow the recorded route home, and sleep in a bed at home so you respawn there. You may fight hostile mobs and hunt animals for food; never attack players or pets. You may use and tend any existing farm, pen or shelter, or build your own; replant crops and leave breeding animals so farms keep going. Public chat not addressed to you is context: offer help if useful, but it is not an assignment.`
                : prompt,
            apiKey,
            model,
            modelsPath: options.modelsPath,
            thinkingLevel: options.thinkingLevel,
            // The first turn after a reconnect has to re-orient; give it real reasoning.
            resumeThinkingLevel: 'low',
            reconnected: reconnecting,
            tools,
            maxModelCalls: Number.MAX_SAFE_INTEGER,
            maxToolCalls: Number.MAX_SAFE_INTEGER,
            continuous: true,
            resident,
            ...(resident
                ? {
                      // Summarise history around 48k tokens instead of ~112k: smaller, faster requests that
                      // stay well inside the relay's body limit. Keeping 8k recent tokens (not the SDK's 20k)
                      // leaves ~30k of headroom after each summary, so compaction runs every few dozen turns
                      // rather than every few.
                      contextWindow: 64000,
                      compactionKeepRecentTokens: 8000,
                      // Old execute_plan/observe results dominate history; shorten them for requests.
                      trimToolResults: true,
                      // While stalled, fold runs of standby check-ins so the model reasons afresh.
                      collapseIdle: () => progress?.stuck === true,
                      proactiveProbeMs: 180000,
                      // Sooner while holding a board job in daylight; never at night or out of bed.
                      standbyRecheckMs: () => {
                          const time = bot?.time?.timeOfDay;
                          const day = Number.isFinite(time) && time >= 0 && time < 12000;
                          return heldClaim() && day && !bot?.isSleeping ? 150000 : 1200000;
                      },
                      maxBackoffMs: 60000,
                  }
                : {}),
            workMemory: resident
                ? () => `${workMemory.context()}${recipeBook?.context() ?? ''}${boardContext()}`
                : undefined,
            pendingGoal: resident ? () => workMemory.resumeWork() : undefined,
            resumeWork: resident
                ? () => {
                      const goal = workMemory.resumeWork();
                      const lead = [allClearNote(goal), heldClaim()].filter(Boolean).join(' ');
                      // Only alongside work to resume: the surroundings alone must not wake an idle bot.
                      return lead || goal
                          ? // The progress line last: the check-in cut must never drop the goal.
                            [surroundingsNote(), lead, goal, progressNote()].filter(Boolean).join(' ')
                          : goal;
                  }
                : undefined,
            standbyConditions: resident
                ? () => {
                      const conditions = standbySurvivalConditions(bot, options.approvedWheat);
                      return conditions && { ...conditions, allClear: Boolean(allClearNote()) };
                  }
                : undefined,
            // Each call that returns a check-in spends one of the day's idle model wakes.
            proactiveWork: proactive
                ? () => {
                      const work = helperCheckIn(workMemory, {
                          now: Date.now(),
                          dailyCap: options.helperDailyCap ?? 480,
                          matureWheat: sampleApprovedWheat(bot, options.approvedWheat, { visible: () => true }).length,
                      });
                      if (!work) return work;
                      const text = [surroundingsNote(), work.text, progressNote()].filter(Boolean).join(' ');
                      return { ...work, text };
                  }
                : undefined,
            turnHeadline: alerts,
            toolResultNote: alerts,
            hitInfoAt: () => hitInfoAt,
            hitRestartMs: 2000,
            observe: async ({ signal }) => {
                const current = await observe({ signal });
                if (resident) {
                    dashboard?.observe(bot.inventory.items(), bot.entity?.position);
                    workMemory.recordInventory(bot.inventory.items());
                    workMemory.recordPosition(bot.entity?.position);
                }
                if (withImages && !current.frame) throw new Error('Fresh first-person image required');
                record('observation', {
                    health: bot.health,
                    food: bot.food,
                    position: bot.entity.position,
                    inventory: bot.inventory.items().map(i => ({ name: i.name, count: i.count })),
                    image: withImages,
                });
                return {
                    text: JSON.stringify({ ...current.state }),
                    images: withImages
                        ? [
                              {
                                  type: 'image',
                                  data: current.frame.data,
                                  mimeType: current.frame.mimeType,
                              },
                          ]
                        : [],
                };
            },
            telemetry: event => {
                record('tool', event);
                progress?.note(event);
                options.onActivity?.(activityLine(event));
            },
            onText: text => options.onActivity?.(`"${text.replace(/\s+/g, ' ').slice(0, 300)}"`),
            onModelError: message => options.onActivity?.(`model error, will retry: ${message.slice(0, 300)}`),
            onFatal: message =>
                void finish('model_error', {
                    message: `Model request failed: ${message}`,
                }),
            cycleTelemetry: event => record('cycle', event),
            diagnostics: event =>
                appendFileSync(path.join(root, 'diagnostics.jsonl'), JSON.stringify({ agent: name, ...event }) + '\n', {
                    mode: 0o600,
                }),
        });
        timers.push(
            setInterval(() => {
                if (closing) return;
                try {
                    checkpoint();
                    const runtime = runtimeStatus(runner, actionRunner, bot);
                    // A long stall the bot has been asked to report shows on the family dashboard as stuck.
                    const stuck = progress?.status();
                    if (stuck) runtime.stuck = stuck;
                    if (progress?.alerting) runtime.blocked = true;
                    atom(path.join(root, 'runtime-status.json'), runtime);
                } catch {
                    void finish('checkpoint_error');
                }
            }, 3000),
        );
        options.onSession?.(runner.sessionInfo ?? {});
        status = 'running';
        checkpoint();
        record('ready', {
            tools: tools.map(t => t.name),
            nextWakeAt: runner.nextWakeAt,
        });
        const at = bot.entity?.position;
        options.onReady?.({
            tools: tools.map(t => t.name),
            position: at ? `${Math.round(at.x)},${Math.round(at.y)},${Math.round(at.z)}` : null,
        });
        runner.start();
        if (resident) {
            reflexes = createReflexes({
                bot,
                status: () => actionRunner.status.active,
                interrupt: reason => actionRunner.interrupt(reason),
                // Call the game tools directly: they run through the action runner and its mutation boundary,
                // without needing a model turn and without consuming the model's pending alerts.
                invoke: async (name, args) => {
                    const execute = tools.some(t => t.name === name) && reflexTools.get(name);
                    if (!execute) throw new Error(`No ${name} tool`);
                    const response = await execute('reflex', args);
                    if (response?.isError)
                        throw new Error(String(response.content?.[0]?.text ?? 'failed').slice(0, 200));
                    return response?.details?.result ?? response?.details;
                },
                // Judge the refusal with the weapon the reflex is about to equip (swords sweep).
                // Judged with the weapon the reflex would use; null means the bare hand.
                refuse: (target, weapon) =>
                    residentAttackRefusal(
                        weapon === undefined
                            ? bot
                            : Object.create(bot, { heldItem: { value: weapon ? { name: weapon } : null } }),
                        target,
                    ),
                // A bot that has not set home yet uses the shared chest's position as home.
                home: () => workMemory.home ?? options.reserveChest ?? null,
                beds: () => options.homeBeds ?? [],
                visible: entity => perception.isEntityVisible(bot, entity, 16),
                paused: () => workMemory.isPaused || runner?.playerPaused === true,
                record: data => record('reflex', data),
            });
            reflexes.start();
            timers.push(
                setInterval(() => {
                    if (closing || !runner) return;
                    try {
                        if (workMemory.isPaused || runner.playerPaused) return progress.pause();
                        const family = Object.keys(bot.players ?? {}).filter(
                            p => p.toLowerCase() !== name.toLowerCase() && !peerSet.has(p.toLowerCase()),
                        );
                        const note = lastStatusNote();
                        const waiting =
                            Boolean(workMemory.resumeWork()) || ['blocked', 'waiting'].includes(note?.state);
                        const text = progress.alert(note, family, waiting);
                        if (!text) return;
                        record('stuck_alert', progress.status() ?? {});
                        runner.enqueue({ kind: 'proactive', text }, { key: 'stuck', urgent: true, interrupt: false });
                    } catch (error) {
                        record('progress_watch_error', safeError(error));
                    }
                }, 60000),
            );
            // A note from another bot reaches a busy bot with its next tool result; an idle or standing-by bot is
            // woken shortly after (notes batched, at most one wake per PEER_WAKE_GAP_MS) instead of waiting for the
            // next check-in, so a request between bots gets an answer in about a minute.
            let lastPeerWake = -Infinity;
            timers.push(
                setInterval(() => {
                    if (closing || !runner || runner.active) return;
                    try {
                        const since = peerGate.pendingSince();
                        if (since === null || Date.now() - since < PEER_WAKE_DELAY_MS) return;
                        if (Date.now() - lastPeerWake < PEER_WAKE_GAP_MS) return;
                        if (workMemory.isPaused || runner.playerPaused || bot.isSleeping) return;
                        const text = peerAlert();
                        if (!text) return;
                        lastPeerWake = Date.now();
                        record('peer_wake', {});
                        runner.enqueue({ kind: 'proactive', text }, { key: 'peer', urgent: true, interrupt: false });
                    } catch (error) {
                        record('peer_wake_error', safeError(error));
                    }
                }, 5000),
            );
        }
        if (resident) {
            pendingPlayerStop.apply(runner);
            // Do not mark unread mail as read here: a crash before the model sees it must not drop the assignment.
            const recovered = recoverResidentDMs(mailbox.unreadPreview(1000, 2000, runner.handledDmId), {
                botName: name,
                handledDmId: runner.handledDmId,
            });
            if (recovered.cancelThrough > runner.handledDmId) pauseForPlayer(recovered.cancelThrough);
            for (const m of recovered.assignments) {
                seenDmId = Math.max(seenDmId, m.id);
                notePlayerRequest(m.id, m.sender);
                runner.enqueue(
                    {
                        source: m.sender,
                        kind: 'direct',
                        text: m.text,
                        id: m.id,
                    },
                    { key: `direct:${m.id}`, urgent: true, interrupt: false },
                );
            }
        }
    } catch (error) {
        record('startup_error', {
            ...safeError(error),
            message: String(error?.message ?? error).slice(0, 500),
        });
        await finish('startup_error', { message: String(error?.message ?? error) });
    }
}
