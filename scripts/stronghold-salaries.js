/**
 * Stronghold hireling salaries.
 *
 * Verified from Players Handbook p.38: 10 copper = 1 silver, 10 silver = 1 gold.
 * Verified from p.162-163:
 *   - Salaries are paid daily in coin.
 *   - The book lists a Non-Payment D6 table for what happens when a hireling
 *     is not paid. We don't auto-roll — we whisper a card to the GM with the
 *     full table so they can resolve it at the table.
 *   - Hireling.system.salary is a free-text field like "6 copper" or "1 silver".
 *
 * On every Morning quarter we:
 *   1. Sum salaries for every hireling on each stronghold (× system.quantity).
 *   2. Spend the total from coin items in gear, breaking up larger denominations
 *      automatically (e.g. one Silver → 10 Copper) when smaller coins run out.
 *   3. Whichever hirelings couldn't be paid get a flag {unpaid: true, sinceDay: N}
 *      and a non-payment reminder card is whispered to the GM.
 */

import { decode, DAY_SECONDS, QUARTER_DAY_SECONDS } from "./calendar.js";
import { isEveningShift } from "./stronghold-hirelings.js";

const FLAG_SCOPE = "fbl-stronghold-engine";
const FLAG_LAST_PAY_DAY = "lastSalaryPayDay";       // on stronghold actor
const FLAG_UNPAID = "unpaid";                       // on hireling item
const FLAG_UNPAID_SINCE = "unpaidSinceDay";         // on hireling item (absolute day index)
const FLAG_LAST_NONPAY_ROLL = "lastNonPayRollDay";  // on hireling item

// Per book p.163: re-roll on the non-payment table if the hireling still
// hasn't been paid within a week of the previous roll.
const NONPAY_REROLL_DAYS = 7;

const COPPER_PER_SILVER = 10;
const COPPER_PER_GOLD = 100;

/**
 * Parse a salary string like "6 copper", "1 silver", "1 silver per execution"
 * into copper equivalent. Per-event salaries (e.g. Executioner) return 0 —
 * they're not daily.
 */
export function salaryToCopper(salaryStr) {
	if (!salaryStr || typeof salaryStr !== "string") return 0;
	const lower = salaryStr.toLowerCase();
	if (lower.includes("per ") || lower.includes("/ ")) return 0;
	const m = lower.match(/(\d+)\s*(copper|silver|gold)/);
	if (!m) return 0;
	const n = Number(m[1]);
	const unit = m[2];
	if (unit === "copper") return n;
	if (unit === "silver") return n * COPPER_PER_SILVER;
	if (unit === "gold") return n * COPPER_PER_GOLD;
	return 0;
}

function findCoinItem(stronghold, name) {
	const target = name.trim().toLowerCase();
	return stronghold.items.find(
		(i) => i.name?.trim().toLowerCase() === target,
	) ?? null;
}

async function getCoinQty(stronghold, name) {
	const item = findCoinItem(stronghold, name);
	if (!item) return 0;
	return Number(item.system?.quantity ?? 0);
}

/**
 * Look up a coin Item template (world or compendium) so we can create change
 * coins on the fly when breaking larger denominations.
 */
async function findCoinTemplate(name) {
	const target = name.trim().toLowerCase();
	const worldMatch = game.items?.find((i) => i.name?.trim().toLowerCase() === target);
	if (worldMatch) return worldMatch.toObject();
	const packs = game.packs.filter((p) => p.metadata.type === "Item");
	for (const pack of packs) {
		const index = await pack.getIndex();
		const entry = index.find((e) => e.name?.trim().toLowerCase() === target);
		if (entry) {
			const doc = await pack.getDocument(entry._id);
			if (doc) return doc.toObject();
		}
	}
	return null;
}

async function setCoinQty(stronghold, name, qty) {
	const item = findCoinItem(stronghold, name);
	if (item) {
		if (qty <= 0) {
			await item.delete();
		} else {
			await item.update({ "system.quantity": qty });
		}
		return;
	}
	// Item doesn't exist yet — create it from a template if we need a positive
	// quantity (this happens when we break a Gold into Silver and there was no
	// Silver coin item on the stronghold before).
	if (qty <= 0) return;
	const template = await findCoinTemplate(name);
	if (!template) {
		ui.notifications?.warn(
			game.i18n.format("FBLSE.STRONGHOLD.MISSING_TEMPLATE", { name }),
		);
		return;
	}
	template.system = template.system ?? {};
	template.system.quantity = qty;
	delete template._id;
	await stronghold.createEmbeddedDocuments("Item", [template]);
}

/**
 * Spend `copperOwed` from the stronghold's coin items. Walks Copper first,
 * then breaks down Silver, then Gold. Returns the unpaid remainder (0 if
 * fully paid). Mutates coin item quantities in place.
 */
export async function spendCoins(stronghold, copperOwed) {
	if (copperOwed <= 0) return 0;

	let copper = await getCoinQty(stronghold, "Copper Coin");
	let silver = await getCoinQty(stronghold, "Silver Coin");
	let gold = await getCoinQty(stronghold, "Gold Coin");

	// 1. Pay from Copper directly
	const fromCopper = Math.min(copper, copperOwed);
	copper -= fromCopper;
	copperOwed -= fromCopper;

	// 2. Break Silver as needed
	while (copperOwed > 0 && silver > 0) {
		silver -= 1;
		copper += COPPER_PER_SILVER;
		const take = Math.min(copper, copperOwed);
		copper -= take;
		copperOwed -= take;
	}

	// 3. Break Gold as needed
	while (copperOwed > 0 && gold > 0) {
		gold -= 1;
		silver += COPPER_PER_SILVER; // 1 gold = 10 silver
		// Now break the silver to copper if still owing
		while (copperOwed > 0 && silver > 0) {
			silver -= 1;
			copper += COPPER_PER_SILVER;
			const take = Math.min(copper, copperOwed);
			copper -= take;
			copperOwed -= take;
		}
	}

	// Persist new coin quantities (set or delete)
	await setCoinQty(stronghold, "Copper Coin", copper);
	await setCoinQty(stronghold, "Silver Coin", silver);
	await setCoinQty(stronghold, "Gold Coin", gold);

	return copperOwed; // 0 if fully paid, > 0 if remainder still owed
}

/**
 * Format a copper amount as "X gold Y silver Z copper" (skipping zero parts).
 */
export function formatCopper(copper) {
	const g = Math.floor(copper / COPPER_PER_GOLD);
	const s = Math.floor((copper % COPPER_PER_GOLD) / COPPER_PER_SILVER);
	const c = copper % COPPER_PER_SILVER;
	const parts = [];
	if (g) parts.push(`${g} gold`);
	if (s) parts.push(`${s} silver`);
	if (c) parts.push(`${c} copper`);
	return parts.join(", ") || "0 copper";
}

/**
 * Daily salary tick. Called once per Morning quarter for each stronghold.
 * For each hireling, try to pay full daily salary × quantity. If short:
 *   - First time short → mark unpaid, fire non-payment card
 *   - Already unpaid → only fire re-roll card after 7 days have passed
 *   - Stays silent in between (book p.163: "Roll again if hireling doesn't
 *     get paid within a week")
 */
export async function paySalariesForStronghold(stronghold, dayIndex) {
	const lastPaid = stronghold.getFlag(FLAG_SCOPE, FLAG_LAST_PAY_DAY);
	if (lastPaid === dayIndex) return; // already paid today

	const hirelings = stronghold.items.filter((i) => i.type === "hireling");
	if (!hirelings.length) {
		await stronghold.setFlag(FLAG_SCOPE, FLAG_LAST_PAY_DAY, dayIndex);
		return;
	}

	const paidLines = [];
	const newlyUnpaid = [];      // first day they couldn't be paid
	const rerollDue = [];        // unpaid for ≥ 7 days, re-roll on D6

	for (const h of hirelings) {
		const baseDaily = salaryToCopper(h.system?.salary);
		if (baseDaily <= 0) continue; // per-event hireling, skip
		// Official FBL rule: Evening Shift doubles a hireling's daily salary.
		const dailyCopperEach = isEveningShift(h) ? baseDaily * 2 : baseDaily;
		const qty = Math.max(1, Number(h.system?.quantity ?? 1));
		const owed = dailyCopperEach * qty;

		const wasUnpaid = !!h.getFlag(FLAG_SCOPE, FLAG_UNPAID);
		const remainder = await spendCoins(stronghold, owed);

		if (remainder === 0) {
			// Fully paid — clear unpaid flag if there was one
			if (wasUnpaid) {
				await h.unsetFlag(FLAG_SCOPE, FLAG_UNPAID);
				await h.unsetFlag(FLAG_SCOPE, FLAG_UNPAID_SINCE);
				await h.unsetFlag(FLAG_SCOPE, FLAG_LAST_NONPAY_ROLL);
			}
			paidLines.push(`<li><b>${h.name}</b>${qty > 1 ? ` ×${qty}` : ""}: ${formatCopper(owed)}</li>`);
			continue;
		}

		// Partially or fully unpaid this day.
		const shortLine = `<b>${h.name}</b>${qty > 1 ? ` ×${qty}` : ""}: short by ${formatCopper(remainder)} of ${formatCopper(owed)}`;

		if (!wasUnpaid) {
			// First-time miss — mark + fire roll card now.
			await h.setFlag(FLAG_SCOPE, FLAG_UNPAID, true);
			await h.setFlag(FLAG_SCOPE, FLAG_UNPAID_SINCE, dayIndex);
			await h.setFlag(FLAG_SCOPE, FLAG_LAST_NONPAY_ROLL, dayIndex);
			newlyUnpaid.push({ html: `<li>${shortLine}</li>`, item: h });
			continue;
		}

		// Already unpaid — only re-roll after a week has passed since last roll.
		const lastRoll = h.getFlag(FLAG_SCOPE, FLAG_LAST_NONPAY_ROLL) ?? dayIndex;
		if (dayIndex - lastRoll >= NONPAY_REROLL_DAYS) {
			await h.setFlag(FLAG_SCOPE, FLAG_LAST_NONPAY_ROLL, dayIndex);
			rerollDue.push({ html: `<li>${shortLine}</li>`, item: h });
		}
		// else: silent — already aware they're unpaid, no spam.
	}

	await stronghold.setFlag(FLAG_SCOPE, FLAG_LAST_PAY_DAY, dayIndex);

	const paidChatOn = game.settings.get(FLAG_SCOPE, "salaryPaidChat");

	// Post a card if we have unpaids (always — never suppressed) OR if paid
	// chat is enabled and someone got paid. Unpaid info is included in either
	// case so the GM sees the full story.
	if (newlyUnpaid.length) {
		// Unpaid path: always post, regardless of paidChat setting.
		await postSalaryCard(
			stronghold,
			paidChatOn ? paidLines : [],
			newlyUnpaid.map((u) => u.html),
		);
		await postNonPaymentTable(stronghold, "first");
	} else if (paidChatOn && paidLines.length) {
		// Pure-paid path, suppressible.
		await postSalaryCard(stronghold, paidLines, []);
	}

	// Re-roll cards are critical (a hireling has been unpaid for a week) —
	// always post, regardless of paidChat setting.
	if (rerollDue.length) {
		await postSalaryCard(
			stronghold,
			[],
			rerollDue.map((u) => u.html),
			/* rerollMode */ true,
		);
		await postNonPaymentTable(stronghold, "reroll");
	}
}

async function postSalaryCard(stronghold, paidLines, unpaidLines, rerollMode = false) {
	const enrich = foundry.applications?.ux?.TextEditor?.implementation?.enrichHTML
		?? TextEditor.enrichHTML;

	const paidSection = paidLines.length
		? `<p><b>${game.i18n.localize("FBLSE.SALARIES.PAID_HEADER")}</b></p>
		   <ul style="margin:0 0 4px 0;padding-left:18px;">${paidLines.join("")}</ul>`
		: "";

	const unpaidHeaderKey = rerollMode
		? "FBLSE.SALARIES.UNPAID_HEADER_REROLL"
		: "FBLSE.SALARIES.UNPAID_HEADER";

	const unpaidSection = unpaidLines.length
		? `<p><b>${game.i18n.localize(unpaidHeaderKey)}</b></p>
		   <ul style="margin:0 0 4px 0;padding-left:18px;">${unpaidLines.join("")}</ul>
		   <p>${game.i18n.localize("FBLSE.SALARIES.UNPAID_HINT")}</p>`
		: "";

	const title = game.i18n.localize(
		rerollMode
			? "FBLSE.SALARIES.CARD_TITLE_REROLL"
			: unpaidLines.length
				? "FBLSE.SALARIES.CARD_TITLE_UNPAID"
				: "FBLSE.SALARIES.CARD_TITLE_PAID",
	);

	const rawContent = `
		<div class="forbidden-lands chat-item">
			<div class="border">
				<div class="link-header">
					<h3>${title} — ${stronghold.name}</h3>
				</div>
				${paidSection}
				${unpaidSection}
			</div>
		</div>
	`;
	const content = await enrich.call(TextEditor, rawContent, { async: true });

	// Public chat — players need to see when their hirelings get paid (or don't).
	await ChatMessage.create({ content });
}

async function postNonPaymentTable(stronghold, mode = "first") {
	const enrich = foundry.applications?.ux?.TextEditor?.implementation?.enrichHTML
		?? TextEditor.enrichHTML;

	const rows = [1, 2, 3, 4, 5, 6].map((n) => {
		const effect = game.i18n.localize(`FBLSE.SALARIES.NONPAY_D6_${n}`);
		return `<tr><td style="text-align:center;width:24px;"><b>${n}</b></td><td>${effect}</td></tr>`;
	}).join("");

	const introKey = mode === "reroll"
		? "FBLSE.SALARIES.NONPAY_TABLE_INTRO_REROLL"
		: "FBLSE.SALARIES.NONPAY_TABLE_INTRO";

	const rawContent = `
		<div class="forbidden-lands chat-item">
			<div class="border">
				<div class="link-header">
					<h3><span class="skullz">l</span>&nbsp;${game.i18n.localize("FBLSE.SALARIES.NONPAY_TABLE_TITLE")}</h3>
				</div>
				<p>${game.i18n.format(introKey, { stronghold: stronghold.name })}</p>
				<table style="width:100%;border-collapse:collapse;">
					<thead><tr><th style="width:24px;">D6</th><th>${game.i18n.localize("FBLSE.SALARIES.EFFECT")}</th></tr></thead>
					<tbody>${rows}</tbody>
				</table>
			</div>
		</div>
	`;
	const content = await enrich.call(TextEditor, rawContent, { async: true });

	// Public — players consult the table together with the GM.
	await ChatMessage.create({ content });
}

/**
 * Called from the master tick. Pays salaries for ALL strongholds whenever a
 * tick lands on a Morning quarter. Idempotent via per-day flag.
 */
export async function tickSalariesIfMorning(quarter, absoluteQuarter) {
	if (!game.user.isGM) return;
	if (quarter !== "morning") return;
	const dayIndex = Math.floor(absoluteQuarter / 4);
	for (const actor of game.actors) {
		if (actor.type !== "stronghold") continue;
		await paySalariesForStronghold(actor, dayIndex);
	}
}

/**
 * Sum the daily salary cost for a stronghold (in copper, including unpaid
 * per-event hirelings as 0). Used by the sheet-footer total row.
 */
export function totalDailySalaryCopper(stronghold) {
	let total = 0;
	for (const h of stronghold.items) {
		if (h.type !== "hireling") continue;
		const base = salaryToCopper(h.system?.salary);
		const each = isEveningShift(h) ? base * 2 : base;
		const qty = Math.max(1, Number(h.system?.quantity ?? 1));
		total += each * qty;
	}
	return total;
}

/**
 * Sheet hook: inject a "Daily Total" footer row into the hireling tab.
 */
export function registerSalaryFooterHook() {
	const injector = (app, html) => {
		const actor = app.actor ?? app.document;
		if (!actor || actor.type !== "stronghold") return;

		const root = html instanceof HTMLElement
			? html
			: (html?.[0] ?? html?.element ?? null);
		if (!root) return;

		const list = root.querySelector(".item-list.hirelings");
		if (!list) return;
		if (list.querySelector(".fbl-salary-footer")) return; // dedup

		const totalCopper = totalDailySalaryCopper(actor);
		const formatted = formatCopper(totalCopper);

		const footer = document.createElement("div");
		footer.className = "fbl-salary-footer";
		footer.innerHTML = `
			<div class="fbl-salary-footer-rule"></div>
			<div class="fbl-salary-footer-row flex row gap">
				<span class="label">${game.i18n.localize("FBLSE.SALARIES.DAILY_TOTAL")}</span>
				<span class="value">${formatted}</span>
			</div>
		`;
		list.appendChild(footer);
	};

	Hooks.on("renderActorSheet", injector);
	Hooks.on("renderForbiddenLandsStrongholdSheet", injector);
}
