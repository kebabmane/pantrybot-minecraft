import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSystemPrompt } from '../../src/prompt.js';

test('ordinary resident prompt includes private configured soul and privacy instructions', () => {
    const prompt = buildSystemPrompt({
        name: 'PantryBot',
        objective: 'Help family',
        gameMode: 'survival',
        team: false,
        soul: 'Persona: discreet. Never quote private DMs in public.',
        sandbox: false,
    });
    assert.match(prompt, /Persona: discreet/);
    assert.match(prompt, /Never quote private DMs in public/);
    assert.match(prompt, /Your soul\.md \(private to you\)/);
});
