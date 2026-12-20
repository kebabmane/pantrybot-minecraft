const recent = new WeakMap();
const xyz = p => p && { x: p.x, y: p.y, z: p.z };
const cell = (bot, x, y, z) =>
    bot.blockAt?.(
        bot.entity.position.offset(x - bot.entity.position.x, y - bot.entity.position.y, z - bot.entity.position.z),
    );
const solid = b => b?.boundingBox === 'block';
const full = b => solid(b) && b.shapes?.some(s => s.every((v, i) => v === [0, 0, 0, 1, 1, 1][i]));
const clear = b =>
    b &&
    b.boundingBox === 'empty' &&
    !['water', 'lava', 'fire', 'soul_fire', 'powder_snow', 'sweet_berry_bush'].includes(b.name);
const support = b =>
    solid(b) &&
    !['magma_block', 'cactus', 'campfire', 'soul_campfire'].includes(b.name) &&
    b.shapes?.some(s => s[0] === 0 && s[2] === 0 && s[3] === 1 && s[4] === 1 && s[5] === 1);

export function standingGeometry(bot, x, y, z) {
    const feet = cell(bot, x, y, z),
        head = cell(bot, x, y + 1, z),
        floor = cell(bot, x, y - 1, z);
    if (!feet || !head || !floor) return { state: 'unknown' };
    const blocks = { feet: feet.name, head: head.name, floor: floor.name };
    if (full(feet) || full(head)) return { state: 'obstructed', ...blocks };
    if (solid(feet) || solid(head) || (solid(floor) && !support(floor)))
        return { state: 'partial_geometry', ...blocks };
    if (['water', 'lava'].includes(feet.name) || ['water', 'lava'].includes(floor.name))
        return { state: 'fluid', ...blocks };
    if (clear(feet) && clear(head) && support(floor)) return { state: 'standing_space', ...blocks };
    return { state: 'not_full_standing_space', ...blocks };
}

// Physical geometry only: neither a route search nor a hidden-resource scan.
export function terrainSurvey(bot, perception, range = 24) {
    try {
        return sampleTerrain(bot, perception, range);
    } catch {
        return { unavailable: 'Terrain changed or could not be sampled; observe again' };
    }
}
function sampleTerrain(bot, perception, range) {
    if (!bot.blockAt || !perception?.isBlockVisible) return { unavailable: 'Visible terrain sampling unavailable' };
    const p = bot.entity.position,
        cx = Math.floor(p.x),
        cy = Math.floor(p.y),
        cz = Math.floor(p.z);
    const columns = new Map();
    const add = (x, z) => columns.set(`${x},${z}`, [x, z]);
    for (const d of [1, 3, 7, 14, 24].filter(d => d <= range)) {
        for (let i = 0; i < 8; i++) {
            const angle = (i * Math.PI) / 4;
            add(cx + Math.round(Math.cos(angle) * d), cz + Math.round(Math.sin(angle) * d));
        }
    }
    const standing = [],
        surfaces = [],
        unobserved = [];
    for (const [x, z] of columns.values()) {
        let found = false;
        // Only report surfaces with line of sight; null/unloaded cells stay unknown.
        for (let y = cy + 12; y >= cy - 16; y--) {
            const floor = cell(bot, x, y - 1, z);
            if (!floor || (!solid(floor) && !['water', 'lava'].includes(floor.name))) continue;
            if (!perception.isBlockVisible(bot, floor, range)) continue;
            const geometry = standingGeometry(bot, x, y, z);
            const entry = { x, y, z, support: floor.name };
            if (geometry.state === 'standing_space') standing.push(entry);
            else surfaces.push({ ...entry, state: geometry.state });
            found = true;
            break;
        }
        if (!found) unobserved.push([x, z]);
    }
    return {
        capturedAt: new Date().toISOString(),
        standing,
        surfaces,
        unobserved,
        meaning:
            'Sampled visible full-block standing spaces, not proven routes or guaranteed safety. Unobserved columns are unknown, not empty. Partial blocks may be omitted; inspect if needed.',
    };
}

export function destinationCheck(bot, target, tolerance) {
    const x = Math.floor(target.x),
        y = Math.floor(target.y),
        z = Math.floor(target.z);
    const p = bot.entity?.position;
    if (p && Math.hypot(p.x - target.x, p.y - target.y, p.z - target.z) <= tolerance + 1) return null;
    const geometry = standingGeometry(bot, x, y, z);
    if (
        geometry.state === 'partial_geometry' ||
        geometry.state === 'unknown' ||
        geometry.state === 'standing_space' ||
        geometry.state === 'fluid'
    )
        return null;
    // go_to accepts nearby positions: preserve that tolerance instead of rejecting a solid target with usable ground beside it.
    const radius = Math.ceil(tolerance + 1);
    for (let dx = -radius; dx <= radius; dx++)
        for (let dy = -radius; dy <= radius; dy++)
            for (let dz = -radius; dz <= radius; dz++) {
                if (Math.hypot(dx, dy, dz) > tolerance + 1) continue;
                const g = standingGeometry(bot, x + dx, y + dy, z + dz);
                if (['unknown', 'partial_geometry', 'standing_space', 'fluid'].includes(g.state)) return null;
            }
    return {
        target: xyz(target),
        tolerance,
        geometry,
        reason: 'No current full-block standing space within the accepted distance. Inspect terrain and choose another destination, or explicitly prepare a standing space. No walking attempted.',
    };
}

export function recordNavigation(bot, { target, stoppedAt, outcome }) {
    const rows = recent.get(bot) ?? [];
    rows.push({
        at: new Date().toISOString(),
        target: xyz(target),
        stoppedAt: xyz(stoppedAt ?? bot.entity?.position),
        outcome,
    });
    recent.set(bot, rows.slice(-12));
}
export function navigationHistory(bot) {
    return (recent.get(bot) ?? []).filter(r => Date.now() - Date.parse(r.at) < 30 * 60 * 1000).map(r => ({ ...r }));
}
