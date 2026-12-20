// Hostile mob sets shared by the reflex layer and the guard tool, so both agree on what is a threat.

export const MELEE = new Set([
    'zombie',
    'husk',
    'drowned',
    'zombie_villager',
    'silverfish',
    'endermite',
    'slime',
    'magma_cube',
    'vindicator',
    'zoglin',
    'hoglin',
    'piglin_brute',
]);
// Spiders only attack in the dark; in daylight they are neutral and attacking would provoke them.
export const NIGHT_MELEE = new Set(['spider', 'cave_spider']);
export const RANGED = new Set(['skeleton', 'stray', 'bogged', 'pillager', 'witch', 'blaze', 'breeze']);
export const AVOID = new Set([
    'creeper',
    'warden',
    'ravager',
    'elder_guardian',
    'guardian',
    'evoker',
    'wither',
    'ender_dragon',
    'ghast',
    'phantom',
    'vex',
    'creaking',
]);
export const WEAPONS = [
    'netherite_sword',
    'diamond_sword',
    'iron_sword',
    'stone_sword',
    'golden_sword',
    'wooden_sword',
    'netherite_axe',
    'diamond_axe',
    'iron_axe',
    'stone_axe',
    'golden_axe',
    'wooden_axe',
];

export const isNight = bot => {
    const time = bot.time?.timeOfDay;
    return !Number.isFinite(time) || (time >= 12500 && time <= 23500);
};

export const isHostileName = (bot, name) =>
    MELEE.has(name) || RANGED.has(name) || AVOID.has(name) || (NIGHT_MELEE.has(name) && isNight(bot));

export const bestWeapon = bot => {
    const items = bot.inventory?.items?.() ?? [];
    for (const w of WEAPONS) {
        const it = items.find(i => i.name === w);
        if (it) return it;
    }
    return null;
};
