// Offline replay of the SAME shadow recorder as the harness; no weights, reward or model reflection.
import { createExperienceMemory } from '../harness/src/model/experience-memory.js';
export { createExperienceMemory } from '../harness/src/model/experience-memory.js';

export function ingest(events) {
    if (!Array.isArray(events)) throw new TypeError('events must be an array');
    let clock = 0, accepted = 0, malformed = 0, last = -Infinity;
    const memory = createExperienceMemory({ enabled: true, epoch: 'offline-replay', clock: () => clock });
    for (const e of events.slice(-2000)) {
        const at = typeof e?.time === 'string' ? Date.parse(e.time) : NaN;
        if (!Number.isFinite(at)) { malformed++; continue; }
        if (at < last) { memory.resetEpoch('offline-replay'); malformed++; continue; }
        clock = at; last = at; accepted++;
        memory.record(e);
    }
    return { schema: 'experience-shadow-v1', accepted, malformed, candidates: memory.inspect().candidates, rewardValidated: false };
}
