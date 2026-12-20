// Offline Minecraft knowledge for the running server version: recipes, mob and block drops (minecraft-data)
// plus a few hand-written facts the data does not hold (smelting, breeding foods, other ways to get things).
// No network and no free text from outside: answers come only from the bundled data and this file.
import { LURES } from '../../model/animals.js';
import { ORE_HEIGHTS } from './mining.js';
import { text } from './schema.js';

// Furnace and smoker inputs (minecraft-data has no smelting recipes).
const SMELT = {
    iron_ingot: ['raw_iron', 'iron_ore', 'deepslate_iron_ore'],
    gold_ingot: ['raw_gold', 'gold_ore', 'deepslate_gold_ore', 'nether_gold_ore'],
    copper_ingot: ['raw_copper', 'copper_ore', 'deepslate_copper_ore'],
    stone: ['cobblestone'],
    smooth_stone: ['stone'],
    glass: ['sand', 'red_sand'],
    charcoal: ['any log or wood (oak_log, birch_log, ...)'],
    brick: ['clay_ball'],
    terracotta: ['clay'],
    cooked_beef: ['beef'],
    cooked_porkchop: ['porkchop'],
    cooked_chicken: ['chicken'],
    cooked_mutton: ['mutton'],
    cooked_rabbit: ['rabbit'],
    cooked_cod: ['cod'],
    cooked_salmon: ['salmon'],
    baked_potato: ['potato'],
    dried_kelp: ['kelp'],
    green_dye: ['cactus'],
};
const FUEL =
    'Furnace fuel: coal or charcoal smelts 8 items, a log or planks 1.5, a stick 0.5, a lava bucket 100. A smoker cooks food twice as fast.';

// Ways to get things that are not a recipe, a mob drop or a block drop in the data.
const OTHER = {
    white_wool: [
        'Shear a white sheep with shears: 1-3 wool, and it regrows after the sheep eats grass.',
        'Kill a sheep: 1 wool of its colour.',
        '4 string (spiders drop it) craft 1 white wool, no table needed.',
    ],
    wool: ['Any colour: shear or kill a sheep of that colour, or dye white wool. 4 string craft white wool.'],
    string: ['Spiders and cave spiders drop 0-2 when killed.', 'Break a cobweb with a sword or shears.'],
    leather: ['Cows (and mooshrooms, horses, llamas) drop 0-2 when killed.', '4 rabbit_hide craft 1 leather.'],
    bone_meal: [
        'Craft from a bone (skeletons drop 0-2).',
        'A composter gives 1 bone meal after 7 layers of plant items (seeds, wheat, leaves, saplings...).',
    ],
    egg: ['Chickens lay one every 5-10 minutes; throwing an egg sometimes hatches a chick.'],
    milk_bucket: ['Use an empty bucket on a cow, mooshroom or goat.'],
    wheat_seeds: ['Break grass (short_grass, tall_grass): sometimes drops seeds.', 'Harvest wheat: 0-3 seeds.'],
    carrot: ['Village farms; plant one carrot to grow more.', 'Zombies rarely drop one.'],
    potato: ['Village farms; plant one potato to grow more.', 'Zombies rarely drop one.'],
    beetroot_seeds: ['Village farms and some chests; harvest beetroot for more.'],
    sugar_cane: ['Grows on dirt or sand right next to water; break the upper part and it regrows.'],
    iron_ingot: ['Iron golems drop 3-5.', 'Often in village, mineshaft and dungeon chests.'],
    bread: ['3 wheat in a row at a crafting table.'],
    flint: ['Break gravel: sometimes drops flint instead.'],
    feather: ['Chickens drop 0-2 when killed.'],
    gunpowder: ['Creepers drop 0-2 when killed.'],
    ender_pearl: ['Endermen drop 0-1 when killed.'],
    honey_bottle: [
        'Use a glass bottle on a full bee nest or beehive (place a campfire under it first to calm the bees).',
    ],
};

// Breeding: the food each animal follows (and breeds on), with a few extras lead_animal does not use.
const BREED_EXTRA = { horse: ['golden_apple', 'golden_carrot'], donkey: ['golden_apple', 'golden_carrot'] };
const BREEDING =
    'Breeding: feed two adults of the same kind their food (interact_entity while holding it); they make a baby, then must wait 5 minutes to breed again. Babies grow up in about 20 minutes. Wheat breeds cows and sheep; carrots, potatoes or beetroot breed pigs; seeds breed chickens.';

const norm = s =>
    String(s ?? '')
        .trim()
        .toLowerCase()
        .replace(/^minecraft:/, '')
        .replace(/[\s-]+/g, '_');

export function createKnowledge(ctx) {
    const { add } = ctx;
    add(
        'lookup',
        'Look up how Minecraft works on this server, from built-in game data (no internet): how to make an item (recipes, whether it needs a crafting table, furnace inputs), where to get it (which mobs and blocks drop it, other ways), what a mob or block drops, and what an animal eats and breeds on. Or, with no name, `topic` "ores", "breeding" or "smelting" for general facts. Use it when unsure how to get or make something, before giving up.',
        { name: text(64), topic: { type: 'string', enum: ['ores', 'breeding', 'smelting'] } },
        async (a, { bot: active }) => {
            const reg = active.registry;
            // A name is the question; a topic sent alongside it is ignored (models often fill every field).
            if (a.name?.trim()) a = { name: a.name };
            if (a.topic === 'ores') return { topic: 'ores', facts: ORE_HEIGHTS };
            if (a.topic === 'breeding')
                return { topic: 'breeding', facts: BREEDING, foods: { ...LURES, ...BREED_EXTRA } };
            if (a.topic === 'smelting')
                return {
                    topic: 'smelting',
                    facts: FUEL,
                    furnace: Object.fromEntries(Object.entries(SMELT).map(([out, ins]) => [out, ins.join(' / ')])),
                };
            if (!a.name)
                throw new Error('Give a name (an item, block or mob), or a topic: ores, breeding or smelting.');
            if (!reg) throw new Error('Game data is not loaded yet.');
            const key = norm(a.name);
            const item = reg.itemsByName?.[key],
                block = reg.blocksByName?.[key],
                mob = reg.entitiesByName?.[key];
            if (!item && !block && !mob && !OTHER[key]) {
                const all = [...Object.keys(reg.itemsByName ?? {}), ...Object.keys(reg.entitiesByName ?? {})];
                const parts = key.split('_').filter(p => p.length > 2);
                const close = [...new Set(all)]
                    .filter(n => n.includes(key) || (parts.length && parts.every(p => n.includes(p))))
                    .sort((p, q) => p.length - q.length)
                    .slice(0, 8);
                return {
                    name: key,
                    known: false,
                    note: close.length
                        ? `No item, block or mob is called ${key}. Close names: ${close.join(', ')}.`
                        : `No item, block or mob is called ${key}; use the in-game id, e.g. white_wool, iron_ingot, sheep.`,
                };
            }
            const out = { name: key };
            const itemName = id => reg.items?.[id]?.name ?? String(id);
            if (item) {
                const carried = new Set((active.inventory?.items?.() ?? []).map(i => i.name));
                const recipes = (reg.recipes?.[item.id] ?? []).map(r => {
                    const counts = {};
                    const cells = r.inShape ? r.inShape.flat() : (r.ingredients ?? []);
                    for (const c of cells) {
                        const id = typeof c === 'object' && c !== null ? c.id : c;
                        if (id === null || id === undefined || id < 0) continue;
                        const n = itemName(id);
                        counts[n] = (counts[n] ?? 0) + 1;
                    }
                    const rows = r.inShape?.length ?? 0,
                        cols = Math.max(0, ...(r.inShape ?? []).map(row => row.length));
                    const table = r.inShape ? rows > 2 || cols > 2 : cells.length > 4;
                    return {
                        makes: r.result?.count ?? 1,
                        from: counts,
                        needs: table ? 'crafting_table' : 'inventory (2x2) or table',
                    };
                });
                // Variants that use what you carry first (stone pickaxe: cobblestone, blackstone or deepslate).
                const have = r => Object.keys(r.from).filter(n => carried.has(n)).length;
                recipes.sort((p, q) => have(q) - have(p));
                if (recipes.length) out.craft = recipes.slice(0, 4);
                if (SMELT[key]) out.smeltFrom = SMELT[key];
                const fromMobs = [],
                    fromBlocks = [];
                for (const e of reg.entityLootArray ?? Object.values(reg.entityLoot ?? {}))
                    if (e.drops?.some(d => d.item === key)) fromMobs.push(e.entity);
                for (const b of reg.blockLootArray ?? Object.values(reg.blockLoot ?? {}))
                    if (b.block !== key && b.drops?.some(d => d.item === key && !d.silkTouch)) fromBlocks.push(b.block);
                if (fromMobs.length) out.droppedByMobs = fromMobs.slice(0, 12);
                if (fromBlocks.length) out.droppedByBlocks = fromBlocks.slice(0, 12);
                const food = reg.foodsByName?.[key];
                if (food) out.food = { hunger: food.foodPoints, saturation: food.saturation };
            }
            if (OTHER[key]) out.otherWays = OTHER[key];
            if (mob) {
                const loot = reg.entityLoot?.[key];
                if (loot?.drops?.length) out.mobDrops = [...new Set(loot.drops.map(d => d.item))];
                if (key === 'sheep')
                    out.mobDrops = [...(out.mobDrops ?? []), 'wool (its colour; shear for 1-3 without killing)'];
                const foods = LURES[key] ?? BREED_EXTRA[key];
                if (foods) {
                    out.followsAndBreedsOn = foods;
                    out.breeding = BREEDING;
                }
            }
            if (block) {
                const drops = reg.blockLoot?.[key]?.drops?.filter(d => !d.silkTouch).map(d => d.item);
                if (drops?.length) out.blockDrops = [...new Set(drops)];
                if (block.harvestTools)
                    out.harvestWith = [...new Set(Object.keys(block.harvestTools).map(itemName))].slice(0, 6);
            }
            if (Object.keys(out).length === 1)
                out.note = `${key} exists, but there is no recipe, drop or other source on record for it.`;
            return out;
        },
        { required: [] },
    );
    return {};
}
