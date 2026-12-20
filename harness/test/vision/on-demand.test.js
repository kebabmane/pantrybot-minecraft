import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, access } from 'node:fs/promises';
import path from 'node:path';
import { createOnDemandCapture } from '../../src/vision/on-demand.js';
import { createGameTools } from '../../src/tools/game-tools.js';

test('on-demand captures serialize, return fresh image data and close/remove every temporary renderer', async () => {
    let active = 0,
        peak = 0,
        closed = 0;
    const dirs = [];
    const capture = createOnDemandCapture({
        openCamera: async dir => {
            dirs.push(dir);
            peak = Math.max(peak, ++active);
            return {
                fp: dir,
                metadata: { limitations: 'approximate' },
                capture: async () => {
                    await writeFile(path.join(dir, 'frame.jpg'), Buffer.from([255, 216, 255]));
                    return 'frame';
                },
                close: async () => {
                    active--;
                    closed++;
                },
            };
        },
    });
    const frames = await Promise.all([capture(), capture()]);
    assert.equal(peak, 1);
    assert.equal(closed, 2);
    assert.equal(frames[0].mimeType, 'image/jpeg');
    assert.equal(frames[0].data, '/9j/');
    for (const dir of dirs) await assert.rejects(access(dir));
});

test('capture failure closes the camera, clears temporary files and allows a later retry', async () => {
    let attempts = 0,
        closed = 0;
    const capture = createOnDemandCapture({
        openCamera: async dir => ({
            fp: dir,
            capture: async () => {
                if (++attempts === 1) throw Error('render failed');
                await writeFile(path.join(dir, 'ok.jpg'), 'ok');
                return 'ok';
            },
            close: async () => {
                closed++;
            },
        }),
    });
    await assert.rejects(capture(), /render failed/);
    assert.equal((await capture()).data, 'b2s=');
    assert.equal(closed, 2);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(capture({ signal: controller.signal }));
    assert.equal(attempts, 2);
});

test('explicit image requests get a native frame without enabling automatic per-step images', async () => {
    let captures = 0;
    const tools = createGameTools({
        bot: {},
        perStepFrames: false,
        observe: async () => ({ state: { imageError: 'Fresh first-person camera unavailable.' } }),
        captureFrame: async () => {
            captures++;
            return { data: '/9j/', mimeType: 'image/jpeg' };
        },
    });
    const observe = tools.find(t => t.name === 'observe_world');
    await observe.execute('text', { image: false });
    assert.equal(captures, 0);
    const image = await observe.execute('image', { image: true });
    assert.equal(captures, 1);
    assert.equal(image.details.imageError, undefined);
    assert.equal(image.content[1].type, 'image');
});
