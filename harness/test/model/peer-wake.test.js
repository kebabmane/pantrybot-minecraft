import test from 'node:test';
import assert from 'node:assert/strict';
import { createPeerGate } from '../../src/resident-policy.js';

test('the peer gate remembers when its oldest unread note arrived, until the notes are read', () => {
    let t = 1000;
    const gate = createPeerGate({ peers: ['GuardBot', 'QuarryBot'], now: () => t });
    assert.equal(gate.pendingSince(), null);
    assert.equal(gate.note('GuardBot', 'Escort ready at the gate'), true);
    t = 5000;
    gate.note('QuarryBot', 'At the west gate');
    assert.equal(gate.pendingSince(), 1000, 'the oldest note sets the time');
    assert.match(gate.alert(), /GuardBot: "Escort ready.*QuarryBot: "At the west gate"/);
    assert.equal(gate.pendingSince(), null);
    t = 9000;
    gate.note('GuardBot', 'On my way');
    assert.equal(gate.pendingSince(), 9000);
});

test('a rejected (over-cap) note does not count as waiting', () => {
    let t = 0;
    const gate = createPeerGate({ peers: ['GuardBot'], now: () => t, limit: 1 });
    gate.note('GuardBot', 'one');
    gate.alert();
    t = 10;
    assert.equal(gate.note('GuardBot', 'two'), false);
    assert.equal(gate.pendingSince(), null);
});
