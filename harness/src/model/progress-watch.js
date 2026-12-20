// Notices when a bot has stopped making progress, however reasonable each single wait looked.
//
// In November 2026 all four bots sheltered for 46 hours from pillagers parked by the house. Every check-in was a
// fresh, sensible decision to wait, and nothing ever said that waiting had stopped working. This watch counts
// real work (tool calls that change the world or move the bot), and when there has been almost none for a long
// stretch it first asks the bot to rethink the blocker, then asks it to tell the family and flags the dashboard.

// Bookkeeping, talking and looking around: useful, but not progress on any job.
export const NOT_PROGRESS = new Set([
    'standby',
    'wait',
    'stop_action',
    'publish_status',
    'manage_work',
    'record_work',
    'work_board',
    'send_dm',
    'find_ore',
    'lookup',
    'read_dms',
    'read_chat',
    'post_chat',
    'message_status',
    'read_plan',
    'append_plan',
    'observe_world',
    'inventory',
    'look',
    'inspect_block',
    'view_window',
    'close_window',
    'open_container',
    'equip',
    'select_hotbar',
    'sleep',
    'wake',
    'save_recipe',
    'delete_recipe',
    'session_history',
    'workspace_list',
    'workspace_read',
    'workspace_write',
]);

const progressStep = name => typeof name === 'string' && name.length > 0 && !NOT_PROGRESS.has(name);

// Whether one telemetry event (a model tool call) counts as progress. Plans count when one of their steps does and at
// least one step completed. Telemetry clips args to 500 characters, so step names are read from the text itself.
export function isProgress(event) {
    if (!event) return false;
    if (event.tool === 'execute_plan' || event.tool === 'run_recipe') {
        const done = event.success === true || /"completedSteps":\s*[1-9]/.test(String(event.result ?? ''));
        if (!done) return false;
        if (event.tool === 'run_recipe') return true;
        const text = typeof event.args === 'string' ? event.args : JSON.stringify(event.args ?? {});
        return [...text.matchAll(/"tool"\s*:\s*"([a-z_]+)"/g)].some(m => progressStep(m[1]));
    }
    return event.success === true && progressStep(event.tool);
}

const hours = ms => {
    const h = ms / 3600000;
    return h < 1.5 ? `${Math.max(1, Math.round(ms / 60000))} min` : `${Math.round(h * 10) / 10} h`;
};

export function createProgressWatch({
    now = () => Date.now(),
    // This many progress calls inside the window means the bot is getting things done.
    steps = 5,
    rethinkAfterMs = 90 * 60000,
    alertAfterMs = 3 * 3600000,
    // The full rethink question for the first ten minutes of each hour stalled; one short line in between.
    rethinkEveryMs = 60 * 60000,
    rethinkWindowMs = 10 * 60000,
    realertEveryMs = 12 * 3600000,
} = {}) {
    let recent = [],
        baseline = now(),
        alertedAt = 0;
    const idleSince = () => (recent.length >= steps ? recent[recent.length - steps] : baseline);
    return {
        note(event) {
            if (!isProgress(event)) return;
            recent.push(now());
            if (recent.length > steps) recent = recent.slice(-steps);
            // Back at work: the episode is over.
            if (recent.length >= steps && now() - recent[0] < rethinkAfterMs) alertedAt = 0;
        },
        // A player pause is the family's decision, not a stall: start counting again afterwards.
        pause() {
            recent = [];
            baseline = now();
            alertedAt = 0;
        },
        idleMs: () => now() - idleSince(),
        get stuck() {
            return now() - idleSince() >= rethinkAfterMs;
        },
        get alerting() {
            return alertedAt > 0 && now() - idleSince() >= alertAfterMs;
        },
        // A line for the next check-in, or null while the bot is getting things done. No side effects: callers
        // build check-in text more than once per wake.
        checkIn(status = null) {
            const idle = now() - idleSince();
            if (idle < rethinkAfterMs) return null;
            const said = status?.summary
                ? ` Your last status (${status.state ?? 'note'}): "${String(status.summary).slice(0, 120)}".`
                : '';
            if ((idle - rethinkAfterMs) % rethinkEveryMs >= rethinkWindowMs)
                return `Progress check: still almost nothing done for ${hours(idle)}.`;
            return `Progress check: you have done almost nothing for ${hours(idle)}.${said} Waiting has not changed that. Think it through again: what exactly stops you, what would remove it (gear, materials, another route, another job, the other bots or the family), and what first step can you take now? Take it, or tell the family what help you need.`;
        },
        // The hourly rethink window, as a key (one per stalled hour), or null outside it.
        rethinkWindow() {
            const idle = now() - idleSince();
            if (idle < rethinkAfterMs) return null;
            const into = idle - rethinkAfterMs;
            return into % rethinkEveryMs < rethinkWindowMs
                ? `${idleSince()}:${Math.floor(into / rethinkEveryMs)}`
                : null;
        },
        // Once per episode (and again after realertEveryMs): the text for a family alert, or null.
        // `online`: family players online now (not bots). `waiting`: the bot has work it is not getting done, or says
        // it is blocked or waiting. A bot simply idle with nothing to do gets the rethink question, not a family alert.
        alert(status = null, online = [], waiting = true) {
            const idle = now() - idleSince();
            if (idle < alertAfterMs || !waiting) return null;
            if (alertedAt && now() - alertedAt < realertEveryMs) return null;
            alertedAt = now();
            const said = status?.summary ? ` Your last status: "${String(status.summary).slice(0, 120)}".` : '';
            const tell = online.length
                ? `Family online now: ${online.slice(0, 6).join(', ')}. Tell one of them privately (send_dm), in one or two sentences, what is blocking you and what help would unblock you.`
                : 'No family member is online; you will be asked to tell them what you need when one comes back.';
            return `Stuck alert: you have made almost no progress for ${hours(idle)}.${said} The family dashboard now shows you as stuck. ${tell} Then keep trying to get unstuck.`;
        },
        status() {
            const idle = now() - idleSince();
            return idle >= rethinkAfterMs
                ? {
                      since: new Date(idleSince()).toISOString(),
                      hours: Math.round(idle / 360000) / 10,
                      alerted: alertedAt > 0,
                  }
                : null;
        },
    };
}
