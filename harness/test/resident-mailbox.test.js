import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MailboxStore } from '../src/comms/mailbox-store.js';

test('resident unread preview advances beyond old unread pages without marking read', t => {
    const root = mkdtempSync(path.join(tmpdir(), 'resident-mail-'));
    const box = new MailboxStore(path.join(root, 'mail.sqlite'), 'PantryBot');
    t.after(() => {
        box.close();
        rmSync(root, { recursive: true, force: true });
    });
    let cursor;
    for (let i = 0; i < 25; i++) cursor = box.receiveDM('Alex', `old request ${i}`);
    const id = box.receiveDM('Alex', 'new assignment');
    const pending = box.unreadPreview(20, 2000, cursor);
    assert.deepEqual(
        pending.map(m => m.id),
        [id],
    );
    assert.equal(pending[0].text, 'new assignment');
    assert.equal(box.unreadPreview(20, 2000).length, 20);
});
