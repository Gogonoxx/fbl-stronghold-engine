/**
 * Stronghold Building Recipes — automation engine.
 *
 * ARCHITECTURE (Hybrid: code-owned preset + user-owned state)
 *
 * Buildings in the fbl-core-game compendium have canonical names (Bakery,
 * Mine, Field, ...). Players drag them onto the stronghold sheet as-is — the
 * names are never user-invented. We exploit that:
 *
 *   - PRESET (in this file, never persisted): inputs, outputs, max cap,
 *     working quarters, expected staff, talent hint. Comes straight from the
 *     book. Updates automatically with module updates — no migrations.
 *   - USER STATE (flag on the item, minimal): { active, target }. The only
 *     two things a player can change from the sheet. Persists across sessions.
 *
 * getEffectiveRecipe(item) merges the two at call time. That means:
 *   - community installs are instant: no backfill, no migration
 *   - recipe rule updates auto-propagate to every existing stronghold
 *   - we can never run into "expectedStaff: undefined" from a stale flag
 *
 * Output item names (e.g. "Bread") must match item names available in the
 * world or in a compendium. When the recipe runs we look up matching items
 * in the stronghold's gear, decrement inputs, and increment outputs.
 */

import { decode, QUARTERS, QUARTER_DAY_SECONDS, DAY_SECONDS, DAYS_IN_YEAR } from "./calendar.js";
import { paySalariesForStronghold } from "./stronghold-salaries.js";
import { addCohort, tickSpoilageForStronghold } from "./stronghold-spoilage.js";
import {
	runHirelingOnce,
	checkHirelingWeeklyReminder,
	countOvertimeHirelings,
} from "./stronghold-hirelings.js";

const FLAG_SCOPE = "fbl-stronghold-engine";
const FLAG_STATE = "state";           // user-owned: { active, target }
const FLAG_LAST_TICK = "lastTickedQuarter";     // legacy: "Y:D:Q" string
const FLAG_LAST_TICK_T = "lastTickedQuarterT";  // new: absolute quarter index (number)

/**
 * Library of preset recipes keyed by building name (case-insensitive).
 * Add a new entry here to automate a new building — no per-item migration
 * needed, the change goes live for every existing stronghold on next tick.
 */
/**
 * Recipe presets are copied as-literally-as-possible from the book.
 * Talent names are ONLY set when the book explicitly names a required talent
 * (Chef for Bakery, Smith for Forge, Tailor for Tailor Shop, Tanner for Tannery).
 * For other buildings the book names only a hireling — no talent. PCs can
 * always staff regardless of talent (the book's wording: "PC or hireling").
 */
export const PRESET_RECIPES = {
	bakery: {
		max: 12,
		inputs: { Flour: 1 },
		outputs: { Bread: 1 },
		workingQuarters: ["morning", "day"],
		// expectedStaff matches hireling names (case-insensitive partial).
		// PC staffing is always allowed; we can't verify talents automatically.
		expectedStaff: ["baker"],
		staffTalentHint: "Chef",
	},
	forge: {
		max: 12,
		inputs: { "Iron Ore": 1 },
		outputs: { Iron: 1 },
		workingQuarters: ["morning", "day"],
		expectedStaff: ["smith"],
		staffTalentHint: "Smith",
	},
	mill: {
		max: 12,
		inputs: { Grain: 1 },
		outputs: { Flour: 1 },
		workingQuarters: ["morning", "day"],
		// Book says "a PC or a Miller" — no talent named.
		expectedStaff: ["miller"],
	},
	inn: {
		max: 12,
		// Either Meat OR Vegetables → Field Ration (book: "FOOD").
		inputsAny: [{ Meat: 1 }, { Vegetables: 1 }],
		outputs: { "Field Ration": 1 },
		workingQuarters: ["morning", "day"],
		// Book says "a PC or the Innkeeper hireling" — no talent named.
		expectedStaff: ["innkeeper"],
	},
	"tailor shop": {
		max: 12,
		inputs: { Wool: 1 },
		outputs: { Cloth: 1 },
		workingQuarters: ["morning", "day"],
		expectedStaff: ["tailor"],
		staffTalentHint: "Tailor",
	},
	tannery: {
		max: 12,
		inputs: { Pelt: 1 },
		outputs: { Leather: 1 },
		workingQuarters: ["morning", "day"],
		expectedStaff: ["tanner"],
		staffTalentHint: "Tanner",
	},
	quarry: {
		// Book: "Up to a dozen people can work in the QUARRY at the same time.
		// Each worker produces two units of STONE per Quarter Day." No talent
		// required, but the book lists a Quarry Worker hireling whose entry
		// reads "Works in the QUARRY". So we warn when neither a Quarry Worker
		// hireling is present nor a PC is assumed to be doing it.
		max: 24,
		inputs: {},
		outputs: { Stone: 1 },
		workingQuarters: ["morning", "day"],
		expectedStaff: ["quarry worker"],
		// staffTalentHint deliberately omitted — no talent in the book.
	},
	field: {
		// Book PHB p.168: "At one occasion during the FALL, you can harvest
		// 300 units of GRAIN. The work takes one week and can be done by a PC
		// or a FARMER hireling." TIME: One month (= the build time, handled
		// fictionally by the GM, not by us).
		// We model this as a year-event, NOT a per-quarter recipe: at the
		// Harvest Day festival (last day of Summerwane in our canon), every
		// active Field on the stronghold yields 300 Grain × Number, provided
		// a Farmer hireling is staffed (or the player asserts a PC did the
		// work — soft warning when no Farmer is present).
		max: 300,                       // displayed in the sheet (yearly output)
		workingQuarters: [],            // never produces per quarter
		yearly: {
			triggerFestival: "harvestday",
			outputs: { Grain: 300 },
		},
		// Soft staff hint: shown only when the player toggles Field active
		// without a Farmer in the stronghold. The harvest itself is NOT gated
		// on staffing — players are assumed to handle the work themselves
		// fictionally if no Farmer is hired.
		expectedStaff: ["farmer"],
		staffOnlyHint: true,            // never block harvest, only hint on toggle
	},
	sheepfold: {
		// Book PHB p.172 (verified): "Twice per year, the sheep can be sheared
		// by a PC or a FARMER. This takes one Quarter Day and gives two units
		// of WOOL per sheep in the herd. You can slaughter the sheep at any
		// time. This gives you five units of MEAT per sheep. D6 lambs are
		// born in the SHEEPFOLD each year." Up to a dozen sheep.
		// Shearing fires at Springturn (start of spring) and Fallturn (start
		// of fall) — house-canon dates we already chose for Pasture's
		// awakening cycle.
		max: 12,
		workingQuarters: [],
		livestock: {
			animal: "Sheep",
			young: { singular: "lamb", plural: "lambs" },
			capacityPerBuilding: 12,
			slaughter: { Meat: 5 },
			birthYearly: {
				triggerFestival: "awakeningday",
				diceFormula: "1d6",
				requiresBull: false,
			},
			// Per-animal shear tracking. The herd is split into "available
			// (ready to shear)" and "cooldown cohorts (sheared, regrowing)".
			// Newborn / freshly bought animals start in available. Players
			// trigger shearing manually via the sheet button — and only
			// available sheep are sheared, going into a fresh cooldown
			// cohort that becomes available again after `cooldownDays`.
			shearable: {
				outputs: { Wool: 2 }, // per sheep, per shearing
				cooldownDays: 182,    // ~6 months
			},
		},
		expectedStaff: ["farmer"],
		staffOnlyHint: true,
	},
	pigsty: {
		// Book PHB p.171 (verified): "You can slaughter the pigs at any time.
		// This gives six units of MEAT per pig. 1d36 piglets are born in the
		// PIGSTY each year." Up to a dozen pigs.
		max: 12,
		workingQuarters: [],
		livestock: {
			animal: "Pig",
			young: { singular: "piglet", plural: "piglets" },
			capacityPerBuilding: 12,
			slaughter: { Meat: 6 },
			birthYearly: {
				triggerFestival: "awakeningday",
				diceFormula: "1d36",
				requiresBull: false,
			},
		},
		expectedStaff: ["farmer"],
		staffOnlyHint: true,
	},
	pasture: {
		// Book PHB p.170: "The cows need to be tended to daily. Once per day,
		// a PC or a FARMER can milk the cows. This takes a Quarter Day and
		// gives one unit of FOOD per cow. You can slaughter cows at any time,
		// and this provides eight units of MEAT per cow. If you have a bull,
		// D6 calves are born in the PASTURE each year." Up to 12 cows per
		// Pasture.
		// Tracking: cow count lives on a "Cow" item in the stronghold's gear
		// (FBL system convention). Building flag stores `hasBull` boolean.
		max: 12,
		workingQuarters: [],
		livestock: {
			animal: "Cow",
			young: { singular: "calf", plural: "calves" },
			capacityPerBuilding: 12,
			daily: { Quarter: "morning", outputs: { "Field Ration": 1 } }, // per cow
			slaughter: { Meat: 8 },                                        // per cow
			birthYearly: {
				triggerFestival: "awakeningday",
				diceFormula: "1d6",
				requiresBull: true,
			},
		},
		expectedStaff: ["farmer"],
		staffOnlyHint: true,
	},
	garden: {
		// Book PHB p.169 (verified): "During the Summer and Spring, you can
		// harvest 10 units of VEGETABLES or HERBS per week from the GARDEN.
		// The work takes one Quarter Day and can be carried out by a PC or a
		// FARMER."
		// Output is splittable: the player can choose how much of the weekly
		// 10 goes to Vegetables vs Herbs. Multiple gardens (Number > 1) share
		// a single split with the cap scaling linearly (e.g. 2 gardens = 20).
		max: 10,
		workingQuarters: [],
		weekly: {
			activeSeasons: ["spring", "summer"],
			// Split: total per-building budget distributed across these outputs.
			splittableOutputs: [
				{ name: "Vegetables", stateKey: "veggiesPerWeek", default: 10 },
				{ name: "Herbs", stateKey: "herbsPerWeek", default: 0 },
			],
			totalPerBuilding: 10,
		},
		expectedStaff: ["farmer"],
		staffOnlyHint: true,
	},
	mine: {
		// Book: "Up to a dozen people can work in the MINE at the same time.
		// Each miner produces two units of IRON ORE per Quarter Day." Workers
		// are needed — PC or Miner hireling.
		max: 24,
		inputs: {},
		outputs: { "Iron Ore": 1 },
		workingQuarters: ["morning", "day"],
		expectedStaff: ["miner"],
		// Book: "Roll one Gear Die for each week of work" — handled by a
		// weekly chat reminder. See WEEKLY_REMINDERS below.
		weeklyReminder: "collapseCheck",
		// Compendium link to the canonical Mine item — rendered into chat
		// cards and reminders so players can open the rule text in one click.
		referenceUuid: "Item.EhcqfI6CS3CXMZzt",
	},
};

/**
 * Weekly chat-card reminders. Fired on the same day-of-week as when the
 * building first started producing (= 7 days after the building's first
 * tick, then every 7 days after).
 */
export const WEEKLY_REMINDERS = {
	collapseCheck: {
		title: "FBLSE.STRONGHOLD.REMINDER.MINE_COLLAPSE_TITLE",
		body: "FBLSE.STRONGHOLD.REMINDER.MINE_COLLAPSE_BODY",
	},
};

export function getPresetForBuildingName(name) {
	if (!name) return null;
	const key = name.trim().toLowerCase();
	return PRESET_RECIPES[key] ?? null;
}

export function getUserState(buildingItem) {
	return buildingItem.getFlag(FLAG_SCOPE, FLAG_STATE) ?? null;
}

export async function setUserState(buildingItem, state) {
	return buildingItem.setFlag(FLAG_SCOPE, FLAG_STATE, state);
}

export async function patchUserState(buildingItem, patch) {
	const current = getUserState(buildingItem) ?? {};
	return setUserState(buildingItem, { ...current, ...patch });
}

/**
 * Resolve the effective recipe for a building: preset (by name) merged with
 * user state (flag). Returns null for unknown buildings — those don't get
 * automation UI and are ignored by the tick engine.
 *
 * Number scaling: a building with `system.quantity = N` represents N copies
 * (e.g. two Bakeries). max and target both scale linearly with N.
 */
export function getEffectiveRecipe(buildingItem) {
	const preset = getPresetForBuildingName(buildingItem.name);
	if (!preset) return null;
	const state = getUserState(buildingItem) ?? {};
	const count = Math.max(1, Number(buildingItem.system?.quantity ?? 1));
	// Yearly-only buildings (Field) have no per-quarter cap — they fire once
	// per year on a festival day. We still expose a meaningful max/target so
	// the sheet UI shows something sensible: max = yearly output × count.
	const baseMax = preset.max ?? 0;
	const scaledMax = baseMax * count;
	const userTarget = state.target ?? scaledMax;

	// Resolve splittable weekly outputs (e.g. Garden: Vegetables vs Herbs).
	// State stores per-output amounts under their `stateKey`, summing to the
	// scaled cap. Defaults pick up the recipe's defaults on first use.
	let splitState = null;
	if (preset.weekly?.splittableOutputs) {
		const totalCap = preset.weekly.totalPerBuilding * count;
		const split = {};
		let consumed = 0;
		// First pass: pull whatever the user has set (clamped, summing only up
		// to the cap so a stale state can't exceed the budget).
		for (const out of preset.weekly.splittableOutputs) {
			const raw = state[out.stateKey];
			const fallback = (raw === undefined) ? out.default * count : Number(raw);
			const remaining = Math.max(0, totalCap - consumed);
			const v = Math.max(0, Math.min(remaining, Math.floor(fallback) || 0));
			split[out.stateKey] = v;
			consumed += v;
		}
		splitState = { totalCap, split };
	}

	return {
		...preset,
		count,
		max: scaledMax,
		active: state.active ?? false,
		target: Math.min(userTarget, scaledMax),
		splitState,
	};
}

/**
 * Read the current livestock count for a stronghold from the named gear item.
 * Returns 0 if no such item exists. The gear item is the source of truth —
 * the building only stores the bull flag separately.
 */
export function getLivestockCount(stronghold, animalName) {
	const item = stronghold.items.find((i) =>
		i.name?.trim().toLowerCase() === animalName.trim().toLowerCase(),
	);
	if (!item) return 0;
	return Math.max(0, Number(item.system?.quantity ?? 0));
}

/**
 * Set the livestock count to a specific value. Creates the item from a
 * compendium template if it doesn't exist. Deletes it when target is 0 to
 * keep the gear list clean.
 */
export async function setLivestockCount(stronghold, animalName, target) {
	const clamped = Math.max(0, Math.floor(Number(target) || 0));
	const existing = stronghold.items.find((i) =>
		i.name?.trim().toLowerCase() === animalName.trim().toLowerCase(),
	);
	if (clamped === 0) {
		// Re-check the live collection right before deleting — a parallel
		// click or hook may have already removed it.
		if (existing && stronghold.items.get(existing.id)) {
			try {
				await existing.delete();
			} catch (err) {
				// Race: the item was deleted between our check and the call.
				// Treat as success since the desired end-state (count = 0)
				// is achieved.
				if (!String(err?.message ?? "").includes("does not exist")) throw err;
			}
		}
		return 0;
	}
	if (existing) {
		await existing.update({ "system.quantity": clamped });
		return clamped;
	}
	const template = await findItemTemplate(animalName);
	if (!template) {
		ui.notifications?.warn(
			game.i18n.format("FBLSE.STRONGHOLD.MISSING_TEMPLATE", { name: animalName }),
		);
		return 0;
	}
	template.system = template.system ?? {};
	template.system.quantity = clamped;
	delete template._id;
	await stronghold.createEmbeddedDocuments("Item", [template]);
	return clamped;
}

/**
 * Slaughter a number of animals at a building. Reduces the herd by `amount`
 * (clamped to current count) and adds the configured meat output. Posts a
 * styled chat card showing the result.
 *
 * Used by the slaughter button in the building row.
 */
export async function slaughterLivestock(stronghold, buildingItem, amount) {
	const recipe = getEffectiveRecipe(buildingItem);
	const slaughter = recipe?.livestock?.slaughter;
	if (!slaughter) return;

	const animalName = recipe.livestock.animal;
	const current = getLivestockCount(stronghold, animalName);
	const n = Math.max(0, Math.min(current, Math.floor(Number(amount) || 0)));
	if (n <= 0) return;

	await setLivestockCount(stronghold, animalName, current - n);

	const outputsParts = [];
	for (const [name, perHead] of Object.entries(slaughter)) {
		const total = perHead * n;
		await incrementItem(stronghold, name, total);
		outputsParts.push(`${total} ${name}`);
	}

	const title = game.i18n.format("FBLSE.STRONGHOLD.LIVESTOCK.SLAUGHTER_TITLE", {
		building: buildingItem.name,
	});
	const intro = game.i18n.format("FBLSE.STRONGHOLD.LIVESTOCK.SLAUGHTER_INTRO", {
		stronghold: stronghold.name,
		count: n,
		animal: animalName.toLowerCase() + (n === 1 ? "" : "s"),
	});

	await ChatMessage.create({
		content: `
			<div class="forbidden-lands chat-item">
				<div class="border">
					<div class="link-header">
						<h3><span class="fbl-swords">x</span>&nbsp;${title}</h3>
					</div>
					<p>${intro}</p>
					<p><b>${game.i18n.localize("FBLSE.PRODUCTION.DIGEST_OUTPUTS")}:</b> ${outputsParts.join(", ")}</p>
				</div>
			</div>
		`,
	});
}

/**
 * Find an item on the stronghold actor by case-insensitive name.
 * Returns the first match (Items are usually unique by name on a stronghold).
 */
function findItemByName(stronghold, name) {
	const target = name.trim().toLowerCase();
	return stronghold.items.find((i) => i.name?.trim().toLowerCase() === target) ?? null;
}

/**
 * Find an item template in the world or in the fbl-core-game compendium so
 * we can clone it onto the stronghold when we need to create an output item.
 * Returns a plain object suitable for Item.create or null if nothing found.
 */
async function findItemTemplate(name) {
	// World items first
	const worldMatch = game.items?.find((i) => i.name?.trim().toLowerCase() === name.trim().toLowerCase());
	if (worldMatch) return worldMatch.toObject();

	// Then walk the system + module compendiums for an item with this name.
	const packs = game.packs.filter((p) => p.metadata.type === "Item");
	for (const pack of packs) {
		const index = await pack.getIndex();
		const entry = index.find((e) => e.name?.trim().toLowerCase() === name.trim().toLowerCase());
		if (entry) {
			const doc = await pack.getDocument(entry._id);
			if (doc) return doc.toObject();
		}
	}
	return null;
}

/**
 * Does the stronghold have a hireling whose name matches any of the expected
 * staff substrings? Case-insensitive partial match so "baker" finds
 * "Hireling - Baker".
 */
function hasMatchingHireling(stronghold, expectedStaff) {
	if (!expectedStaff?.length) return true; // no requirement = always ok
	const names = stronghold.items
		.filter((i) => i.type === "hireling")
		.map((i) => i.name?.toLowerCase() ?? "");
	return expectedStaff.some((needle) =>
		names.some((n) => n.includes(needle.toLowerCase())),
	);
}

async function decrementItem(stronghold, name, amount) {
	const item = findItemByName(stronghold, name);
	if (!item) return 0;
	const have = Number(item.system?.quantity ?? 1);
	const taken = Math.min(have, amount);
	const remaining = have - taken;
	if (remaining <= 0) {
		await item.delete();
	} else {
		await item.update({ "system.quantity": remaining });
	}
	return taken;
}

export async function incrementItem(stronghold, name, amount) {
	const existing = findItemByName(stronghold, name);
	let result;
	if (existing) {
		const have = Number(existing.system?.quantity ?? 1);
		await existing.update({ "system.quantity": have + amount });
		result = existing;
	} else {
		const template = await findItemTemplate(name);
		if (!template) {
			ui.notifications?.warn(
				game.i18n.format("FBLSE.STRONGHOLD.MISSING_TEMPLATE", { name }),
			);
			return null;
		}
		template.system = template.system ?? {};
		template.system.quantity = amount;
		delete template._id;
		const [created] = await stronghold.createEmbeddedDocuments("Item", [template]);
		result = created;
	}
	// Record a cohort so the spoilage engine knows when this batch was made.
	await addCohort(stronghold, name, amount);
	return result;
}

/**
 * Resolve a recipe's effective input set for this stronghold. Handles two
 * shapes:
 *   - inputs: {Name: perRun}                      — all required together
 *   - inputsAny: [{A:1}, {B:1}]                   — first available variant wins
 *
 * Returns { inputs: {Name: perRun}, maxRuns: number } where maxRuns is how
 * many times the recipe can run given current stocks. 0 means no-op.
 */
function resolveInputs(stronghold, recipe) {
	const variants = Array.isArray(recipe.inputsAny) && recipe.inputsAny.length
		? recipe.inputsAny
		: [recipe.inputs ?? {}];

	let best = { inputs: {}, maxRuns: 0 };
	let anyInputRequired = false;
	for (const variant of variants) {
		const names = Object.keys(variant);
		if (names.length === 0) {
			// No-input recipe (e.g. Quarry). Runs are gated by target only.
			return { inputs: {}, maxRuns: Infinity };
		}
		anyInputRequired = true;
		let runs = Infinity;
		for (const name of names) {
			const item = findItemByName(stronghold, name);
			const have = item ? Number(item.system?.quantity ?? 0) : 0;
			const need = Number(variant[name]) || 1;
			runs = Math.min(runs, Math.floor(have / need));
		}
		if (runs > best.maxRuns) best = { inputs: variant, maxRuns: runs };
	}
	if (!anyInputRequired) return { inputs: {}, maxRuns: Infinity };
	return best;
}

/**
 * Run a single building's recipe for one Quarter Day.
 * Returns a line-report object (or null for no-op) that the caller aggregates
 * into one chat message per stronghold per quarter. No chat output from here.
 */
async function runRecipeOnce(stronghold, buildingItem, quarter) {
	const recipe = getEffectiveRecipe(buildingItem);
	if (!recipe?.active) return null;

	// Official FBL Overtime ("Work Hours" rule, PHB p.163): a hireling can
	// work a third Quarter Day (Evening) for double pay. We pair one
	// overtime-hireling-unit with one building copy: only `min(overtimes,
	// buildings)` building copies actually run in Evening.
	const baseQuarters = recipe.workingQuarters ?? [];
	const buildingCount = Math.max(1, recipe.count ?? 1);
	const overtimeUnits = countOvertimeHirelings(stronghold, recipe.expectedStaff);
	const overtimePairs = Math.min(overtimeUnits, buildingCount);

	let activeBuildingsThisQuarter;
	if (baseQuarters.includes(quarter)) {
		activeBuildingsThisQuarter = buildingCount;
	} else if (quarter === "evening" && overtimePairs > 0) {
		activeBuildingsThisQuarter = overtimePairs;
	} else {
		return null;
	}

	// Per-building cap (`recipe.max` is already × buildingCount from
	// getEffectiveRecipe; per-copy cap is therefore max / buildingCount).
	const perBuildingMax = Math.floor((recipe.max ?? 0) / buildingCount);
	const target = Number(recipe.target ?? recipe.max ?? 0);
	const perBuildingTarget = Math.floor(target / buildingCount);
	const perBuildingCap = Math.max(0, Math.min(perBuildingTarget, perBuildingMax));
	const cap = perBuildingCap * activeBuildingsThisQuarter;
	if (cap <= 0) return null;

	const { inputs: chosenInputs, maxRuns } = resolveInputs(stronghold, recipe);
	const runs = Math.min(cap, maxRuns);
	if (runs <= 0) {
		return { building: buildingItem.name, kind: "idle" };
	}

	for (const [name, perRun] of Object.entries(chosenInputs)) {
		await decrementItem(stronghold, name, runs * Number(perRun));
	}
	for (const [name, perRun] of Object.entries(recipe.outputs ?? {})) {
		await incrementItem(stronghold, name, runs * Number(perRun));
	}

	const inputsStr = Object.keys(chosenInputs).length
		? Object.entries(chosenInputs).map(([n, v]) => `${runs * v} ${n}`).join(", ")
		: null;
	const outputsStr = Object.entries(recipe.outputs ?? {}).map(([n, v]) => `${runs * v} ${n}`).join(", ");
	return {
		building: buildingItem.name,
		kind: "produced",
		inputsStr,
		outputsStr,
		runs,
	};
}

/**
 * Tick all strongholds. Called whenever worldTime changes. Catches up any
 * quarters that were skipped (e.g. "+1 day" jumped over 4 quarters) by
 * replaying each missed quarter in order.
 *
 * Per-stronghold dedup via lastTickedQuarterT (absolute quarter index).
 *
 * Safety cap: if more than MAX_CATCHUP quarters have passed (e.g. first
 * install on a long-running world), we skip the catch-up and jump straight
 * to the current quarter to avoid flooding the chat.
 */
const MAX_CATCHUP = 16; // 4 days' worth

export async function tickAllStrongholds() {
	if (!game.user.isGM) return;
	const nowT = Math.floor(game.time.worldTime / QUARTER_DAY_SECONDS);

	for (const actor of game.actors) {
		if (actor.type !== "stronghold") continue;

		let last = actor.getFlag(FLAG_SCOPE, FLAG_LAST_TICK_T);
		if (typeof last !== "number") {
			// First tick ever for this stronghold — start from the current quarter
			// so we don't accidentally replay the world's entire history.
			last = nowT - 1;
		}

		// Replay each missed quarter, in order. Cap to avoid spam.
		const gap = nowT - last;
		if (gap <= 0) continue;
		const start = gap > MAX_CATCHUP ? nowT - 1 : last;

		for (let t = start + 1; t <= nowT; t++) {
			const quarterAtT = QUARTERS[((t % 4) + 4) % 4];
			// Salaries fire at Morning only (daily). Spoilage runs every quarter
			// so cohorts age in 6-hour increments — fish caught in the evening
			// doesn't spoil overnight, it lasts a full day from when it arrived.
			if (quarterAtT === "morning") {
				const dayIndex = Math.floor(t / 4);
				await paySalariesForStronghold(actor, dayIndex);
			}
			await tickSpoilageForStronghold(actor, t);
			const buildings = actor.items.filter((i) => i.type === "building");
			const reports = [];
			const births = [];
			for (const b of buildings) {
				const r = await runRecipeOnce(actor, b, quarterAtT);
				if (r) reports.push(r);
				await checkWeeklyReminder(actor, b, t);
				await checkYearlyEvent(actor, b, t);
				const wh = await checkWeeklyHarvest(actor, b, t);
				if (wh) reports.push(wh);
				const lh = await checkLivestockDaily(actor, b, t);
				if (lh) reports.push(lh);
				const lb = await checkLivestockBirths(actor, b, t);
				if (lb) births.push(lb);
			}
			// Wilderness-deployed hirelings (Hunter, Lumberjack) — produce
			// directly without a building.
			const hirelings = actor.items.filter((i) => i.type === "hireling");
			for (const h of hirelings) {
				const r = await runHirelingOnce(actor, h, quarterAtT, incrementItem);
				if (r) reports.push(r);
				await checkHirelingWeeklyReminder(actor, h, t);
			}
			if (reports.length) {
				await postQuarterSummary(actor, quarterAtT, reports, t);
			}
			if (births.length) {
				await postBirthSummary(actor, births);
			}
			await checkStrongholdEventReminder(actor, t);
		}
		await actor.setFlag(FLAG_SCOPE, FLAG_LAST_TICK_T, nowT);
	}
}

/**
 * Stronghold-level weekly event reminder (PHB p.176, "Events at the Stronghold").
 * Fires once per 28 quarters (1 week) per stronghold, posting a short card
 * with a clickable link to the official Roll Table from fbl-core-game so
 * the GM can roll directly from chat.
 *
 * Per the book: "the GM should only roll on this table when your stronghold
 * is guarded". We don't enforce that — just remind. The Reputation modifier
 * and any building-based modifiers (Fireplace, Gallows) are mentioned in
 * the card body so the GM has them at hand.
 */
// World-instantiated RollTable (imported from fbl-core-game's Adventure
// compendium). The bare "RollTable.<id>" form resolves against game.tables.
const STRONGHOLD_EVENT_TABLE_UUID = "RollTable.AoMCdnvZmHaGpKK6";

async function checkStrongholdEventReminder(stronghold, absoluteQuarter) {
	if (!game.settings.get("fbl-stronghold-engine", "strongholdEventReminder")) return;

	const days = Math.max(1, Number(game.settings.get("fbl-stronghold-engine", "strongholdEventReminderDays")) || 7);
	const intervalQuarters = days * 4;
	const lastFired = stronghold.getFlag(FLAG_SCOPE, "lastEventReminderQ");

	// First tick: anchor to "now" so the reminder fires after a full interval,
	// not instantly when the world starts up.
	if (typeof lastFired !== "number") {
		await stronghold.setFlag(FLAG_SCOPE, "lastEventReminderQ", absoluteQuarter);
		return;
	}

	if (absoluteQuarter - lastFired < intervalQuarters) return;
	await stronghold.setFlag(FLAG_SCOPE, "lastEventReminderQ", absoluteQuarter);

	const title = game.i18n.format("FBLSE.STRONGHOLD.EVENT_REMINDER_TITLE", {
		stronghold: stronghold.name,
	});
	const body = game.i18n.localize("FBLSE.STRONGHOLD.EVENT_REMINDER_BODY");
	// Inline link — the GM clicks it to open / roll the table directly.
	const link = `@UUID[${STRONGHOLD_EVENT_TABLE_UUID}]{${game.i18n.localize("FBLSE.STRONGHOLD.EVENT_REMINDER_LINK")}}`;

	const enrich = foundry.applications?.ux?.TextEditor?.implementation?.enrichHTML
		?? TextEditor.enrichHTML;
	const enrichedLink = await enrich.call(TextEditor, link, { async: true });

	await ChatMessage.create({
		content: `
			<div class="forbidden-lands chat-item">
				<div class="border">
					<div class="link-header">
						<h3><span class="fbl-skull">l</span>&nbsp;${title}</h3>
					</div>
					<p>${body}</p>
					<p>${enrichedLink}</p>
				</div>
			</div>
		`,
	});
}

/**
 * If the building has a weeklyReminder configured and the current absolute
 * quarter index is at least 7 days (28 quarters) after the last reminder
 * (or the building's first activation), fire the reminder chat card.
 */
async function checkWeeklyReminder(stronghold, buildingItem, absoluteQuarter) {
	const recipe = getEffectiveRecipe(buildingItem);
	if (!recipe?.weeklyReminder) return;
	if (!recipe.active) return;
	const reminder = WEEKLY_REMINDERS[recipe.weeklyReminder];
	if (!reminder) return;

	// Configurable interval (default 7 days = 28 quarters).
	const days = Math.max(1, Number(game.settings.get("fbl-stronghold-engine", "mineCollapseReminderDays")) || 7);
	const intervalQuarters = days * 4;
	const lastFired = buildingItem.getFlag(FLAG_SCOPE, "lastReminderQ");

	if (typeof lastFired !== "number") {
		// First time we see an active building with a reminder: anchor the
		// counter to "now" so the first reminder fires after a full interval.
		await buildingItem.setFlag(FLAG_SCOPE, "reminderStartedAt", absoluteQuarter);
		await buildingItem.setFlag(FLAG_SCOPE, "lastReminderQ", absoluteQuarter);
		return;
	}

	if (absoluteQuarter - lastFired < intervalQuarters) return;

	await buildingItem.setFlag(FLAG_SCOPE, "lastReminderQ", absoluteQuarter);

	// Post a styled chat card following the FBL system look (.forbidden-lands
	// .chat-item .border with a skull glyph, no auto-roll button — the GM/PC
	// rolls at the table or via their character sheet).
	const title = game.i18n.localize(reminder.title);
	const refLabel = game.i18n.localize("FBLSE.STRONGHOLD.REMINDER.REFERENCE_LABEL");
	const referenceLink = recipe.referenceUuid
		? `@UUID[${recipe.referenceUuid}]{${refLabel}}`
		: "";
	const rawBody = game.i18n.format(reminder.body, {
		building: buildingItem.name,
		stronghold: stronghold.name,
		// Use the system's chat-inline glyph classes (.skullz, .sword) — those
		// are what FBL uses inside roll cards. .fbl-skull / .fbl-swords are the
		// large variants for sheet-tabs/banner headers.
		skull: '<span class="skullz">l</span>',
		swords: '<span class="sword">x</span>',
		reference: referenceLink,
	});
	// enrichHTML resolves @UUID[...] links into clickable item refs.
	const enrich = foundry.applications?.ux?.TextEditor?.implementation?.enrichHTML
		?? TextEditor.enrichHTML;
	const body = await enrich.call(TextEditor, rawBody, { async: true });

	// Public chat — the stronghold belongs to the players, they should see all
	// production / payment / reminder events.
	await ChatMessage.create({
		content: `
			<div class="forbidden-lands chat-item">
				<div class="border">
					<div class="link-header">
						<h3><span class="fbl-skull">l</span>&nbsp;${title}</h3>
					</div>
					<p>${body}</p>
				</div>
			</div>
		`,
	});
}

/**
 * Livestock daily production (Pasture: milk → Field Ration). Fires once per
 * day at the configured quarter (Morning by default). Output scales with the
 * livestock count read from the matching gear item ("Cow"). Capped at the
 * building's per-instance capacity × Number.
 */
async function checkLivestockDaily(stronghold, buildingItem, absoluteQuarter) {
	const recipe = getEffectiveRecipe(buildingItem);
	if (!recipe?.livestock?.daily) return null;
	if (!recipe.active) return null;

	const quarterAtT = QUARTERS[((absoluteQuarter % 4) + 4) % 4];
	if (quarterAtT !== recipe.livestock.daily.Quarter) return null;

	const animalName = recipe.livestock.animal;
	const headRaw = getLivestockCount(stronghold, animalName);
	const capacity = recipe.livestock.capacityPerBuilding * (recipe.count ?? 1);
	const head = Math.min(headRaw, capacity);
	if (head <= 0) return null;

	const outputs = recipe.livestock.daily.outputs ?? {};
	const outputsParts = [];
	for (const [name, perHead] of Object.entries(outputs)) {
		const total = perHead * head;
		await incrementItem(stronghold, name, total);
		outputsParts.push(`${total} ${name}`);
	}
	return {
		building: buildingItem.name,
		kind: "produced",
		inputsStr: null,
		outputsStr: outputsParts.join(", "),
		runs: head,
	};
}

/**
 * Livestock annual births. When the building is active, has a bull (or other
 * `requiresBull`-equivalent flag), and the trigger festival arrives, roll the
 * configured dice formula to determine how many newborn animals join the herd.
 * The herd is capped at building capacity × Number.
 */
async function checkLivestockBirths(stronghold, buildingItem, absoluteQuarter) {
	const recipe = getEffectiveRecipe(buildingItem);
	if (!recipe?.livestock?.birthYearly) return null;
	if (!recipe.active) return null;

	const config = recipe.livestock.birthYearly;
	const worldTime = absoluteQuarter * QUARTER_DAY_SECONDS;
	const cal = decode(worldTime);
	if (!cal.isFestival) return null;
	if (cal.festival !== config.triggerFestival) return null;
	if (cal.quarter !== "morning") return null;

	const key = `${cal.year}:${cal.festival}`;
	const lastKey = buildingItem.getFlag(FLAG_SCOPE, "lastLivestockBirthKey");
	if (lastKey === key) return null;
	await buildingItem.setFlag(FLAG_SCOPE, "lastLivestockBirthKey", key);

	if (config.requiresBull) {
		const hasBull = !!buildingItem.getFlag(FLAG_SCOPE, "hasBull");
		if (!hasBull) return null;
	}

	const animalName = recipe.livestock.animal;
	const current = getLivestockCount(stronghold, animalName);
	const capacity = recipe.livestock.capacityPerBuilding * (recipe.count ?? 1);

	const roll = await new Roll(config.diceFormula).evaluate({ async: true });
	const born = Math.max(0, Math.floor(roll.total));
	if (born <= 0) return null;

	// No cap on births — all rolled animals join the herd. Over-capacity is
	// visualised on the building row (red x/cap) and limits production /
	// further births in subsequent ticks. The GM decides whether to slaughter
	// down to capacity, build more pens, or live with overflow.
	const next = current + born;
	await setLivestockCount(stronghold, animalName, next);

	return {
		kind: "birth",
		building: buildingItem.name,
		animal: animalName,
		young: recipe.livestock.young ?? null,
		rolled: roll.total,
		formula: config.diceFormula,
		born,
		newTotal: next,
		capacity,
		overCap: next > capacity,
		festival: cal.festival,
		festivalLabel: game.i18n.localize(cal.phase.festivalLabel),
	};
}

/**
 * Livestock periodic shearing (Sheepfold: wool ×2 per year). Fires on each
 * configured festival's Morning, idempotent per Y:F pair via flag
 * `lastShearKey_<festival>`. Output scales with the live herd count
 * (post-cap). Posts a styled chat card.
 */
/**
 * Get the absolute day index for "today" (calendar-aligned).
 */
function currentDayIndex() {
	return Math.floor(game.time.worldTime / DAY_SECONDS);
}

/**
 * Returns the shear-cohort state for a building, freshly synced against the
 * current livestock count. Cohorts whose `availableAtDay` has elapsed get
 * merged back into `available`. The total of available + cooldown counts
 * is reconciled against the live herd count: positive deltas (births,
 * manual increments) bump `available`; negative deltas (slaughter,
 * manual decrements) take from `available` first, then oldest cooldowns.
 *
 * Returns { available, cooldowns: [{count, availableAtDay}, ...], total }.
 */
async function syncShearState(stronghold, buildingItem) {
	const recipe = getEffectiveRecipe(buildingItem);
	if (!recipe?.livestock?.shearable) return null;

	const today = currentDayIndex();
	const animalName = recipe.livestock.animal;
	const liveTotal = getLivestockCount(stronghold, animalName);

	const raw = buildingItem.getFlag(FLAG_SCOPE, "shearable") ?? { available: 0, cooldowns: [] };
	let available = Math.max(0, Number(raw.available) || 0);
	let cooldowns = Array.isArray(raw.cooldowns)
		? raw.cooldowns.map((c) => ({
			count: Math.max(0, Number(c.count) || 0),
			availableAtDay: Number(c.availableAtDay) || 0,
		})).filter((c) => c.count > 0)
		: [];

	// Promote elapsed cooldowns to available.
	const stillCooling = [];
	for (const c of cooldowns) {
		if (c.availableAtDay <= today) available += c.count;
		else stillCooling.push(c);
	}
	cooldowns = stillCooling;

	// Reconcile against live total.
	const tracked = available + cooldowns.reduce((s, c) => s + c.count, 0);
	const delta = liveTotal - tracked;
	if (delta > 0) {
		// New animals (births / manual increments) → all start available.
		available += delta;
	} else if (delta < 0) {
		// Removed animals (slaughter / manual decrements). Take from
		// available first (newer / less invested), then from oldest
		// cooldown cohorts.
		let need = -delta;
		const fromAvail = Math.min(available, need);
		available -= fromAvail;
		need -= fromAvail;
		// Sort cooldowns oldest first (smallest availableAtDay).
		cooldowns.sort((a, b) => a.availableAtDay - b.availableAtDay);
		while (need > 0 && cooldowns.length) {
			const c = cooldowns[0];
			const take = Math.min(c.count, need);
			c.count -= take;
			need -= take;
			if (c.count === 0) cooldowns.shift();
		}
	}

	// Persist back if anything changed.
	const persisted = { available, cooldowns };
	const sameAsRaw = JSON.stringify(persisted) === JSON.stringify({
		available: raw.available ?? 0,
		cooldowns: raw.cooldowns ?? [],
	});
	if (!sameAsRaw) {
		await buildingItem.setFlag(FLAG_SCOPE, "shearable", persisted);
	}

	return { available, cooldowns, total: liveTotal };
}

/**
 * Shear N animals from the available pool. Adds outputs to the gear, moves
 * the sheared animals into a fresh cooldown cohort. Posts a chat card.
 */
export async function shearLivestock(stronghold, buildingItem, amount) {
	const recipe = getEffectiveRecipe(buildingItem);
	const config = recipe?.livestock?.shearable;
	if (!config) return;

	const state = await syncShearState(stronghold, buildingItem);
	if (!state) return;
	const n = Math.max(0, Math.min(state.available, Math.floor(Number(amount) || 0)));
	if (n <= 0) return;

	const today = currentDayIndex();
	const animalName = recipe.livestock.animal;

	// Move N from available into a new cooldown cohort.
	const newAvailable = state.available - n;
	const newCohort = { count: n, availableAtDay: today + (config.cooldownDays || 182) };
	const newCooldowns = [...state.cooldowns, newCohort];
	await buildingItem.setFlag(FLAG_SCOPE, "shearable", {
		available: newAvailable,
		cooldowns: newCooldowns,
	});

	// Produce wool.
	const outputsParts = [];
	for (const [name, perHead] of Object.entries(config.outputs ?? {})) {
		const total = perHead * n;
		await incrementItem(stronghold, name, total);
		outputsParts.push(`${total} ${name}`);
	}

	const animalLabel = animalName.toLowerCase() + (n === 1 ? "" : "s");
	const title = game.i18n.format("FBLSE.STRONGHOLD.SHEAR_DONE_TITLE", {
		building: buildingItem.name,
	});
	const intro = game.i18n.format("FBLSE.STRONGHOLD.SHEAR_DONE_INTRO", {
		stronghold: stronghold.name,
		count: n,
		animal: animalLabel,
	});

	await ChatMessage.create({
		content: `
			<div class="forbidden-lands chat-item">
				<div class="border">
					<div class="link-header">
						<h3><span class="fbl-skull">l</span>&nbsp;${title}</h3>
					</div>
					<p>${intro}</p>
					<p><b>${game.i18n.localize("FBLSE.PRODUCTION.DIGEST_OUTPUTS")}:</b> ${outputsParts.join(", ")}</p>
				</div>
			</div>
		`,
	});
}

/**
 * Yearly events (Field harvest etc). Fires once per Year/festival pair while
 * the building is active. The trigger is the festival day named in the recipe
 * (e.g. "harvestday" for Field). We fire on Morning of that festival so the
 * harvest is in the granary before the day ends.
 *
 * Idempotency key: "Y:F" (year:festival) stored in flag `lastYearlyFiredKey`.
 */
async function checkYearlyEvent(stronghold, buildingItem, absoluteQuarter) {
	const recipe = getEffectiveRecipe(buildingItem);
	if (!recipe?.yearly) return;
	if (!recipe.active) return;

	const worldTime = absoluteQuarter * QUARTER_DAY_SECONDS;
	const cal = decode(worldTime);
	if (!cal.isFestival) return;
	if (cal.festival !== recipe.yearly.triggerFestival) return;
	// Fire on Morning only — keeps the year-event from triggering 4× across the
	// festival day's 4 quarters.
	if (cal.quarter !== "morning") return;

	const key = `${cal.year}:${cal.festival}`;
	const lastKey = buildingItem.getFlag(FLAG_SCOPE, "lastYearlyFiredKey");
	if (lastKey === key) return;
	await buildingItem.setFlag(FLAG_SCOPE, "lastYearlyFiredKey", key);

	const count = recipe.count ?? 1;
	const outputs = recipe.yearly.outputs ?? {};

	// Add the harvest to the stronghold inventory.
	const outputsStr = [];
	for (const [name, perField] of Object.entries(outputs)) {
		const total = perField * count;
		await incrementItem(stronghold, name, total);
		outputsStr.push(`${total} ${name}`);
	}

	const festivalLabel = game.i18n.localize(cal.phase.festivalLabel);
	const title = game.i18n.format("FBLSE.STRONGHOLD.YEARLY.TITLE", {
		building: buildingItem.name,
		festival: festivalLabel,
	});
	const intro = game.i18n.format("FBLSE.STRONGHOLD.YEARLY.INTRO", {
		stronghold: stronghold.name,
		count,
		building: buildingItem.name,
	});

	await ChatMessage.create({
		content: `
			<div class="forbidden-lands chat-item">
				<div class="border">
					<div class="link-header">
						<h3><span class="fbl-skull">l</span>&nbsp;${title}</h3>
					</div>
					<p>${intro}</p>
					<p><b>${game.i18n.localize("FBLSE.PRODUCTION.DIGEST_OUTPUTS")}:</b> ${outputsStr.join(", ")}</p>
				</div>
			</div>
		`,
	});
}

/**
 * Weekly harvest events (Garden, etc.). Fires every 28 quarters (= 7 days)
 * since the toggle was activated, but only when the current season is one of
 * the recipe's `activeSeasons`. If the toggle is flipped on outside the active
 * seasons, the counter still anchors and starts ticking — but no output is
 * generated until a quarter inside an active season ticks.
 *
 * State on the item:
 *   - lastWeeklyHarvestQ: absolute quarter index of the most recent harvest.
 *     Initialised on first tick when active.
 */
const QUARTERS_PER_WEEK_HARVEST = 28;

async function checkWeeklyHarvest(stronghold, buildingItem, absoluteQuarter) {
	const recipe = getEffectiveRecipe(buildingItem);
	if (!recipe?.weekly) return null;
	if (!recipe.active) return null;

	const last = buildingItem.getFlag(FLAG_SCOPE, "lastWeeklyHarvestQ");

	// First tick after activation: anchor "now" so the first harvest fires
	// after a full week — never instantly on toggle.
	if (typeof last !== "number") {
		await buildingItem.setFlag(FLAG_SCOPE, "lastWeeklyHarvestQ", absoluteQuarter);
		return null;
	}

	if (absoluteQuarter - last < QUARTERS_PER_WEEK_HARVEST) return null;

	// We owe at least one harvest. Check current season — if outside active
	// seasons, push the anchor forward to "now" so the counter doesn't
	// accumulate dormant weeks (no winter-binge harvest in spring).
	const worldTime = absoluteQuarter * QUARTER_DAY_SECONDS;
	const cal = decode(worldTime);
	if (!recipe.weekly.activeSeasons.includes(cal.season)) {
		await buildingItem.setFlag(FLAG_SCOPE, "lastWeeklyHarvestQ", absoluteQuarter);
		return null;
	}

	// In-season harvest. Cap to one harvest per tick to avoid spammy catch-up
	// on big calendar jumps. Anchor advances exactly one week.
	await buildingItem.setFlag(FLAG_SCOPE, "lastWeeklyHarvestQ", last + QUARTERS_PER_WEEK_HARVEST);

	const count = recipe.count ?? 1;
	const outputsParts = [];

	if (recipe.weekly.splittableOutputs) {
		// Split mode (Garden): use the per-output amounts from splitState.
		const split = recipe.splitState?.split ?? {};
		for (const out of recipe.weekly.splittableOutputs) {
			const total = split[out.stateKey] ?? 0;
			if (total <= 0) continue;
			await incrementItem(stronghold, out.name, total);
			outputsParts.push(`${total} ${out.name}`);
		}
	} else {
		const outputs = recipe.weekly.outputs ?? {};
		for (const [name, perBuilding] of Object.entries(outputs)) {
			const total = perBuilding * count;
			await incrementItem(stronghold, name, total);
			outputsParts.push(`${total} ${name}`);
		}
	}

	if (outputsParts.length === 0) return null;

	// Return a "produced" report so the regular quarter/daily/weekly digest
	// system aggregates this into the same chat card as the rest of the
	// stronghold output. No standalone weekly-card spam.
	return {
		building: buildingItem.name,
		kind: "produced",
		inputsStr: null,
		outputsStr: outputsParts.join(", "),
		runs: 1,
	};
}

/**
 * Yearly events (Field harvest etc). Fires once per Year/festival pair while
 *   - "off"     → no chat output
 *   - "quarter" → post a public card every quarter (default)
 *   - "daily"   → buffer 4 quarters into one daily digest
 *   - "weekly"  → buffer 28 quarters (7 days) into one weekly digest
 */
async function postQuarterSummary(stronghold, quarter, reports, absoluteQuarter) {
	const mode = game.settings.get("fbl-stronghold-engine", "productionChat");
	if (mode === "off") return;

	if (mode === "daily" || mode === "weekly") {
		const period = mode === "daily" ? 4 : 28;
		await bufferForDigest(stronghold, quarter, reports, absoluteQuarter, period, mode);
		return;
	}

	// "quarter" mode — post immediately, same card style as digest cards.
	// Skip the card entirely if nothing produced (only idle reports).
	const productiveReports = reports.filter((r) => r.kind === "produced");
	if (productiveReports.length === 0) return;

	const quarterLabel = game.i18n.localize(`FBLSE.QUARTER.${quarter.toUpperCase()}`);
	const lines = productiveReports.map(formatReportLine).join("");
	const inputs = {};
	for (const r of productiveReports) {
		if (r.inputsStr) parseAndAdd(r.inputsStr, inputs);
	}
	const formatTotals = (obj) =>
		Object.entries(obj).map(([n, a]) => `${a} ${n}`).join(", ");
	const inputsLine = Object.keys(inputs).length
		? `<p><i>${game.i18n.localize("FBLSE.PRODUCTION.DIGEST_INPUTS")}:</i> ${formatTotals(inputs)}</p>`
		: "";

	await ChatMessage.create({
		content: `
			<div class="forbidden-lands chat-item">
				<div class="border">
					<div class="link-header">
						<h3>${stronghold.name} — ${quarterLabel}</h3>
					</div>
					<ul style="margin:4px 0 0 0;padding-left:18px;">${lines}</ul>
					${inputsLine}
				</div>
			</div>
		`,
	});
}

function formatReportLine(r) {
	if (r.kind === "produced") {
		return `<li><b>${r.building}:</b> ${r.outputsStr}</li>`;
	}
	return `<li><b>${r.building}:</b> <i>idle — no inputs</i></li>`;
}

const FLAG_DIGEST_BUFFER = "productionDigestBuffer";   // array of report entries
const FLAG_DIGEST_START_Q = "productionDigestStartQ";  // first absolute quarter in buffer

async function bufferForDigest(stronghold, quarter, reports, absoluteQuarter, periodQuarters, mode) {
	if (!reports.length) return;
	const buffer = stronghold.getFlag(FLAG_SCOPE, FLAG_DIGEST_BUFFER) ?? [];
	const startQ = stronghold.getFlag(FLAG_SCOPE, FLAG_DIGEST_START_Q);

	// FIXED-PERIOD FLUSH: regardless of how many productive quarters we
	// collected (2/day standard, 3/day with overtime), the digest fires
	// after `periodQuarters` real quarters since the anchor.
	//
	// Mechanics:
	//   - Anchor = absoluteQuarter of the first entry in the current window.
	//   - Before adding a new entry: if (absoluteQuarter - anchor) >= period,
	//     flush the current buffer first → fresh window starts at this entry.
	if (typeof startQ === "number" && buffer.length > 0 && (absoluteQuarter - startQ) >= periodQuarters) {
		await flushDigest(stronghold, mode);
	}

	// (Re-)read buffer after possible flush.
	const buffer2 = stronghold.getFlag(FLAG_SCOPE, FLAG_DIGEST_BUFFER) ?? [];
	const startQ2 = stronghold.getFlag(FLAG_SCOPE, FLAG_DIGEST_START_Q);

	if (typeof startQ2 !== "number" || buffer2.length === 0) {
		await stronghold.setFlag(FLAG_SCOPE, FLAG_DIGEST_START_Q, absoluteQuarter);
	}

	const newBuffer = [...buffer2, { quarter, absoluteQuarter, reports }];
	await stronghold.setFlag(FLAG_SCOPE, FLAG_DIGEST_BUFFER, newBuffer);
}

async function flushDigest(stronghold, mode) {
	const buffer = stronghold.getFlag(FLAG_SCOPE, FLAG_DIGEST_BUFFER) ?? [];
	if (!buffer.length) return;

	// Aggregate per-building inputs/outputs and global totals.
	const totals = {};       // { outputName: amount } — global outputs
	const inputTotals = {};  // { inputName: amount } — global inputs
	const idleByBuilding = {}; // building name → idle quarter count
	// per-building output totals: { buildingName: { outputName: amount } }
	const outputsByBuilding = {};

	for (const entry of buffer) {
		for (const r of entry.reports) {
			if (r.kind === "idle") {
				idleByBuilding[r.building] = (idleByBuilding[r.building] ?? 0) + 1;
				continue;
			}
			outputsByBuilding[r.building] = outputsByBuilding[r.building] ?? {};
			parseAndAdd(r.outputsStr, outputsByBuilding[r.building]);
			parseAndAdd(r.outputsStr, totals);
			if (r.inputsStr) parseAndAdd(r.inputsStr, inputTotals);
		}
	}

	// Always clear the buffer so we don't re-flush the same window.
	await stronghold.unsetFlag(FLAG_SCOPE, FLAG_DIGEST_BUFFER);
	await stronghold.unsetFlag(FLAG_SCOPE, FLAG_DIGEST_START_Q);

	// If nothing was actually produced (all idle, or empty), don't post a
	// chat card at all — empty digests are noise.
	if (Object.keys(outputsByBuilding).length === 0) return;

	const formatTotals = (obj) =>
		Object.entries(obj).map(([n, a]) => `${a} ${n}`).join(", ");

	// Idle quarters are surfaced only as a suffix on buildings that DID
	// produce something — useful context ("Bakery: 8 Bread (4 idle quarters)"
	// signals an input shortage that day). Buildings that were idle the
	// entire window are NOT shown as their own line — those are noise.
	const linesProductive = Object.entries(outputsByBuilding).map(([b, outputs]) => {
		const idle = idleByBuilding[b]
			? ` <i>(${idleByBuilding[b]} idle quarters)</i>`
			: "";
		return `<li><b>${b}:</b> ${formatTotals(outputs)}${idle}</li>`;
	}).join("");

	const inputsLine = Object.keys(inputTotals).length
		? `<p><i>${game.i18n.localize("FBLSE.PRODUCTION.DIGEST_INPUTS")}:</i> ${formatTotals(inputTotals)}</p>`
		: "";

	const titleKey = mode === "weekly"
		? "FBLSE.PRODUCTION.WEEKLY_TITLE"
		: "FBLSE.PRODUCTION.DAILY_TITLE";

	await ChatMessage.create({
		content: `
			<div class="forbidden-lands chat-item">
				<div class="border">
					<div class="link-header">
						<h3>${game.i18n.localize(titleKey)} — ${stronghold.name}</h3>
					</div>
					<ul style="margin:4px 0 0 0;padding-left:18px;">${linesProductive}</ul>
					${inputsLine}
				</div>
			</div>
		`,
	});
}

function parseAndAdd(str, sink) {
	// "12 Flour, 3 Grain" → { Flour: 12, Grain: 3 }
	if (!str) return;
	for (const part of str.split(",")) {
		const m = part.trim().match(/^(\d+)\s+(.+)$/);
		if (!m) continue;
		const n = Number(m[1]);
		const name = m[2].trim();
		sink[name] = (sink[name] ?? 0) + n;
	}
}

/* ─── Item creation hook: pre-fill default user state for known buildings ─ */

export function registerBuildingPresetHook() {
	Hooks.on("preCreateItem", (item, _data, _options, _userId) => {
		if (item.type !== "building") return;
		const preset = getPresetForBuildingName(item.name);
		if (!preset) return;
		// Only seed user-state once (active default off, target = max from preset).
		const existing = item.flags?.[FLAG_SCOPE]?.[FLAG_STATE];
		if (existing) return;
		item.updateSource({
			[`flags.${FLAG_SCOPE}.${FLAG_STATE}`]: { active: false, target: preset.max },
		});
	});
}

/**
 * One-time migration for worlds that used the legacy recipe-on-flag schema.
 * Converts `flags.fbl-stronghold-engine.recipe.{active,target}` into the new
 * `flags.fbl-stronghold-engine.state.{active,target}` and removes the stale
 * recipe flag. Safe to call every ready — it's a no-op after the first run.
 */
export async function migrateLegacyRecipes() {
	if (!game.user.isGM) return;
	let migrated = 0;
	for (const actor of game.actors) {
		if (actor.type !== "stronghold") continue;
		for (const item of actor.items) {
			if (item.type !== "building") continue;
			const legacy = item.getFlag(FLAG_SCOPE, "recipe");
			if (!legacy) continue;
			await item.setFlag(FLAG_SCOPE, FLAG_STATE, {
				active: !!legacy.active,
				target: Number(legacy.target ?? legacy.max ?? 0),
			});
			await item.unsetFlag(FLAG_SCOPE, "recipe");
			migrated++;
		}
	}
	if (migrated > 0) {
		console.log(`fbl-stronghold-engine | migrated ${migrated} legacy recipe flag(s) to state`);
	}
}

/**
 * Single chat card aggregating all livestock births that happened at this
 * stronghold on a single festival day (typically Awakening Day). One row
 * per building. Empty pens still get a "pen full — no births" line so the
 * GM sees that the cycle ran and was skipped.
 */
async function postBirthSummary(stronghold, births) {
	if (!births.length) return;
	const festivalLabel = births[0].festivalLabel; // all share the same trigger day
	const title = game.i18n.format("FBLSE.STRONGHOLD.BIRTHS_TITLE", {
		stronghold: stronghold.name,
		festival: festivalLabel,
	});

	const lines = births.map((b) => {
		const youngLabel = b.young
			? (b.born === 1 ? b.young.singular : b.young.plural)
			: (b.animal.toLowerCase() + (b.born === 1 ? "" : "s"));
		const totalStyle = b.overCap
			? ` style="color: var(--color-theme-accent); font-weight: bold;"`
			: "";
		const verb = b.born === 1 ? "was" : "were";
		return `<li><b>${b.building}:</b> ${b.born} ${youngLabel} ${verb} born (${b.formula} → ${b.rolled}) → herd <span${totalStyle}>${b.newTotal}</span>/${b.capacity}</li>`;
	}).join("");

	await ChatMessage.create({
		content: `
			<div class="forbidden-lands chat-item">
				<div class="border">
					<div class="link-header">
						<h3><span class="fbl-skull">l</span>&nbsp;${title}</h3>
					</div>
					<ul style="margin:4px 0 0 0;padding-left:18px;">${lines}</ul>
				</div>
			</div>
		`,
	});
}

/**
 * Slaughter prompt — picks how many animals to slaughter and calls
 * slaughterLivestock. Defaults to 1, clamped to current head count.
 */
/**
 * Generic prompt for "pick a number" actions on livestock buildings.
 * Built on V1 Dialog with the system's `["forbidden-lands","dialog"]`
 * window classes so it inherits the parchment frame, decorative title
 * ornaments, and themed buttons that the FBL system applies to all its
 * own dialogs (e.g. the Strength roll dialog, Experience dialog).
 */
function promptLivestockAmount({
	title,
	intro,
	cooldownText,
	max,
	defaultValue,
	confirmLabel,
	confirmIcon,
	onConfirm,
}) {
	const content = `
		<form class="flex column roll-dialog fbl-stronghold-dialog">
			<h2>☙ <span>${title}</span> ❧</h2>
			<p class="intro">${intro}</p>
			${cooldownText ? `<p class="cooldown"><i>${cooldownText}</i></p>` : ""}
			<div class="form-group">
				<label for="fbl-livestock-amount">${game.i18n.localize("FBLSE.STRONGHOLD.SHEAR_AMOUNT")}</label>
				<div class="roll-group-btns">
					<input type="number" id="fbl-livestock-amount" name="amount"
					       value="${defaultValue}" min="1" max="${max}" step="1" autofocus/>
				</div>
			</div>
		</form>
	`;

	new Dialog(
		{
			title,
			content,
			buttons: {
				ok: {
					icon: `<i class="fa-solid ${confirmIcon}"></i>`,
					label: confirmLabel,
					callback: async (html) => {
						const form = html instanceof HTMLElement ? html : html?.[0] ?? html;
						const input = form?.querySelector?.('[name="amount"]');
						const raw = Number(input?.value);
						const n = Math.max(1, Math.min(max, isNaN(raw) ? 1 : Math.floor(raw)));
						await onConfirm(n);
					},
				},
				cancel: {
					icon: '<i class="fa-solid fa-times"></i>',
					label: game.i18n.localize("Cancel"),
				},
			},
			default: "ok",
		},
		// Window classes the FBL system uses to paint its parchment frame.
		// Verified by inspecting the system's CharacterPickerDialog.
		{ classes: ["forbidden-lands", "dialog"], width: 360 },
	).render(true);
}

async function openSlaughterDialog(stronghold, buildingItem, available) {
	const recipe = getEffectiveRecipe(buildingItem);
	if (!recipe?.livestock?.slaughter) return;
	const animalName = recipe.livestock.animal;
	const animalLabel = animalName.toLowerCase();
	const slaughter = recipe.livestock.slaughter;
	const meatPer = Object.entries(slaughter)
		.map(([n, v]) => `${v} ${n}`)
		.join(", ");

	promptLivestockAmount({
		title: game.i18n.format("FBLSE.STRONGHOLD.SLAUGHTER_DIALOG_TITLE", { animal: animalLabel }),
		intro: game.i18n.format("FBLSE.STRONGHOLD.SLAUGHTER_DIALOG_INTRO", {
			available,
			animal: animalLabel,
			yieldPer: meatPer,
		}),
		cooldownText: null,
		max: available,
		defaultValue: 1,
		confirmLabel: game.i18n.localize("FBLSE.STRONGHOLD.SLAUGHTER_CONFIRM"),
		confirmIcon: "fa-check",
		onConfirm: (n) => slaughterLivestock(stronghold, buildingItem, n),
	});
}

/**
 * Shear prompt — picks how many available animals to shear and calls
 * shearLivestock. Defaults to all available, clamped on submit.
 */
async function openShearDialog(stronghold, buildingItem, state) {
	const recipe = getEffectiveRecipe(buildingItem);
	const config = recipe?.livestock?.shearable;
	if (!config) return;

	const animalName = recipe.livestock.animal;
	const animalLabel = animalName.toLowerCase();
	const woolPer = Object.entries(config.outputs ?? {})
		.map(([n, v]) => `${v} ${n}`)
		.join(", ");

	const today = currentDayIndex();
	const cooldownRows = state.cooldowns
		.map((c) => ({ count: c.count, daysLeft: Math.max(0, c.availableAtDay - today) }))
		.sort((a, b) => a.daysLeft - b.daysLeft);
	const cooldownText = cooldownRows.length
		? cooldownRows.map((c) =>
			game.i18n.format("FBLSE.STRONGHOLD.SHEAR_COOLDOWN_ROW", {
				count: c.count,
				animal: animalLabel + (c.count === 1 ? "" : "s"),
				days: c.daysLeft,
			})
		).join("<br>")
		: null;

	promptLivestockAmount({
		title: game.i18n.format("FBLSE.STRONGHOLD.SHEAR_DIALOG_TITLE", { animal: animalLabel }),
		intro: game.i18n.format("FBLSE.STRONGHOLD.SHEAR_DIALOG_INTRO", {
			available: state.available,
			animal: animalLabel + (state.available === 1 ? "" : "s"),
			yieldPer: woolPer,
		}),
		cooldownText,
		max: state.available,
		defaultValue: state.available,
		confirmLabel: game.i18n.localize("FBLSE.STRONGHOLD.SHEAR_CONFIRM"),
		confirmIcon: "fa-check",
		onConfirm: (n) => shearLivestock(stronghold, buildingItem, n),
	});
}

/* ─── Stronghold-Sheet inline controls ────────────────────────────────── */

export function registerStrongholdSheetHook() {
	const injector = (app, html, _data) => {
		const actor = app.actor ?? app.document;
		if (!actor || actor.type !== "stronghold") return;

		// ApplicationV1 passes jQuery, V2 passes HTMLElement — handle both.
		const root = html instanceof HTMLElement
			? html
			: (html?.[0] ?? html?.element ?? null);
		if (!root) return;

		// Header labels for our extra inline controls. Mirrors the
		// fixed-width slot layout of .fbl-recipe-controls so the labels
		// sit precisely above the corresponding column on every row.
		// Bull is intentionally omitted (icon is self-explanatory).
		const headerRow = root.querySelector('.header.building');
		if (headerRow && !headerRow.querySelector(".fbl-building-header")) {
			const wrap = document.createElement("span");
			wrap.className = "fbl-building-header fbl-recipe-controls";
			wrap.innerHTML = `
				<span class="fbl-pre-slot"></span>
				<b class="fbl-header-cell fbl-header-active">${game.i18n.localize("FBLSE.STRONGHOLD.HEADER_ACTIVE")}</b>
				<b class="fbl-header-cell fbl-header-output">${game.i18n.localize("FBLSE.STRONGHOLD.HEADER_TARGET")}</b>
				<b class="fbl-header-cell fbl-header-actions">${game.i18n.localize("FBLSE.STRONGHOLD.HEADER_ACTIONS")}</b>
			`;
			const numberHeader = headerRow.querySelector('b.quantity');
			if (numberHeader) headerRow.insertBefore(wrap, numberHeader);
			else headerRow.appendChild(wrap);
		}

		const buildingRows = root.querySelectorAll('.building.item[data-item-id]');
		buildingRows.forEach((row) => {
			const itemId = row.dataset.itemId;
			const item = actor.items.get(itemId);
			if (!item) return;
			if (row.querySelector(".fbl-recipe-controls")) return; // dedup
			const recipe = getEffectiveRecipe(item);
			if (!recipe) {
				// Buildings without automation (Root Cellar, Moat, Shrine, etc.)
				// still get an empty controls wrapper so the system's `Number`
				// input on the right stays in the same column as the buildings
				// that DO have controls. Each slot reserves its own width.
				const placeholder = document.createElement("div");
				placeholder.className = "fbl-recipe-controls fbl-recipe-controls-empty";
				placeholder.innerHTML = `
					<span class="fbl-pre-slot"></span>
					<span class="fbl-recipe-active-placeholder"></span>
					<span class="fbl-recipe-target" style="visibility:hidden;">
						<input type="number" disabled value=""/>
						<span class="separator">/</span>
						<span class="max"></span>
					</span>
					<span class="fbl-action-slot"></span>
				`;
				const anchor = row.querySelector("input.quantity") ?? row.querySelector(".button");
				if (anchor) row.insertBefore(placeholder, anchor);
				else row.appendChild(placeholder);
				return;
			}

			// Strict 4-column layout so every building lines up vertically:
			//   [Pre]   [Toggle]   [Counter slot]   [Action slot]
			// Pre is reserved for Bull (only Pasture). Counter is target/x or
			// split-pair. Action is the Slaughter button (only livestock).
			const hasNoQuarterProduction = !recipe.workingQuarters?.length;
			const isEventOnly = hasNoQuarterProduction && (!!recipe.yearly || !!recipe.weekly);
			const isSplittable = !!recipe.weekly?.splittableOutputs;
			const isLivestock = !!recipe.livestock;
			const requiresBull = isLivestock && !!recipe.livestock.birthYearly?.requiresBull;
			const showHiddenTargetSlot = isEventOnly && !isSplittable && !isLivestock;

			// Pre-toggle slot (Bull checkbox). Always rendered as a fixed-width
			// box so the toggle column stays aligned across rows.
			const hasBull = !!item.getFlag(FLAG_SCOPE, "hasBull");
			const preSlotHtml = `
				<span class="fbl-pre-slot">
					${requiresBull ? `
						<label class="fbl-livestock-bull" title="${game.i18n.localize("FBLSE.STRONGHOLD.HAS_BULL")}">
							<input type="checkbox" ${hasBull ? "checked" : ""} data-fbl-action="toggleBull"/>
							<span>${game.i18n.localize("FBLSE.STRONGHOLD.BULL_SHORT")}</span>
						</label>
					` : ""}
				</span>
			`;

			// Counter slot (the x/max area).
			let counterHtml;
			if (isLivestock) {
				const animalName = recipe.livestock.animal;
				const head = getLivestockCount(actor, animalName);
				const cap = recipe.livestock.capacityPerBuilding * (recipe.count ?? 1);
				const overCap = head > cap;
				const overTitle = overCap
					? game.i18n.format("FBLSE.STRONGHOLD.OVER_CAPACITY", { head, cap, animal: animalName.toLowerCase() })
					: animalName;
				counterHtml = `
					<span class="fbl-recipe-target" title="${overTitle}">
						<input type="number" min="0" step="1"
						       value="${head}"
						       data-fbl-action="setLivestock"
						       data-fbl-cap="${cap}"
						       class="${overCap ? "fbl-over-cap" : ""}"/>
						<span class="separator">/</span>
						<span class="max">${cap}</span>
					</span>
				`;
			} else if (isSplittable) {
				const cap = recipe.splitState?.totalCap ?? 0;
				const split = recipe.splitState?.split ?? {};
				const out0 = recipe.weekly.splittableOutputs[0];
				const out1 = recipe.weekly.splittableOutputs[1];
				const v0 = split[out0.stateKey] ?? 0;
				const v1 = split[out1.stateKey] ?? 0;
				counterHtml = `
					<span class="fbl-recipe-target fbl-recipe-split" title="${cap} ${game.i18n.localize("FBLSE.STRONGHOLD.PER_WEEK")}">
						<span class="fbl-split-pair" title="${out0.name}">
							<input type="number" min="0" max="${cap}" step="1"
							       value="${v0}" data-fbl-split="${out0.stateKey}"/>
							<span class="label">${out0.name.charAt(0)}</span>
						</span>
						<span class="separator">/</span>
						<span class="fbl-split-pair" title="${out1.name}">
							<input type="number" min="0" max="${cap}" step="1"
							       value="${v1}" data-fbl-split="${out1.stateKey}"/>
							<span class="label">${out1.name.charAt(0)}</span>
						</span>
					</span>
				`;
			} else {
				counterHtml = `
					<span class="fbl-recipe-target" ${showHiddenTargetSlot ? 'style="visibility:hidden;"' : ""}
					      title="${game.i18n.localize("FBLSE.STRONGHOLD.TARGET")}">
						<input type="number" min="0" max="${recipe.max}" step="1"
						       value="${recipe.target}" data-fbl-action="setTarget"/>
						<span class="separator">/</span>
						<span class="max">${recipe.max}</span>
					</span>
				`;
			}

			// Action slot — two fixed positions so the same action sits in
			// the same column across rows. Left = shear (swords), right =
			// slaughter (skull). Pastures/Pigsties get an empty left slot.
			const animalLabel = isLivestock ? recipe.livestock.animal.toLowerCase() : "";
			const isShearable = isLivestock && !!recipe.livestock.shearable;
			const shearBtn = isShearable ? `
				<button type="button" class="fbl-livestock-shear"
				        title="${game.i18n.format("FBLSE.STRONGHOLD.SHEAR_BUTTON_TITLE", { animal: animalLabel })}"
				        data-fbl-action="shear">
					<span class="sword">x</span>
				</button>
			` : `<span class="fbl-action-button-placeholder"></span>`;
			const slaughterBtn = isLivestock ? `
				<button type="button" class="fbl-livestock-slaughter"
				        title="${game.i18n.format("FBLSE.STRONGHOLD.SLAUGHTER_TITLE", { animal: animalLabel })}"
				        data-fbl-action="slaughter">
					<span class="skullz">l</span>
				</button>
			` : `<span class="fbl-action-button-placeholder"></span>`;
			const actionHtml = `
				<span class="fbl-action-slot">
					${shearBtn}
					${slaughterBtn}
				</span>
			`;

			const wrapper = document.createElement("div");
			wrapper.className = "fbl-recipe-controls";
			// Active toggle uses the system's .condition style (filled-X for on,
			// empty circle for off) — same look the character sheet uses for
			// Sleepy/Hungry/etc., for visual consistency across all FBL surfaces.
			wrapper.innerHTML = `
				${preSlotHtml}
				<a class="condition fbl-toggle-icon ${recipe.active ? "active" : ""}"
				   title="${game.i18n.localize("FBLSE.STRONGHOLD.ACTIVE")}"
				   data-fbl-action="toggleActive">
					<i class="far ${recipe.active ? "fa-times-circle" : "fa-circle"}"></i>
				</a>
				${counterHtml}
				${actionHtml}
			`;

			// Insert before the .quantity input (or before .button as fallback)
			const anchor = row.querySelector("input.quantity") ?? row.querySelector(".button");
			if (anchor) row.insertBefore(wrapper, anchor);
			else row.appendChild(wrapper);

			wrapper.querySelector('[data-fbl-action="toggleActive"]').addEventListener("click", async (ev) => {
				ev.preventDefault();
				ev.stopPropagation();
				const wasActive = ev.currentTarget.classList.contains("active");
				const nowActive = !wasActive;
				ev.currentTarget.classList.toggle("active", nowActive);
				const icon = ev.currentTarget.querySelector("i");
				if (icon) icon.className = `far ${nowActive ? "fa-times-circle" : "fa-circle"}`;
				await patchUserState(item, { active: nowActive });

				if (!nowActive) {
					// On deactivation, clear the weekly-harvest anchor so the
					// counter restarts cleanly (= one full week until first
					// harvest) when the user reactivates later.
					await item.unsetFlag(FLAG_SCOPE, "lastWeeklyHarvestQ");
					return;
				}

				const freshRecipe = getEffectiveRecipe(item);
				const freshActor = item.parent ?? actor;
				if (freshRecipe?.expectedStaff && !hasMatchingHireling(freshActor, freshRecipe.expectedStaff)) {
					const key = freshRecipe.staffTalentHint
						? "FBLSE.STRONGHOLD.NO_STAFF_HINT_TALENT"
						: "FBLSE.STRONGHOLD.NO_STAFF_HINT_ANY_PC";
					ui.notifications?.warn(
						game.i18n.format(key, {
							building: item.name,
							talent: freshRecipe.staffTalentHint ?? "",
						}),
					);
				}
			});
			wrapper.querySelector('[data-fbl-action="setTarget"]')?.addEventListener("change", async (ev) => {
				ev.stopPropagation();
				const raw = Number(ev.currentTarget.value);
				const clamped = Math.max(0, Math.min(recipe.max, isNaN(raw) ? 0 : raw));
				ev.currentTarget.value = clamped;
				await patchUserState(item, { target: clamped });
			});

			// Splittable outputs (Garden: Veg/Herbs auto-balance).
			if (isSplittable) {
				const splitInputs = wrapper.querySelectorAll('[data-fbl-split]');
				const cap = recipe.splitState?.totalCap ?? 0;
				const out0 = recipe.weekly.splittableOutputs[0];
				const out1 = recipe.weekly.splittableOutputs[1];
				splitInputs.forEach((input) => {
					input.addEventListener("change", async (ev) => {
						ev.stopPropagation();
						const changedKey = ev.currentTarget.dataset.fblSplit;
						const otherKey = (changedKey === out0.stateKey) ? out1.stateKey : out0.stateKey;
						const raw = Number(ev.currentTarget.value);
						const v = Math.max(0, Math.min(cap, isNaN(raw) ? 0 : Math.floor(raw)));
						const other = Math.max(0, cap - v);
						ev.currentTarget.value = v;
						const otherInput = wrapper.querySelector(`[data-fbl-split="${otherKey}"]`);
						if (otherInput) otherInput.value = other;
						await patchUserState(item, { [changedKey]: v, [otherKey]: other });
					});
				});
			}

			// Livestock: Bull toggle, direct count input, slaughter.
			if (isLivestock) {
				const animalName = recipe.livestock.animal;
				const cap = recipe.livestock.capacityPerBuilding * (recipe.count ?? 1);

				wrapper.querySelector('[data-fbl-action="toggleBull"]')?.addEventListener("change", async (ev) => {
					ev.stopPropagation();
					await item.setFlag(FLAG_SCOPE, "hasBull", ev.currentTarget.checked);
				});

				wrapper.querySelector('[data-fbl-action="setLivestock"]')?.addEventListener("change", async (ev) => {
					ev.stopPropagation();
					const raw = Number(ev.currentTarget.value);
					// Allow over-capacity (visualised in red); only floor non-negative.
					const v = Math.max(0, isNaN(raw) ? 0 : Math.floor(raw));
					ev.currentTarget.value = v;
					ev.currentTarget.classList.toggle("fbl-over-cap", v > cap);
					await setLivestockCount(actor, animalName, v);
				});

				wrapper.querySelector('[data-fbl-action="slaughter"]')?.addEventListener("click", async (ev) => {
					ev.preventDefault();
					ev.stopPropagation();
					const head = getLivestockCount(actor, animalName);
					if (head <= 0) {
						ui.notifications?.warn(
							game.i18n.format("FBLSE.STRONGHOLD.NO_ANIMALS", { animal: animalName.toLowerCase() }),
						);
						return;
					}
					await openSlaughterDialog(actor, item, head);
				});

				wrapper.querySelector('[data-fbl-action="shear"]')?.addEventListener("click", async (ev) => {
					ev.preventDefault();
					ev.stopPropagation();
					const state = await syncShearState(actor, item);
					if (!state) return;
					if (state.available <= 0) {
						const today = currentDayIndex();
						const earliest = state.cooldowns
							.map((c) => c.availableAtDay - today)
							.sort((a, b) => a - b)[0];
						const days = Math.max(0, earliest ?? 0);
						ui.notifications?.warn(
							game.i18n.format("FBLSE.STRONGHOLD.NO_SHEARABLE", {
								animal: animalName.toLowerCase() + "s",
								days,
							}),
						);
						return;
					}
					await openShearDialog(actor, item, state);
				});
			}
		});
	};

	// Register on both generic and FL-specific sheet hooks so we catch V1 + V2.
	Hooks.on("renderActorSheet", injector);
	Hooks.on("renderForbiddenLandsStrongholdSheet", injector);
}
