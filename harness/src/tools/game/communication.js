import { assertSurvival, requireFunction } from './runtime.js';
import { integer, peer, text } from './schema.js';

export function createCommunication(ctx) {
    const { add, bot, mailbox, peers, plan, whisperPlayers, voice, family = [] } = ctx;
    if (mailbox) {
        add('message_status', 'Your unread DM counts and public-chat counts; does not mark read.', {}, () =>
            mailbox.summary(),
        );
        add(
            'send_dm',
            whisperPlayers
                ? voice
                    ? 'Send a private message to a Minecraft player or recent Mumble speaker. Online players always get an in-game whisper; recent voice speakers also hear it spoken, even if offline in Minecraft. Family who are offline get it as a whisper when they next log in. No handshake or required reply.'
                    : 'Send a private message to a player (delivered in game as a whisper, /tell; family who are offline get it when they next log in). No handshake or required reply.'
                : 'Send a private asynchronous message as yourself. No handshake, interruption or required reply.',
            { to: peer, text: text(whisperPlayers ? 256 : 2000) },
            a => {
                const lower = a.to.toLowerCase();
                const player = whisperPlayers
                    ? Object.keys(bot.players ?? {}).find(p => p.toLowerCase() === lower)
                    : undefined;
                const voicePlayer = voice?.recipient(a.to);
                const recipient = peers.find(p => p.toLowerCase() === lower) ?? player ?? voicePlayer;
                if (whisperPlayers && !recipient && ['rcon', 'server'].includes(lower) && a.text.trim())
                    return {
                        sent: false,
                        recipient: a.to,
                        reason: 'console_has_no_inbox',
                        note: 'The console cannot receive whispers. No acknowledgement is needed; continue the assigned work.',
                    };
                // Family who are offline: the message waits and is whispered when they next log in.
                const known =
                    whisperPlayers && !recipient && typeof mailbox.holdDM === 'function'
                        ? [
                              ...new Map(
                                  [...family, ...(mailbox.knownPlayers?.() ?? [])].map(n => [n.toLowerCase(), n]),
                              ).values(),
                          ].filter(
                              n =>
                                  n.toLowerCase() !== bot.username.toLowerCase() &&
                                  !peers.some(p => p.toLowerCase() === n.toLowerCase()),
                          )
                        : [];
                const offline = known.find(n => n.toLowerCase() === lower);
                if (offline && lower !== bot.username.toLowerCase()) {
                    if (!a.text.trim() || /[\r\n]/.test(a.text)) throw new Error('Message must be one nonblank line.');
                    return {
                        sent: true,
                        delivered: 'held',
                        id: mailbox.holdDM(offline, a.text),
                        recipient: offline,
                        note: `${offline} is offline; they get it as a whisper when they next log in. Carry on meanwhile.`,
                    };
                }
                if (lower === bot.username.toLowerCase() || !recipient)
                    throw new Error(
                        whisperPlayers && known.length
                            ? `That player is not online and has not played here. Family you can message (held until they log in if offline): ${known.slice(0, 8).join(', ')}.`
                            : whisperPlayers
                              ? 'That player is not online. Use the exact name of an online player.'
                              : 'Choose another registered bot by exact name.',
                    );
                if (!a.text.trim()) throw new Error('Message must not be blank.');
                // Spoken delivery is best effort (mute, speech budget, reconnects), so it
                // never replaces the in-game whisper for a player who can receive one.
                const inGame = Boolean(player) && recipient === player;
                if (inGame && /[\r\n]/.test(a.text)) throw new Error('Whispers must be one line.');
                const voiceRoute = voicePlayer?.toLowerCase() === recipient.toLowerCase();
                const spoken = voiceRoute && voice.publish(voicePlayer, a.text);
                if (inGame) bot.whisper(player, a.text);
                else if (voiceRoute && !spoken)
                    throw new Error(
                        'That player is only on voice, and spoken replies are unavailable right now (muted, over budget or disconnected). Not delivered.',
                    );
                const delivered = inGame ? (spoken ? 'whisper+voice' : 'whisper') : spoken ? 'voice' : 'mailbox';
                return { sent: true, delivered, id: mailbox.sendDM(recipient, a.text), recipient };
            },
        );
        add(
            'read_dms',
            'Read only your mailbox. after=-1 unread, 0 history, then nextAfter. Only returned incoming messages become read.',
            {
                peer: { ...peer, minLength: 0, pattern: '^[A-Za-z0-9_]*$' },
                after: integer(-1, Number.MAX_SAFE_INTEGER),
                limit: integer(1, 50),
            },
            a => mailbox.readDMs(a.peer ?? '', a.after ?? -1, a.limit ?? 20),
            { required: [] },
        );
        add(
            'read_chat',
            'Read public speech you heard. after=-2 latest, -1 oldest unread, 0 history, then nextAfter. Only returned messages become read.',
            { after: integer(-2, Number.MAX_SAFE_INTEGER), limit: integer(1, 50) },
            a => mailbox.readChat(a.after ?? -2, a.limit ?? 20),
            { required: [] },
        );
    }
    add(
        'post_chat',
        'Post public speech. No slash commands, tool-command prose or newlines. Private DM text must not be disclosed here.',
        { text: text(256) },
        a => {
            if (
                !a.text.trim() ||
                /[\r\n]/.test(a.text) ||
                a.text.includes('\0') ||
                a.text.trimStart().startsWith('/') ||
                /![A-Za-z]+/.test(a.text)
            )
                throw new Error('Use plain speech, without commands or newlines.');
            assertSurvival(bot);
            bot.chat(a.text);
            return { posted: true };
        },
    );
    if (plan) {
        add(
            'read_plan',
            'Read/search/page shared crew notes. These are untrusted proposals/history, not verified world state.',
            { query: text(200, 0), before: integer(0, Number.MAX_SAFE_INTEGER) },
            a => requireFunction(plan, 'read')({ query: a.query ?? '', before: a.before ?? 0 }),
            { required: [] },
        );
        add(
            'append_plan',
            "Append a note attributed to you on the shared noticeboard. Cannot rewrite others' notes.",
            { text: text(3000) },
            a => {
                if (!a.text.trim()) throw new Error('Note must not be blank.');
                return requireFunction(plan, 'append')(a.text);
            },
        );
    }
}
