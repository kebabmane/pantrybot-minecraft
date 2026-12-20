import test from 'node:test';
import assert from 'node:assert/strict';
import * as agent from '../../src/agent.js';

test('an explicit tool policy exposes only the named capabilities', () => {
    assert.equal(typeof agent.restrictTools, 'function', 'explicit tool restriction must be implemented');
    const tools = [{ name: 'move' }, { name: 'post_chat' }, { name: 'break_block' }, { name: 'run_shell' }];
    const selected = agent.restrictTools(tools, ['move', 'post_chat']);
    assert.deepEqual(
        selected.map(tool => tool.name),
        ['move', 'post_chat'],
    );
    assert.deepEqual(
        tools.map(tool => tool.name),
        ['move', 'post_chat', 'break_block', 'run_shell'],
    );
});

test('invalid or misspelled tool policies fail closed', () => {
    const tools = [{ name: 'move' }];
    for (const policy of [[], ['missing'], ['move', 'move'], 'move', [null]]) {
        assert.throws(() => agent.restrictTools(tools, policy), /Invalid tool allowlist/);
    }
});
