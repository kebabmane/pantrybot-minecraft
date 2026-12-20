import { Vec3 } from 'vec3';

// Observations, not decisions: expose bounded primitive block properties so the
// model can reason about crops, doors and other stateful blocks itself.
export function blockProperties(block) {
    let properties;
    try {
        properties = block?.getProperties?.();
    } catch {
        return {};
    }
    if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return {};
    return Object.fromEntries(
        Object.entries(properties)
            .slice(0, 24)
            .filter(
                ([key, value]) =>
                    key.length <= 64 &&
                    (typeof value === 'boolean' ||
                        (typeof value === 'number' && Number.isFinite(value)) ||
                        (typeof value === 'string' && value.length <= 64)),
            ),
    );
}

export function observeApprovedCrops(bot, approved = []) {
    return approved.map(pos => {
        const block = bot.blockAt(new Vec3(pos.x, pos.y, pos.z));
        return {
            position: { ...pos },
            loaded: Boolean(block),
            ...(block ? { name: block.name, properties: blockProperties(block) } : {}),
            source: 'loaded_block_cache',
        };
    });
}
