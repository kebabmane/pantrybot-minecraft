import { Vec3 } from 'vec3';

const MOVEMENT = new Set(['position', 'position_look', 'look', 'flying']);
const number = value => (Number.isFinite(value) ? value : null);
const boolean = value => (typeof value === 'boolean' ? value : null);
const position = p => (p && ['x', 'y', 'z'].every(k => Number.isFinite(p[k])) ? { x: p.x, y: p.y, z: p.z } : null);
const retain = (array, entry, limit) => {
    array.push(entry);
    if (array.length > limit) array.shift();
};

// Passive, bounded evidence for native movement kicks. Never changes controls or packet data.
export function installMovementDiagnostics(bot, record) {
    let serializer,
        original,
        wrapper,
        ticks = 0,
        previous = null,
        active = false;
    const samples = [],
        packets = [];
    const sample = () => {
        const now = Date.now(),
            gapMs = previous === null ? null : now - previous;
        previous = now;
        if (++ticks % 4) return;
        try {
            const p = position(bot.entity?.position);
            if (!p) return;
            const below = bot.blockAt(new Vec3(p.x, p.y - 0.05, p.z));
            retain(
                samples,
                {
                    at: now,
                    gapMs,
                    position: p,
                    velocity: position(bot.entity.velocity),
                    onGround: boolean(bot.entity.onGround),
                    height: number(bot.entity.height),
                    physicsEnabled: boolean(bot.physicsEnabled),
                    below: /^[a-z0-9_]{1,64}$/.test(below?.name ?? '') ? below.name : null,
                    controls: Object.fromEntries(
                        ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'].map(k => [
                            k,
                            !!bot.controlState?.[k],
                        ]),
                    ),
                    goal: String(bot.pathfinder?.goal?.constructor?.name ?? '').slice(0, 64),
                },
                40,
            );
        } catch {
            /* Observational failure must not interrupt physics. */
        }
    };
    const kick = reason => {
        let text;
        try {
            text = typeof reason === 'string' ? reason : JSON.stringify(reason);
        } catch {
            return;
        }
        if (!/flying|invalid.?movement|moved.*quickly/i.test(text ?? '')) return;
        try {
            record({
                event: 'native_movement_kick',
                at: Date.now(),
                version: bot.version,
                kind: /flying/i.test(text) ? 'flying' : 'movement',
                sincePhysicsMs: previous === null ? null : Date.now() - previous,
                samples: [...samples],
                packets: [...packets],
            });
        } catch {
            /* A failed diagnostic sink must not change the connection lifecycle. */
        }
    };
    const start = () => {
        if (bot.version !== '26.3') return;
        active = true;
        bot.on('physicsTick', sample);
        bot.on('kicked', kick);
        serializer = bot._client?.serializer;
        if (!serializer?.write) return;
        original = serializer.write;
        wrapper = function (...args) {
            if (active)
                try {
                    const packet = args[0],
                        data = packet?.params ?? {};
                    if (MOVEMENT.has(packet?.name))
                        retain(
                            packets,
                            {
                                at: Date.now(),
                                name: packet.name,
                                ...Object.fromEntries(
                                    ['x', 'y', 'z', 'yaw', 'pitch']
                                        .filter(k => Number.isFinite(data[k]))
                                        .map(k => [k, data[k]]),
                                ),
                                onGround: boolean(data.flags?.onGround ?? data.onGround),
                            },
                            80,
                        );
                } catch {
                    /* Preserve the original writer even if observation fails. */
                }
            return Reflect.apply(original, this, args);
        };
        serializer.write = wrapper;
    };
    const close = () => {
        active = false;
        bot.removeListener('spawn', start);
        bot.removeListener('physicsTick', sample);
        bot.removeListener('kicked', kick);
        if (serializer && serializer.write === wrapper) serializer.write = original;
        bot.removeListener('end', close);
    };
    bot.once('spawn', start);
    bot.once('end', close);
    return close;
}
