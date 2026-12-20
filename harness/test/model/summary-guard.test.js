import test from 'node:test';
import assert from 'node:assert/strict';
import { lazyStream } from '@earendil-works/pi-ai/api/lazy';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { guardSummaryStream, isSummaryRequest } from '../../src/model/session.js';

const SUMMARY = 'You are a context summarization assistant. Your task is to read a conversation';
const MODEL = { api: 'openai-responses', provider: 'gateway', id: 'test' };
const message = (stopReason, text = 'half a summ') => ({
    role: 'assistant',
    content: [{ type: 'text', text }],
    stopReason,
    ...(stopReason === 'error' || stopReason === 'aborted' ? { errorMessage: 'upstream went away' } : {}),
});
// What pi-ai's responses provider emits: text deltas, then done (stop/length) or error (error/aborted).
function provider(final) {
    const stream = new AssistantMessageEventStream();
    queueMicrotask(() => {
        stream.push({ type: 'start', partial: message('stop', '') });
        stream.push({ type: 'text_delta', contentIndex: 0, delta: 'half a summ', partial: final });
        if (final.stopReason === 'stop' || final.stopReason === 'length')
            stream.push({ type: 'done', reason: final.stopReason, message: final });
        else stream.push({ type: 'error', reason: final.stopReason, error: final });
        stream.end();
    });
    return stream;
}
// The SDK reads summaries through its own lazy wrapper, which settles on the first done/error event.
const throughSdk = (final, onOutcome) => lazyStream(MODEL, async () => guardSummaryStream(provider(final), onOutcome));

test('only the SDK compaction prompt counts as a summary request', () => {
    assert.equal(isSummaryRequest({ systemPrompt: SUMMARY }), true);
    assert.equal(isSummaryRequest({ systemPrompt: 'You are PantryBot' }), false);
    assert.equal(isSummaryRequest({}), false);
    assert.equal(isSummaryRequest(undefined), false);
});

test('a timed-out or length-capped summary reaches the SDK as an error, never as a saved summary', async () => {
    for (const stopReason of ['aborted', 'length']) {
        const outcomes = [];
        const result = await throughSdk(message(stopReason), ok => outcomes.push(ok)).result();
        assert.equal(result.stopReason, 'error', stopReason);
        assert.deepEqual(outcomes, [false]);
    }
});

test('complete summaries and real errors pass through', async () => {
    const outcomes = [];
    const done = await throughSdk(message('stop', 'complete'), ok => outcomes.push(ok)).result();
    assert.equal(done.stopReason, 'stop');
    assert.equal(done.content[0].text, 'complete');
    const failed = await throughSdk(message('error'), ok => outcomes.push(ok)).result();
    assert.equal(failed.stopReason, 'error');
    assert.equal(failed.errorMessage, 'upstream went away');
    assert.deepEqual(outcomes, [true, false]);
});
