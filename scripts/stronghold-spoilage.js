/**
 * Stronghold spoilage engine — Quarter-granular tracking.
 *
 * Verified shelf-life table from Players Handbook p.192–194:
 *   - One Day:    Meat, Vegetables, Fish          (= 4 quarters)
 *   - One Week:   Bread, Pelt, Herbs              (= 28 quarters)
 *   - One Month:  Wool, Grain, Flour              (= 180 quarters, 45 days × 4)
 *   - Imperishable: Iron Ore, Iron, Silver, Gold, Stone, Glass, Wood,
 *                    Leather, Cloth, Tallow
 *
 * House calibration:
 *   - One Day   = 1 day  =   4 quarters
 *   - One Week  = 7 days =  28 quarters
 *   - One Month = 45 days = 180 quarters (matches our calendar phase length)
 *
 * Root Cellar (PHB p.170): "GRAIN, FLOUR, MEAT, VEGETABLES, and FOOD can be
 * stored ten times longer without spoiling." We treat "FOOD" = Field Ration.
 * Bread, Pelt, Herbs, Wool, Fish are explicitly NOT in that list.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * COHORT TRACKING (Quarter-granular)
 *
 * Production never enters Items directly — it goes through `addCohort()`
 * which both bumps the system Item.quantity AND records a cohort entry on
 * the stronghold's flag, anchored to the absolute quarter index:
 *
 *   flags.fbl-stronghold-engine.cohorts = {
 *     "Bread": [
 *       { qty: 24, createdQuarter: 612 },
 *       { qty: 12, createdQuarter: 632 }
 *     ],
 *     "Meat":  [{ qty: 8, createdQuarter: 636 }],
 *     ...
 *   }
 *
 * That way, fish caught in the evening doesn't spoil overnight — it lasts
 * a full day (= 4 quarters) from the moment it was added.
 *
 * Reconciliation logic on each tick:
 *   - system qty < cohort sum  → players consumed; shave oldest FIFO
 *   - system qty > cohort sum  → GM added manually; record diff as fresh now
 *   - system qty == 0          → drop the cohort list entirely
 */

import { decode, DAY_SECONDS, QUARTER_DAY_SECONDS } from "./calendar.js";

const FLAG_SCOPE = "fbl-stronghold-engine";
const FLAG_COHORTS = "cohorts";
const FLAG_LAST_SPOIL_Q = "lastSpoilQuarter";   // new: absolute quarter index
const FLAG_LAST_SPOIL_DAY = "lastSpoilDay";     // legacy, kept for migration

// House rule: 1 day = 4 quarters, 1 week = 28 q, 1 month = 45 days = 180 q.
const Q_PER_DAY = 4;
const DAY = 1 * Q_PER_DAY;
const WEEK = 7 * Q_PER_DAY;
const MONTH = 45 * Q_PER_DAY;

/**
 * Item-name → shelf-life-in-quarters. Names match the system's compendium
 * items. Items not in this table are imperishable.
 */
export const SHELF_LIFE_QUARTERS = {
	// One Day = 4 quarters
	"Meat": DAY,
	"Vegetables": DAY,
	"Fish": DAY,
	// One Week = 28 quarters
	"Bread": WEEK,
	"Pelt": WEEK,
	"Pelts": WEEK,
	"Herbs": WEEK,
	// One Month = 180 quarters
	"Wool": MONTH,
	"Grain": MONTH,
	"Flour": MONTH,
	// Field Ration is the canonical "FOOD" item; book doesn't give an
	// explicit shelf life, we treat it like Bread (one week).
	"Field Ration": WEEK,
};

/**
 * Items that benefit 10× from a Root Cellar (PHB p.170).
 */
const ROOT_CELLAR_TARGETS = new Set([
	"Grain", "Flour", "Meat", "Vegetables", "Field Ration",
]);

function isPerishable(itemName) {
	return SHELF_LIFE_QUARTERS[itemName] !== undefined;
}

function effectiveShelfLifeQuarters(itemName, hasRootCellar) {
	const base = SHELF_LIFE_QUARTERS[itemName];
	if (base === undefined) return Infinity;
	const multiplier = hasRootCellar && ROOT_CELLAR_TARGETS.has(itemName) ? 10 : 1;
	return base * multiplier;
}

function strongholdHasRootCellar(stronghold) {
	return stronghold.items.some(
		(i) =>
			i.type === "building" &&
			i.name?.trim().toLowerCase() === "root cellar" &&
			Number(i.system?.quantity ?? 1) >= 1,
	);
}

function getCohortMap(stronghold) {
	return foundry.utils.deepClone(stronghold.getFlag(FLAG_SCOPE, FLAG_COHORTS) ?? {});
}

async function setCohortMap(stronghold, map) {
	await stronghold.setFlag(FLAG_SCOPE, FLAG_COHORTS, map);
}

function findItemByName(stronghold, name) {
	const target = name.trim().toLowerCase();
	return stronghold.items.find((i) => i.name?.trim().toLowerCase() === target) ?? null;
}

function currentQuarterIndex() {
	return Math.floor(game.time.worldTime / QUARTER_DAY_SECONDS);
}

/**
 * Public API: called by the production engine right after an item's quantity
 * is incremented. Records a cohort anchored to the current quarter index.
 */
export async function addCohort(stronghold, itemName, qty) {
	if (!isPerishable(itemName)) return;
	if (qty <= 0) return;
	const map = getCohortMap(stronghold);
	const list = map[itemName] ?? [];
	list.push({ qty, createdQuarter: currentQuarterIndex() });
	map[itemName] = list;
	await setCohortMap(stronghold, map);
}

/**
 * Reconcile cohort sums to the system item's actual quantity (FIFO consume).
 * `freshQuarter` is the quarter index to use when registering new cohorts
 * for items the GM added manually — the TICK quarter, not the current
 * worldTime, so cohorts age from when they're first SEEN by the engine.
 */
function reconcileForName(map, stronghold, itemName, freshQuarter) {
	const item = findItemByName(stronghold, itemName);
	const systemQty = item ? Number(item.system?.quantity ?? 0) : 0;
	const cohorts = map[itemName] ?? [];
	console.log(`[spoilage:reconcile] ${itemName}: systemQty=${systemQty}, cohorts=`, foundry.utils.deepClone(cohorts), `freshQ=${freshQuarter}`);

	if (systemQty === 0) {
		if (cohorts.length) delete map[itemName];
		return [];
	}

	let cohortSum = cohorts.reduce((s, c) => s + c.qty, 0);
	if (cohortSum === systemQty) return cohorts;

	if (cohortSum > systemQty) {
		// Players consumed some — eat oldest cohorts FIFO.
		let toRemove = cohortSum - systemQty;
		const sorted = [...cohorts].sort((a, b) => a.createdQuarter - b.createdQuarter);
		const result = [];
		for (const c of sorted) {
			if (toRemove <= 0) { result.push(c); continue; }
			if (c.qty <= toRemove) {
				toRemove -= c.qty;
				continue;
			}
			result.push({ ...c, qty: c.qty - toRemove });
			toRemove = 0;
		}
		result.sort((a, b) => a.createdQuarter - b.createdQuarter);
		map[itemName] = result;
		return result;
	}

	// cohortSum < systemQty — GM added items manually. Treat as fresh AT
	// the tick we're currently processing.
	const extra = systemQty - cohortSum;
	const newCohorts = [...cohorts, { qty: extra, createdQuarter: freshQuarter }];
	map[itemName] = newCohorts;
	return newCohorts;
}

/**
 * Quarter-granular spoilage tick. Called from the master tick on every
 * quarter (catch-up loop replays missed quarters). Idempotent via
 * lastSpoilQuarter flag.
 *
 * Returns { spoiledLines, warningLines } so callers / tests can inspect.
 */
export async function tickSpoilageForStronghold(stronghold, absoluteQuarter) {
	if (!game.user.isGM) return { spoiledLines: [], warningLines: [] };
	if (!game.settings.get(FLAG_SCOPE, "spoilageEnabled")) return { spoiledLines: [], warningLines: [] };

	const lastSpoiled = stronghold.getFlag(FLAG_SCOPE, FLAG_LAST_SPOIL_Q);
	if (lastSpoiled === absoluteQuarter) return { spoiledLines: [], warningLines: [] };
	console.log(`[spoilage:tick] ${stronghold.name} Q=${absoluteQuarter}, lastSpoil=${lastSpoiled}`);

	const hasRootCellar = strongholdHasRootCellar(stronghold);
	const map = getCohortMap(stronghold);

	// Build the union of (a) names that already have cohorts and (b) every
	// perishable item currently sitting on the stronghold.
	const namesToCheck = new Set(Object.keys(map));
	for (const item of stronghold.items) {
		if (item.type === "building" || item.type === "hireling") continue;
		if (isPerishable(item.name)) namesToCheck.add(item.name);
	}

	for (const name of namesToCheck) {
		reconcileForName(map, stronghold, name, absoluteQuarter);
	}

	const spoiledLines = [];
	const warningLines = [];
	const warningEnabled = game.settings.get(FLAG_SCOPE, "spoilageWarning");

	for (const name of Object.keys(map)) {
		const cohorts = map[name] ?? [];
		if (!cohorts.length) continue;
		const shelfLifeQ = effectiveShelfLifeQuarters(name, hasRootCellar);
		if (!isFinite(shelfLifeQ)) continue;

		const item = findItemByName(stronghold, name);
		if (!item) {
			delete map[name];
			continue;
		}

		const survivors = [];
		let spoiledQty = 0;
		let willSpoilSoonQty = 0;

		// Warnings only make sense for items that last at least a week — for
		// 1-day items the player will obviously remember. Threshold: shelfLife
		// ≥ 1 week (28 quarters). Uses the *effective* shelfLife so Meat in a
		// Root Cellar (40q) does get a warning, plain Meat (4q) doesn't.
		const warningEligible = shelfLifeQ >= WEEK;
		const warningLeadDays = Math.max(1, Math.min(5, Number(game.settings.get(FLAG_SCOPE, "spoilageWarningLeadDays")) || 1));
		const warningLeadQuarters = warningLeadDays * Q_PER_DAY;

		for (const c of cohorts) {
			const ageQ = absoluteQuarter - c.createdQuarter;
			if (ageQ >= shelfLifeQ) {
				spoiledQty += c.qty;
				continue;
			}
			survivors.push(c);
			// One-shot warning: fire exactly when the configured lead-time
			// before spoilage first becomes true. Per-cohort `warned` flag
			// prevents spam if the player keeps ticking quarters.
			if (warningEligible && !c.warned && ageQ + warningLeadQuarters >= shelfLifeQ) {
				willSpoilSoonQty += c.qty;
				c.warned = true;
			}
		}

		if (spoiledQty > 0) {
			const newQty = Number(item.system?.quantity ?? 0) - spoiledQty;
			if (newQty <= 0) {
				await item.delete();
			} else {
				await item.update({ "system.quantity": newQty });
			}
			spoiledLines.push(`<li><b>${spoiledQty} ${name}</b> spoiled.</li>`);
		}

		if (warningEnabled && willSpoilSoonQty > 0) {
			const dayWord = warningLeadDays === 1 ? "day" : "days";
			warningLines.push(`<li><b>${willSpoilSoonQty} ${name}</b> will spoil in ${warningLeadDays} ${dayWord}.</li>`);
		}

		if (survivors.length) map[name] = survivors;
		else delete map[name];
	}

	await setCohortMap(stronghold, map);
	await stronghold.setFlag(FLAG_SCOPE, FLAG_LAST_SPOIL_Q, absoluteQuarter);

	if (spoiledLines.length) await postSpoilageCard(stronghold, spoiledLines, "spoiled");
	if (warningLines.length) await postSpoilageCard(stronghold, warningLines, "warning");

	return { spoiledLines, warningLines };
}

/**
 * One-shot cleanup at world ready: aggressively remove anything stale.
 *   1. Item gone or qty 0 → drop entire cohort group.
 *   2. cohortSum != systemQty → drop ALL cohorts and re-anchor one fresh
 *      cohort with current systemQty at "now" (we can't trust historical
 *      cohort dates after the migration / ad-hoc edits).
 * This guarantees that after a world reload, every perishable item starts
 * with its full shelf life again. From this point forward the live hooks
 * keep things in sync.
 */
export async function cleanupOrphanCohorts() {
	if (!game.user.isGM) return;
	const nowQ = currentQuarterIndex();
	let cleaned = 0;
	let reanchored = 0;
	for (const actor of game.actors) {
		if (actor.type !== "stronghold") continue;
		const map = actor.getFlag(FLAG_SCOPE, FLAG_COHORTS);
		if (!map) continue;
		let changed = false;

		// Build the union of (a) tracked names and (b) current perishable items.
		const allNames = new Set(Object.keys(map));
		for (const item of actor.items) {
			if (item.type === "building" || item.type === "hireling") continue;
			if (isPerishable(item.name)) allNames.add(item.name);
		}

		for (const name of allNames) {
			const item = findItemByName(actor, name);
			const qty = item ? Number(item.system?.quantity ?? 0) : 0;
			const cohorts = map[name] ?? [];

			if (qty === 0) {
				if (cohorts.length) {
					delete map[name];
					changed = true;
					cleaned++;
				}
				continue;
			}

			// qty > 0: re-anchor with a single fresh cohort if cohorts are
			// missing/inconsistent. This wipes out any historical drift.
			const cohortSum = cohorts.reduce((s, c) => s + c.qty, 0);
			if (cohortSum !== qty) {
				map[name] = [{ qty, createdQuarter: nowQ }];
				changed = true;
				reanchored++;
			}
		}
		if (changed) await actor.setFlag(FLAG_SCOPE, FLAG_COHORTS, map);
	}
	if (cleaned + reanchored > 0) {
		console.log(`fbl-stronghold-engine | startup spoilage cleanup: cleaned ${cleaned} orphan group(s), re-anchored ${reanchored} group(s)`);
	}
}

/**
 * Hook listener: when a perishable item is updated to qty 0 (or deleted),
 * clear its cohorts so a future re-add starts fresh. Without this, ancient
 * cohorts from a previous batch can hang around and mistakenly mark a brand-
 * new addition as already-aged.
 */
export function registerSpoilageItemHooks() {
	const dropCohorts = async (stronghold, name) => {
		if (!stronghold || stronghold.type !== "stronghold") return;
		if (!isPerishable(name)) return;
		const map = getCohortMap(stronghold);
		if (map[name]) {
			delete map[name];
			await setCohortMap(stronghold, map);
		}
	};

	// On CREATE: drop any stale cohorts and seed a fresh one for the new qty.
	// This is the manual-add path (drag from compendium, + button). Production
	// goes through addCohort() directly in the recipes engine.
	Hooks.on("createItem", async (item) => {
		const stronghold = item.parent;
		if (!stronghold || stronghold.type !== "stronghold") return;
		if (!isPerishable(item.name)) return;
		const qty = Number(item.system?.quantity ?? 0);
		if (qty <= 0) return;
		const map = getCohortMap(stronghold);
		// Replace any leftover cohorts from a previous lifetime of this name.
		map[item.name] = [{ qty, createdQuarter: currentQuarterIndex() }];
		await setCohortMap(stronghold, map);
	});

	// On DELETE: clear cohorts. item.parent should still resolve here in v13.
	Hooks.on("deleteItem", (item) => {
		const stronghold = item.parent;
		dropCohorts(stronghold, item.name);
	});

	// On UPDATE: keep cohorts in sync with the new quantity.
	//   - qty went up (manual add)  → append a fresh cohort for the difference
	//   - qty went down (consumed)  → shave oldest cohorts FIFO
	// (Setting qty to 0 deletes the item entirely in this system, so we never
	//  see a 0 here — that path goes through deleteItem.)
	Hooks.on("updateItem", async (item, change) => {
		const stronghold = item.parent;
		if (!stronghold || stronghold.type !== "stronghold") return;
		if (!isPerishable(item.name)) return;
		// Only act if quantity actually changed.
		if (change?.system?.quantity === undefined) return;

		const newQty = Number(item.system?.quantity ?? 0);
		const map = getCohortMap(stronghold);
		const cohorts = map[item.name] ?? [];
		const cohortSum = cohorts.reduce((s, c) => s + c.qty, 0);
		if (cohortSum === newQty) return;

		if (cohortSum < newQty) {
			// Manual add — append fresh cohort for the difference.
			const extra = newQty - cohortSum;
			map[item.name] = [...cohorts, { qty: extra, createdQuarter: currentQuarterIndex() }];
		} else {
			// Consumed — eat oldest FIFO.
			let toRemove = cohortSum - newQty;
			const sorted = [...cohorts].sort((a, b) => a.createdQuarter - b.createdQuarter);
			const result = [];
			for (const c of sorted) {
				if (toRemove <= 0) { result.push(c); continue; }
				if (c.qty <= toRemove) { toRemove -= c.qty; continue; }
				result.push({ ...c, qty: c.qty - toRemove });
				toRemove = 0;
			}
			result.sort((a, b) => a.createdQuarter - b.createdQuarter);
			map[item.name] = result;
		}
		await setCohortMap(stronghold, map);
	});
}

/**
 * One-time migration: legacy cohorts had `createdDay` (day index). Convert
 * to `createdQuarter` (= day × 4 + 0). Safe to call every ready, no-op once
 * everything is migrated. Also clears the legacy lastSpoilDay flag.
 */
export async function migrateSpoilageToQuarters() {
	if (!game.user.isGM) return;
	let migrated = 0;
	for (const actor of game.actors) {
		if (actor.type !== "stronghold") continue;
		const map = actor.getFlag(FLAG_SCOPE, FLAG_COHORTS);
		if (!map) continue;
		let changed = false;
		const newMap = {};
		for (const [name, cohorts] of Object.entries(map)) {
			newMap[name] = cohorts.map((c) => {
				if (typeof c.createdQuarter === "number") return c;
				if (typeof c.createdDay === "number") {
					changed = true;
					return { qty: c.qty, createdQuarter: c.createdDay * Q_PER_DAY };
				}
				return c;
			});
		}
		if (changed) {
			await actor.setFlag(FLAG_SCOPE, FLAG_COHORTS, newMap);
			migrated++;
		}
		// Clear legacy day-based flag if present.
		if (actor.getFlag(FLAG_SCOPE, FLAG_LAST_SPOIL_DAY) !== undefined) {
			await actor.unsetFlag(FLAG_SCOPE, FLAG_LAST_SPOIL_DAY);
		}
	}
	if (migrated > 0) {
		console.log(`fbl-stronghold-engine | migrated cohorts to quarter granularity on ${migrated} stronghold(s)`);
	}
}

async function postSpoilageCard(stronghold, lines, mode) {
	const titleKey = mode === "spoiled"
		? "FBLSE.SPOILAGE.TITLE_SPOILED"
		: "FBLSE.SPOILAGE.TITLE_WARNING";
	const title = game.i18n.localize(titleKey);
	const intro = game.i18n.format(
		mode === "spoiled" ? "FBLSE.SPOILAGE.INTRO_SPOILED" : "FBLSE.SPOILAGE.INTRO_WARNING",
		{ stronghold: stronghold.name },
	);
	await ChatMessage.create({
		content: `
			<div class="forbidden-lands chat-item">
				<div class="border">
					<div class="link-header">
						<h3><span class="skullz">l</span>&nbsp;${title}</h3>
					</div>
					<p>${intro}</p>
					<ul style="margin:4px 0 0 0;padding-left:18px;">${lines.join("")}</ul>
				</div>
			</div>
		`,
	});
}
