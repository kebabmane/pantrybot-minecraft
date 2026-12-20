import fs from 'node:fs/promises';
import path from 'node:path';

// Minimum gap between screenshots of the same kind, so a noisy trigger cannot flood the gallery.
export const MOMENT_KINDS = Object.freeze({
    job_done: 60000,
    own_done: 60000,
    stop: 60000,
    home: 60000,
    danger: 900000,
    progress: 1200000,
});
const FILE = /^\d{13}-[a-z_]{1,16}\.jpg$/;
const valid = e => e && FILE.test(e.file) && Number.isSafeInteger(e.at) && Object.hasOwn(MOMENT_KINDS, e.kind);

// First-person screenshots at important moments, for the private dashboard only (never sent to the model).
// The camera is opened on demand and closed when idle: a warm renderer costs ~0.4 GB and steady CPU.
export function createMoments({ dir, record, openCamera, keep = 60, idleCloseMs = 120000, now = Date.now }) {
    const indexFile = path.join(dir, 'index.json');
    const last = new Map();
    let camera = null,
        closeTimer = null,
        failures = 0,
        fresh = false,
        disabled = false,
        queue = Promise.resolve();

    const readIndex = async () => {
        try {
            const entries = JSON.parse(await fs.readFile(indexFile, 'utf8'));
            return Array.isArray(entries) ? entries.filter(valid) : [];
        } catch {
            return [];
        }
    };
    const writeIndex = async entries => {
        const temp = `${indexFile}.${process.pid}.tmp`;
        await fs.writeFile(temp, JSON.stringify(entries), { mode: 0o644 });
        await fs.rename(temp, indexFile);
    };
    const close = async () => {
        clearTimeout(closeTimer);
        closeTimer = null;
        const open = camera;
        camera = null;
        await open?.close().catch(() => {});
    };
    const shoot = async kind => {
        clearTimeout(closeTimer);
        fresh = !camera;
        camera ??= openCamera(path.join(dir, '.raw'));
        const started = now();
        const raw = await camera.capture();
        const at = now();
        const file = `${at}-${kind}.jpg`;
        await fs.rename(path.join(dir, '.raw', `${raw}.jpg`), path.join(dir, file));
        const entries = [...(await readIndex()), { file, at, kind }];
        const dropped = entries.splice(0, Math.max(0, entries.length - keep));
        await writeIndex(entries);
        await Promise.all(dropped.map(e => fs.unlink(path.join(dir, e.file)).catch(() => {})));
        record('screenshot', { kind, captureMs: at - started });
        closeTimer = setTimeout(() => void close(), idleCloseMs);
        closeTimer.unref?.();
    };

    return {
        capture(kind) {
            if (disabled || !Object.hasOwn(MOMENT_KINDS, kind)) return Promise.resolve(false);
            const at = now();
            if (at - (last.get(kind) ?? -Infinity) < MOMENT_KINDS[kind]) return Promise.resolve(false);
            last.set(kind, at);
            // Captures run one at a time; the queue itself never rejects.
            queue = queue.then(async () => {
                if (disabled) return false;
                try {
                    await shoot(kind);
                    failures = 0;
                    return true;
                } catch (error) {
                    record('screenshot_error', { kind, message: String(error?.message ?? error).slice(0, 200) });
                    await close();
                    // A renderer that cannot start (no display, missing GL) will not fix itself. Failures of an
                    // already-open camera (disconnects, render timeouts) are transient and do not count.
                    if (fresh && ++failures >= 3) {
                        disabled = true;
                        record('screenshots_disabled', { failures });
                    }
                    return false;
                }
            });
            return queue;
        },
        close,
    };
}
