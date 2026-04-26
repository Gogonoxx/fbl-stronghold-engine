/**
 * Stronghold Defense Rating automation.
 *
 * Verified from Players Handbook p.177 (Defense Rating table):
 *   - Every 10 GUARDS in stronghold (round up): +1, max +5
 *   - Stronghold has RAMPARTS:    +2
 *   - Stronghold has PORTCULLIS:  +1
 *   - Stronghold has GUARD TOWER: +1
 *   - Stronghold has MOAT:        +1
 *   (PCs taking part in defense: +1 each — live battle state, not tracked.)
 *
 * Behaviour:
 *   - On any item create/update/delete touching a Guard hireling or one of
 *     the four defensive buildings, recompute and write `system.defenseRating`.
 *   - On `ready`, backfill all stronghold actors once.
 *   - Opt-out via `autoDefenseRating` world setting.
 */

const FLAG_SCOPE = "fbl-stronghold-engine";

const DEFENSIVE_BUILDINGS = {
	"ramparts": 2,
	"portcullis": 1,
	"guard tower": 1,
	"moat": 1,
};

/**
 * Reputation bonus per building (PHB pp.166-174). The bonus is applied to
 * each PC once when the building is completed; we only sum them here as a
 * read-only display to remind the GM which Reputation total to award.
 * Buildings without a Reputation entry in the book are absent from the map.
 */
const REPUTATION_BUILDINGS = {
	"dovecote": 1,
	"dungeon": 1,
	"forge": 1,
	"gallows": 1,
	"inn": 1,
	"library": 1,
	"marketplace": 1,
	"mine": 1,
	"moat": 1,
	"ramparts": 1,
	"shrine": 1,
	"scriptorium": 1,
};

const GUARD_NAME_NEEDLE = "guard";       // matches "Guard", "Hireling - Guard"
const GUARD_PER_PLUS = 10;
const GUARD_BONUS_CAP = 5;

function autoEnabled() {
	try {
		return !!game.settings.get("fbl-stronghold-engine", "autoDefenseRating");
	} catch {
		return false;
	}
}

/**
 * Compute the Defense Rating for one stronghold from its current items.
 * Returns the integer rating.
 */
export function computeDefenseRating(stronghold) {
	let rating = 0;

	let guardCount = 0;
	const seenBuildings = new Set();
	for (const item of stronghold.items) {
		if (item.type === "hireling") {
			const name = item.name?.toLowerCase() ?? "";
			if (name.includes(GUARD_NAME_NEEDLE)) {
				guardCount += Math.max(1, Number(item.system?.quantity ?? 1));
			}
		} else if (item.type === "building") {
			const key = item.name?.trim().toLowerCase() ?? "";
			if (DEFENSIVE_BUILDINGS[key] != null) seenBuildings.add(key);
		}
	}

	// Guards: round up by 10, cap at +5.
	if (guardCount > 0) {
		const guardBonus = Math.min(GUARD_BONUS_CAP, Math.ceil(guardCount / GUARD_PER_PLUS));
		rating += guardBonus;
	}

	// Defensive buildings: each contributes its fixed bonus once (presence-based).
	for (const key of seenBuildings) {
		rating += DEFENSIVE_BUILDINGS[key];
	}

	return rating;
}

/**
 * Write the computed Defense Rating back to the stronghold actor, but only
 * if it differs from the current value. Skips writes when auto-management
 * is off or the actor isn't a stronghold.
 */
export async function recomputeDefenseRating(stronghold) {
	if (!autoEnabled()) return;
	if (!game.user.isGM) return;
	if (!stronghold || stronghold.type !== "stronghold") return;
	const next = computeDefenseRating(stronghold);
	const current = Number(stronghold.system?.defenseRating ?? 0);
	if (current === next) return;
	await stronghold.update({ "system.defenseRating": next });
}

/**
 * Compute the total Reputation bonus contributed by buildings on this
 * stronghold (each Building counted once regardless of quantity — the book
 * awards reputation when the function is built, not per-copy).
 *
 * Returns { total, contributors: ["Forge", "Mine", ...] }.
 */
export function computeReputationBonus(stronghold) {
	let total = 0;
	const contributors = [];
	for (const item of stronghold.items) {
		if (item.type !== "building") continue;
		const key = item.name?.trim().toLowerCase() ?? "";
		const bonus = REPUTATION_BUILDINGS[key];
		if (bonus == null) continue;
		total += bonus;
		contributors.push(item.name);
	}
	contributors.sort();
	return { total, contributors };
}

/**
 * Inject a small read-only "Reputation Bonus: +X" line under the stronghold
 * header, right next to Defense Rating. Hover shows the contributing
 * buildings. We do NOT change any actor data — the GM still credits the
 * PCs manually.
 */
export function registerReputationHintHook() {
	const injector = (app, html) => {
		const actor = app.actor ?? app.document;
		if (!actor || actor.type !== "stronghold") return;
		const root = html instanceof HTMLElement ? html : (html?.[0] ?? html?.element ?? null);
		if (!root) return;

		// Anchor: the building list (we put the footer right under it,
		// inside the .item-list.buildings border so it visually belongs).
		const list = root.querySelector('.item-list.buildings');
		if (!list) return;
		if (list.querySelector(".fbl-reputation-footer")) return; // dedup

		const { total, contributors } = computeReputationBonus(actor);
		const tooltip = contributors.length
			? game.i18n.format("FBLSE.STRONGHOLD.REPUTATION_TOOLTIP", { list: contributors.join(", ") })
			: game.i18n.localize("FBLSE.STRONGHOLD.REPUTATION_TOOLTIP_EMPTY");

		// Mirror the Hireling-tab "Daily Total" footer pattern: hairline rule
		// across the list, then label-left + value-right.
		const footer = document.createElement("div");
		footer.className = "fbl-reputation-footer fbl-salary-footer";
		footer.title = tooltip;
		footer.innerHTML = `
			<div class="fbl-salary-footer-rule"></div>
			<div class="fbl-salary-footer-row flex row">
				<span class="label">${game.i18n.localize("FBLSE.STRONGHOLD.REPUTATION_BONUS_LABEL")}</span>
				<span class="value">+${total}</span>
			</div>
		`;
		list.appendChild(footer);
	};
	Hooks.on("renderActorSheet", injector);
	Hooks.on("renderForbiddenLandsStrongholdSheet", injector);
}

/**
 * Returns the parent stronghold actor for an item, or null when the item
 * doesn't belong to a stronghold.
 */
function strongholdParent(item) {
	const parent = item?.parent;
	if (!parent || parent.type !== "stronghold") return null;
	return parent;
}

function shouldRecomputeForItem(item) {
	if (!item) return false;
	if (item.type === "hireling") {
		return (item.name?.toLowerCase() ?? "").includes(GUARD_NAME_NEEDLE);
	}
	if (item.type === "building") {
		const key = item.name?.trim().toLowerCase() ?? "";
		return DEFENSIVE_BUILDINGS[key] != null;
	}
	return false;
}

export function registerDefenseHooks() {
	Hooks.on("createItem", async (item) => {
		const sh = strongholdParent(item);
		if (!sh || !shouldRecomputeForItem(item)) return;
		await recomputeDefenseRating(sh);
	});
	Hooks.on("updateItem", async (item, change) => {
		const sh = strongholdParent(item);
		if (!sh) return;
		// Only recompute if a relevant field changed (name or quantity).
		const relevantChange = change?.name !== undefined
			|| change?.system?.quantity !== undefined;
		if (!relevantChange) return;
		if (!shouldRecomputeForItem(item)) return;
		await recomputeDefenseRating(sh);
	});
	Hooks.on("deleteItem", async (item) => {
		const sh = strongholdParent(item);
		if (!sh || !shouldRecomputeForItem(item)) return;
		await recomputeDefenseRating(sh);
	});
}

/**
 * One-time backfill at ready so existing strongholds get a recompute even
 * if no items were touched. Safe to call repeatedly.
 */
export async function backfillDefenseRating() {
	if (!autoEnabled()) return;
	if (!game.user.isGM) return;
	for (const actor of game.actors) {
		if (actor.type !== "stronghold") continue;
		await recomputeDefenseRating(actor);
	}
}
