import { openSync, readSync, fstatSync, closeSync } from 'node:fs';
import { ingest } from './learning.mjs';
if (process.argv.length !== 3) throw new Error('Usage: node readonly-telemetry.mjs /path/to/telemetry.jsonl');
// Bounded recent bytes, not the oldest 10k records. No source modification, no raw output.
const fd = openSync(process.argv[2], 'r');
let data, offset, size;
try {
    size = fstatSync(fd).size;
    offset = Math.max(0, size - 4 * 1024 * 1024);
    const bytes = Math.min(size, 4 * 1024 * 1024);
    const buffer = Buffer.alloc(bytes);
    const n = readSync(fd, buffer, 0, bytes, offset);
    data = buffer.subarray(0, n).toString('utf8');
} finally { closeSync(fd); }
const lines = data.split('\n');
if (offset) lines.shift(); // partial first line
if (lines.at(-1) !== '') lines.pop(); // incomplete final line
const selected = lines.filter(Boolean).slice(-2000);
const events = [];
let parseErrors = 0;
for (const line of selected) {
    try { events.push(JSON.parse(line)); } catch { parseErrors++; }
}
const r = ingest(events);
console.log(JSON.stringify({ source: 'read-only recent telemetry window', bytesRead: Math.min(size, 4 * 1024 * 1024), truncatedBytes: offset > 0, rowsSelected: selected.length, parseErrors, accepted: r.accepted, malformed: r.malformed, tentativeInventoryCandidates: r.candidates.length, rewardValidated: false }));
