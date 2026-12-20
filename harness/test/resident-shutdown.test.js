import test from 'node:test';
import assert from 'node:assert/strict';
import { installShutdownDeadline } from '../src/lifecycle.js';

test('forced cleanup retains success, fatal-ban and reconnect exit statuses', () => {
    for (const code of [0, 1, 3, 75]) {
        let callback;
        const exits = [];
        const timer = installShutdownDeadline(code, {
            exit: value => exits.push(value),
            setTimer: (fn, ms) => {
                callback = fn;
                assert.equal(ms, 10000);
                return 'timer';
            },
        });
        assert.equal(timer, 'timer');
        callback();
        assert.deepEqual(exits, [code]);
    }
});
