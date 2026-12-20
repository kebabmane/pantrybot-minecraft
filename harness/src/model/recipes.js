import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { GAME_TOOLS } from './action-plan.js';
import { result, validate } from '../tools/game/schema.js';

// Saved routines: a step sequence that worked once, replayed later in a single action instead of being
// worked out again over several model calls. Steps are the same plain tool calls execute_plan accepts
// (no code); they are checked again on every run.
const MAX_RECIPES = 24;
const NAME = /^[a-z][a-z0-9_]{2,39}$/;

export function createRecipeBook(file, { now = () => Date.now() } = {}) {
    let recipes = {};
    try {
        const loaded = JSON.parse(readFileSync(file, 'utf8'));
        if (loaded?.version === 1 && loaded.recipes && typeof loaded.recipes === 'object')
            for (const [name, r] of Object.entries(loaded.recipes))
                if (NAME.test(name) && typeof r?.description === 'string' && Array.isArray(r.steps)) recipes[name] = r;
    } catch {
        recipes = {};
    }
    const save = () => {
        const temp = join(dirname(file), `.${basename(file)}.${process.pid}.tmp`);
        writeFileSync(temp, JSON.stringify({ version: 1, recipes }), { mode: 0o600 });
        renameSync(temp, file);
    };
    return {
        get names() {
            return Object.keys(recipes);
        },
        get(name) {
            return recipes[name] ?? null;
        },
        put(name, description, steps) {
            if (!NAME.test(name)) throw new Error('Recipe names are snake_case, 3-40 characters, e.g. bake_bread.');
            if (typeof description !== 'string' || !description.trim())
                throw new Error('Describe what the recipe does.');
            if (!Array.isArray(steps) || !steps.length || steps.length > 10)
                throw new Error('A recipe has 1 to 10 steps, like execute_plan.');
            for (const step of steps)
                if (
                    !GAME_TOOLS.has(step?.tool) ||
                    !step.args ||
                    typeof step.args !== 'object' ||
                    Array.isArray(step.args)
                )
                    throw new Error(
                        `Recipe steps use game tools with an args object; ${String(step?.tool)} is not allowed.`,
                    );
            if (JSON.stringify(steps).length > 65536) throw new Error('Recipe steps are too large.');
            if (!recipes[name] && Object.keys(recipes).length >= MAX_RECIPES)
                throw new Error(`At most ${MAX_RECIPES} recipes; delete one you no longer use first.`);
            recipes[name] = {
                description: description.trim().slice(0, 160),
                steps: JSON.parse(JSON.stringify(steps)),
                savedAt: now(),
                runs: recipes[name]?.runs ?? 0,
                lastResult: recipes[name]?.lastResult ?? null,
            };
            save();
        },
        ran(name, completed) {
            const r = recipes[name];
            if (!r) return;
            r.runs = (r.runs ?? 0) + 1;
            r.lastResult = completed ? 'completed' : 'stopped early';
            r.lastRunAt = now();
            save();
        },
        remove(name) {
            if (!recipes[name]) return false;
            delete recipes[name];
            save();
            return true;
        },
        context() {
            const entries = Object.entries(recipes);
            if (!entries.length) return '';
            return `\nSaved recipes (run_recipe by name; steps are fixed, so check they still fit): ${entries
                .map(
                    ([name, r]) =>
                        `${name} — ${r.description} (${r.steps.length} steps${r.runs ? `, ran ${r.runs}x, last ${r.lastResult}` : ''})`,
                )
                .join('; ')
                .slice(0, 1500)}.`;
        },
    };
}

const recipeName = { type: 'string', minLength: 3, maxLength: 40, pattern: '^[a-z][a-z0-9_]{2,39}$' };

export function createRecipeTools(book, planTool) {
    const saveParams = {
        type: 'object',
        properties: {
            name: recipeName,
            description: { type: 'string', minLength: 1, maxLength: 160 },
            steps: planTool.parameters.properties.steps,
        },
        required: ['name', 'description', 'steps'],
        additionalProperties: false,
    };
    const nameParams = {
        type: 'object',
        properties: { name: recipeName },
        required: ['name'],
        additionalProperties: false,
    };
    return [
        {
            name: 'save_recipe',
            label: 'save recipe',
            description:
                'Save a step sequence that worked (the same steps you would give execute_plan) as a named routine, e.g. bake_bread or restock_food, so next time run_recipe does it in one action. Saving again with the same name replaces it.',
            parameters: saveParams,
            async execute(_id, args) {
                // Steps are free-form tool arguments, so they are checked by the book (and again on every run).
                if (!args || typeof args !== 'object' || Object.keys(args).some(k => !(k in saveParams.properties)))
                    throw new Error('Give name, description and steps only.');
                book.put(args.name, args.description, args.steps);
                return result({ saved: args.name, steps: args.steps.length });
            },
        },
        {
            name: 'run_recipe',
            label: 'run recipe',
            description:
                'Run a saved recipe by name in one action, exactly like execute_plan with its stored steps. Stops at the first failure; inspect the results before claiming success.',
            parameters: nameParams,
            async execute(id, args, signal) {
                validate(nameParams, args);
                const recipe = book.get(args.name);
                if (!recipe)
                    throw new Error(`No recipe named ${args.name}. Saved: ${book.names.join(', ') || 'none'}.`);
                const response = await planTool.execute(id, { steps: recipe.steps }, signal);
                try {
                    book.ran(args.name, response?.details?.completed === true);
                } catch {
                    // The actions already happened; a bookkeeping write failure must not hide that.
                }
                return response;
            },
        },
        {
            name: 'delete_recipe',
            label: 'delete recipe',
            description: 'Delete a saved recipe that no longer works or is no longer useful.',
            parameters: nameParams,
            async execute(_id, args) {
                validate(nameParams, args);
                return result({ deleted: book.remove(args.name) });
            },
        },
    ];
}
