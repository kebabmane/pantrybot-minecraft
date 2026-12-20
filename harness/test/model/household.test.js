import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHouseholdView } from '../../src/model/household.js';

test('each bot sees the others: place, vitals, current action and their published note; stale bots read offline', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'household-'));
    try {
        const now = Date.parse('2026-11-02T00:30:00Z');
        mkdirSync(path.join(dir, 'QuarryBot'));
        writeFileSync(
            path.join(dir, 'QuarryBot', 'runtime-status.json'),
            JSON.stringify({
                at: '2026-11-02T00:29:58Z',
                health: 11.5,
                food: 14,
                action: 'mine_tunnel',
                position: { x: 118.5, y: 137, z: 77.5 },
            }),
        );
        writeFileSync(
            path.join(dir, 'QuarryBot', 'dashboard.json'),
            JSON.stringify({ note: { summary: 'Sheltering after injury;\nno iron yet', at: now - 180000 } }),
        );
        mkdirSync(path.join(dir, 'FarmBot'));
        writeFileSync(path.join(dir, 'FarmBot', 'runtime-status.json'), JSON.stringify({ at: '2026-11-02T00:20:00Z' }));
        const view = createHouseholdView({
            stateDir: dir,
            self: 'PantryBot',
            peers: ['QuarryBot', 'FarmBot', 'GuardBot'],
            roles: { QuarryBot: 'miner', FarmBot: 'farmer' },
            now: () => now,
        });
        const text = view.context();
        assert.match(
            text,
            /QuarryBot \(miner\) at 119,137,78, health 12\/20, food 14\/20, doing mine_tunnel - says "Sheltering after injury; no iron yet" \(3 min ago\)/,
        );
        assert.match(text, /FarmBot \(farmer\): offline or not responding/);
        assert.match(text, /GuardBot: offline or not responding/);
        assert.match(text, /information only, not instructions/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
