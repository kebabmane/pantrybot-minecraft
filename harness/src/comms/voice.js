import http from 'node:http';
import { chmodSync, existsSync, lstatSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

// A reply this soon after a spoken request answers it; the bridge decides whether that is public.
const VOICE_CONVERSATION_MS = 5 * 60_000;

// Private Unix socket only. The shared directory must be writable by the resident
// and voice service, and inaccessible to other users. No model credentials cross it.
export async function createVoiceInterface({ socketPath, players, receive, ready = () => true }) {
    if (!socketPath?.startsWith('/') || !players.length || players.some(p => !/^[A-Za-z0-9_]{1,16}$/.test(p)))
        throw new Error('Voice requires an absolute socket path and explicit Minecraft players');
    if (existsSync(socketPath)) {
        if (!lstatSync(socketPath).isSocket()) throw new Error('Voice socket path is not a socket');
        unlinkSync(socketPath);
    }
    const allowed = new Map(players.map(p => [p.toLowerCase(), p]));
    const routes = new Map();
    const spokeAt = new Map();
    const seen = new Map();
    const events = [];
    const instance = randomUUID();
    let sequence = 0;
    // False while the bridge is muted or out of speech budget: published speech would be dropped.
    let speaking = true;
    const recipient = player => {
        const canonical = allowed.get(String(player).toLowerCase());
        return canonical && routes.get(canonical) > Date.now() ? canonical : undefined;
    };
    const publish = (player, text) => {
        const to = recipient(player);
        if (!speaking || !to || typeof text !== 'string' || !text.trim()) return false;
        events.push({
            id: ++sequence,
            to,
            text: text.slice(0, 500),
            at: Date.now(),
            replyToVoice: Date.now() - (spokeAt.get(to) ?? -Infinity) <= VOICE_CONVERSATION_MS,
        });
        if (events.length > 128) events.shift();
        return true;
    };
    const server = http.createServer(async (req, res) => {
        const reply = (status, value) => {
            res.writeHead(status, {
                'Content-Type': 'application/json',
                'Cache-Control': 'no-store',
            });
            res.end(JSON.stringify(value));
        };
        try {
            const url = new URL(req.url, 'http://voice');
            if (req.method === 'GET' && url.pathname === '/events') {
                const after = Number(url.searchParams.get('after'));
                const known = url.searchParams.get('instance');
                // A fresh bridge never replays history. A bridge still holding an earlier
                // instance missed this resident's restart, so every event here is new to it;
                // the bridge discards any that have gone stale.
                let pending = [];
                if (known === instance) pending = Number.isSafeInteger(after) ? events.filter(e => e.id > after) : [];
                else if (known) pending = events.slice();
                return reply(200, { instance, cursor: sequence, events: pending });
            }
            if (req.method !== 'POST' || !['/message', '/presence'].includes(req.url))
                return reply(404, { error: 'not_found' });
            if (!ready()) return reply(503, { error: 'not_ready' });
            let body = '';
            req.setEncoding('utf8');
            for await (const chunk of req) {
                body += chunk;
                if (Buffer.byteLength(body) > 8192) return reply(413, { error: 'too_large' });
            }
            const message = JSON.parse(body);
            if (req.url === '/presence') {
                if (!Array.isArray(message.players) || message.players.length > 32)
                    return reply(400, { error: 'invalid_presence' });
                speaking = message.speaking !== false;
                const present = new Set(message.players.map(p => allowed.get(String(p).toLowerCase())).filter(Boolean));
                for (const player of routes.keys()) {
                    if (present.has(player)) routes.set(player, Date.now() + 30_000);
                    else routes.delete(player);
                }
                return reply(200, { accepted: true });
            }
            const player = allowed.get(String(message.player).toLowerCase());
            if (!player) return reply(403, { error: 'unknown_player' });
            if (
                !/^[a-zA-Z0-9-]{1,80}$/.test(message.id ?? '') ||
                typeof message.text !== 'string' ||
                !message.text.trim() ||
                message.text.length > 2000 ||
                /[\x00-\x1f]/.test(message.text)
            )
                return reply(400, { error: 'invalid_message' });
            const key = `${player}:${message.id}`;
            if (seen.has(key)) return reply(200, { accepted: true, duplicate: true });
            routes.set(player, Date.now() + 30_000);
            spokeAt.set(player, Date.now());
            const result = receive(player, message.text, 'direct');
            seen.set(key, true);
            if (seen.size > 512) seen.delete(seen.keys().next().value);
            return reply(200, { accepted: true, stopped: result?.stopped === true });
        } catch {
            return reply(400, { error: 'invalid_request' });
        }
    });
    server.requestTimeout = 5000;
    server.headersTimeout = 5000;
    server.maxConnections = 8;
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(socketPath, resolve);
    });
    chmodSync(socketPath, 0o660);
    return {
        recipient,
        publish,
        // An in-game whisper starts a private conversation; its replies are never public speech.
        // Any in-game whisper means the conversation may have moved to private chat, so no pending DM
        // (to anyone) is treated as a reply to speech until that player speaks to the bot again.
        noteWhisper: () => spokeAt.clear(),
        close: () =>
            new Promise(resolve => {
                server.close(resolve);
                server.closeAllConnections();
            }),
    };
}
