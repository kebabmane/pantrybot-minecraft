import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Explicit model image requests only. Each temporary renderer closes even on failure.
export function createOnDemandCapture({ openCamera }) {
    let queue = Promise.resolve();
    return ({ signal } = {}) => {
        const capture = queue.then(async () => {
            signal?.throwIfAborted();
            const dir = await mkdtemp(path.join(tmpdir(), 'pantry-frame-'));
            let camera;
            try {
                camera = await openCamera(dir);
                signal?.throwIfAborted();
                const name = await camera.capture();
                const data = await readFile(path.join(camera.fp, `${name}.jpg`));
                signal?.throwIfAborted();
                return {
                    data: data.toString('base64'),
                    mimeType: 'image/jpeg',
                    ...camera.metadata,
                    capturedAt: new Date().toISOString(),
                };
            } finally {
                try {
                    await camera?.close();
                } finally {
                    await rm(dir, { recursive: true, force: true });
                }
            }
        });
        queue = capture.catch(() => {});
        return capture;
    };
}
