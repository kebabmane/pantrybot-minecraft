import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspaceTools } from '../../src/tools/workspace-tools.js';

test('standby is opt-in and a zero-argument capability with no filesystem/shell surface', async () => {
    const options = {
        privateRoot: '/tmp/resident-test-private',
        sharedRoot: '/tmp/resident-test-shared',
        sesPath: '/usr/lib/ses',
    };
    const ordinary = await createWorkspaceTools(options);
    assert.equal(
        ordinary.some(t => t.name === 'standby'),
        false,
    );
    let calls = 0;
    const tools = await createWorkspaceTools({
        ...options,
        onStandby: () => {
            calls++;
        },
    });
    const standby = tools.find(t => t.name === 'standby');
    assert.ok(standby);
    assert.deepEqual(standby.parameters.required, []);
    assert.equal(standby.parameters.additionalProperties, false);
    assert.equal((await standby.execute('test', {})).isError, undefined);
    assert.equal(calls, 1);
    assert.equal((await standby.execute('test', { command: 'rm -rf /' })).isError, true);
    assert.equal(calls, 1);
});

test('standby and long waits can be held back once, with the reason as the result', async () => {
    let standbys = 0,
        waits = 0,
        held = 'Not now: this is your hourly rethink.';
    const tools = await createWorkspaceTools({
        privateRoot: '/tmp/resident-test-private',
        sharedRoot: '/tmp/resident-test-shared',
        sesPath: '/usr/lib/ses',
        onStandby: () => standbys++,
        onWait: () => waits++,
        holdIdle: () => {
            const reason = held;
            held = null;
            return reason;
        },
    });
    const standby = tools.find(t => t.name === 'standby'),
        wait = tools.find(t => t.name === 'wait');
    const refused = await standby.execute('t', {});
    assert.equal(refused.isError, true);
    assert.match(JSON.stringify(refused.content), /hourly rethink/);
    assert.equal(standbys, 0);
    assert.equal((await standby.execute('t', {})).isError, undefined, 'allowed again after one refusal');
    assert.equal(standbys, 1);
    held = 'Not now.';
    assert.equal((await wait.execute('t', { seconds: 5 })).isError, undefined, 'short waits are never held');
    assert.equal((await wait.execute('t', { seconds: 300 })).isError, true);
    assert.equal(waits, 1);
});
