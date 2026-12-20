import test from 'node:test';
import assert from 'node:assert/strict';
import { collapseIdleTurns } from '../../src/model/session.js';

const user = (text, timestamp) => ({ role: 'user', timestamp, content: [{ type: 'text', text }] });
const call = name => ({ role: 'assistant', content: [{ type: 'toolCall', id: name, name, arguments: {} }] });
const result = name => ({
    role: 'toolResult',
    toolCallId: name,
    toolName: name,
    content: [{ type: 'text', text: '{}' }],
});
const idleTurn = (i, tool = 'standby') => [
    user(`check-in ${i}`, i * 600000),
    call(tool),
    result(tool),
    { role: 'assistant', content: [] },
];

test('runs of standby check-ins are folded into one line; work and the newest turn stay whole', () => {
    const work = [user('go mine', 0), call('mine_tunnel'), result('mine_tunnel')];
    const messages = [...work, ...idleTurn(1), ...idleTurn(2, 'wait'), ...idleTurn(3), ...idleTurn(4), ...idleTurn(5)];
    const out = collapseIdleTurns(messages);
    assert.deepEqual(out.slice(0, 3), work);
    assert.equal(out[3].role, 'user');
    assert.match(out[3].content[0].text, /^\[4 earlier check-ins over 30 min all ended in standby or wait/);
    assert.deepEqual(out.slice(4), idleTurn(5), 'the newest turn is kept whole');
    // Every remaining tool call still has its result.
    const calls = out.filter(m => m.role === 'assistant').flatMap(m => m.content.map(p => p.id).filter(Boolean));
    const results = out.filter(m => m.role === 'toolResult').map(m => m.toolCallId);
    assert.deepEqual(calls, results);
});

test('short idle runs and mixed turns are left alone', () => {
    const mixed = [user('x', 1), call('standby'), result('standby'), call('go_to'), result('go_to')];
    const messages = [...idleTurn(1), ...idleTurn(2), ...mixed, ...idleTurn(3)];
    assert.equal(collapseIdleTurns(messages), messages);
});

test('a check-in that carried a player message is never folded', () => {
    const asked = [
        user('Events since your last turn: [{"kind":"direct","source":"Examplealex","text":"bring wood"}]', 1800000),
        call('standby'),
        result('standby'),
    ];
    const messages = [...idleTurn(1), ...idleTurn(2), ...asked, ...idleTurn(4), ...idleTurn(5), ...idleTurn(6)];
    const out = collapseIdleTurns(messages);
    assert.ok(out.some(m => m.role === 'user' && /bring wood/.test(m.content[0].text)));
    // The runs either side are too short to fold (the newest turn always stays).
    assert.equal(out.filter(m => /earlier check-ins/.test(m.content?.[0]?.text ?? '')).length, 0);
    assert.equal(out.length, messages.length);
});
