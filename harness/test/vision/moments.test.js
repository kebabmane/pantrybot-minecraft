import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMoments } from '../../src/vision/moments.js';

const fixture = async (fn, { fail = false } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'moments-'));
    const events = [];
    let clock = 1_700_000_000_000,
        opened = 0,
        closed = 0,
        shots = 0;
    const openCamera = raw => {
        opened++;
        if (fail) throw new Error('No display');
        return {
            async capture() {
                mkdirSync(raw, { recursive: true });
                const name = `raw-${++shots}`;
                writeFileSync(join(raw, `${name}.jpg`), Buffer.from([0xff, 0xd8, 0xff, shots]));
                return name;
            },
            async close() {
                closed++;
            },
        };
    };
    const moments = createMoments({
        dir,
        record: (event, fields) => events.push({ event, ...fields }),
        openCamera,
        keep: 3,
        now: () => clock,
    });
    try {
        await fn({
            dir,
            moments,
            events,
            advance: ms => (clock += ms),
            counts: () => ({ opened, closed }),
            index: () => JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')),
        });
    } finally {
        await moments.close();
        rmSync(dir, { recursive: true, force: true });
    }
};

test('moments capture named, indexed screenshots and prune the oldest beyond the bound', () =>
    fixture(async ({ dir, moments, advance, index, counts, events }) => {
        assert.equal(await moments.capture('job_done'), true);
        assert.deepEqual(index(), [{ file: '1700000000000-job_done.jpg', at: 1700000000000, kind: 'job_done' }]);
        for (const kind of ['home', 'stop', 'own_done']) {
            advance(1000);
            assert.equal(await moments.capture(kind), true);
        }
        assert.deepEqual(
            index().map(e => e.kind),
            ['home', 'stop', 'own_done'],
        );
        assert.deepEqual(
            readdirSync(dir)
                .filter(f => f.endsWith('.jpg'))
                .sort(),
            index()
                .map(e => e.file)
                .sort(),
            'pruned files are deleted with their index entries',
        );
        assert.equal(counts().opened, 1, 'one camera serves a burst of captures');
        assert.equal(events.filter(e => e.event === 'screenshot').length, 4);
    }));

test('per-kind gaps stop noisy triggers; unknown kinds are ignored', () =>
    fixture(async ({ moments, advance, index }) => {
        assert.equal(await moments.capture('progress'), true);
        advance(60000);
        assert.equal(await moments.capture('progress'), false);
        assert.equal(await moments.capture('danger'), true);
        assert.equal(await moments.capture('selfie'), false);
        advance(1200000);
        assert.equal(await moments.capture('progress'), true);
        assert.deepEqual(
            index().map(e => e.kind),
            ['progress', 'danger', 'progress'],
        );
    }));

test('an unavailable renderer is reported and disabled after repeated failures, never thrown', () =>
    fixture(
        async ({ moments, advance, events, counts }) => {
            for (const kind of ['job_done', 'stop', 'home', 'own_done']) {
                assert.equal(await moments.capture(kind), false);
                advance(1000);
            }
            await moments.capture('danger');
            assert.equal(counts().opened, 3, 'no more attempts once disabled');
            assert.equal(events.filter(e => e.event === 'screenshot_error').length, 3);
            assert.equal(events.filter(e => e.event === 'screenshots_disabled').length, 1);
        },
        { fail: true },
    ));
