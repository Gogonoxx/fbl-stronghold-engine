/**
 * Wilderness-deployed hirelings (Hunter, Lumberjack).
 *
 * These hirelings don't need a stronghold building — they go out into the
 * wild and bring resources back. Players toggle "deployed" on the hireling
 * item itself in the hireling tab.
 *
 * ARCHITECTURE
 *
 * Same hybrid pattern as buildings:
 *   - PRESET (this file): inputs, outputs, working quarters, weekly reminder
 *   - USER STATE (flag on the hireling item): { deployed }
 *
 * Output scales with the hireling's `system.quantity` so two Hunters bring
 * back twice the meat/pelts.
 */

import { QUARTERS, QUARTER_DAY_SECONDS } from "./calendar.js";

const FLAG_SCOPE = "fbl-stronghold-engine";
const FLAG_DEPLOYED = "deployed";
const FLAG_EVENING_SHIFT = "eveningShift";
const FLAG_REMINDER_STARTED_AT = "reminderStartedAt";
const FLAG_LAST_REMINDER_Q = "lastReminderQ";

/**
 * Hireling presets keyed by name (case-insensitive partial). Match
 * "Hireling - Hunter" / "hunter".
 */
export const HIRELING_PRESETS = {
	hunter: {
		// Book PHB p.175: "Produces one unit of MEAT and PELT per Quarter
		// Day's work in the wilderness. Roll one Base Die for each week. If
		// you roll a [skull], the hunter is attacked by a wild beast. Roll
		// the die again — if you roll [skull], the hunter is killed."
		// Standard hireling work hours: morning + day. Evening shift
		// requires the "Evening Shift" toggle (doubles salary, +50% output).
		nameMatch: "hunter",
		workingQuarters: ["morning", "day"],
		outputs: { Meat: 1, Pelt: 1 },
		weeklyReminder: "hunterAttack",
	},
	lumberjack: {
		// Book PHB p.175: "Produces two units of WOOD per Quarter Day's work
		// in the FOREST or DARK FOREST terrain types."
		nameMatch: "lumberjack",
		workingQuarters: ["morning", "day"],
		outputs: { Wood: 2 },
	},
};

const HIRELING_REMINDERS = {
	hunterAttack: {
		title: "FBLSE.HIRELING.REMINDER.HUNTER_ATTACK_TITLE",
		body: "FBLSE.HIRELING.REMINDER.HUNTER_ATTACK_BODY",
	},
};

export function getHirelingPreset(hirelingItem) {
	const name = hirelingItem?.name?.toLowerCase() ?? "";
	for (const preset of Object.values(HIRELING_PRESETS)) {
		if (name.includes(preset.nameMatch)) return preset;
	}
	return null;
}

export function isDeployed(hirelingItem) {
	return !!hirelingItem.getFlag(FLAG_SCOPE, FLAG_DEPLOYED);
}

/**
 * Evening Shift — official FBL rule: hirelings normally work morning + day.
 * If the player wants them to also work the evening, the salary is doubled
 * for that day. Available on every hireling, not just wilderness types.
 */
export function isEveningShift(hirelingItem) {
	return !!hirelingItem.getFlag(FLAG_SCOPE, FLAG_EVENING_SHIFT);
}

export async function setEveningShift(hirelingItem, on) {
	if (on) await hirelingItem.setFlag(FLAG_SCOPE, FLAG_EVENING_SHIFT, true);
	else await hirelingItem.unsetFlag(FLAG_SCOPE, FLAG_EVENING_SHIFT);
}

/**
 * How many matching-hireling units have the Overtime (Evening Shift) flag set?
 * Sums `system.quantity` across all matching hirelings whose flag is on.
 * Used by building production to compute how many building copies actually
 * run in Evening (one paired hireling per building).
 */
export function countOvertimeHirelings(stronghold, expectedStaff) {
	if (!expectedStaff?.length) return 0;
	let sum = 0;
	for (const h of stronghold.items) {
		if (h.type !== "hireling") continue;
		const name = h.name?.toLowerCase() ?? "";
		if (!expectedStaff.some((needle) => name.includes(needle.toLowerCase()))) continue;
		if (!isEveningShift(h)) continue;
		sum += Math.max(1, Number(h.system?.quantity ?? 1));
	}
	return sum;
}

/**
 * Backwards-compatible boolean check (kept so callers that just want "any
 * overtime hireling here?" still work).
 */
export function strongholdHasEveningShiftFor(stronghold, expectedStaff) {
	return countOvertimeHirelings(stronghold, expectedStaff) > 0;
}

export async function setDeployed(hirelingItem, deployed) {
	if (deployed) {
		await hirelingItem.setFlag(FLAG_SCOPE, FLAG_DEPLOYED, true);
	} else {
		await hirelingItem.unsetFlag(FLAG_SCOPE, FLAG_DEPLOYED);
		// Reset reminder anchor too so a re-deploy starts a fresh week.
		await hirelingItem.unsetFlag(FLAG_SCOPE, FLAG_REMINDER_STARTED_AT);
		await hirelingItem.unsetFlag(FLAG_SCOPE, FLAG_LAST_REMINDER_Q);
	}
}

/**
 * Run a single hireling's wilderness production for one Quarter Day.
 * Returns a "produced" report (or null) suitable for the existing digest.
 */
export async function runHirelingOnce(stronghold, hirelingItem, quarter, incrementItem) {
	const preset = getHirelingPreset(hirelingItem);
	if (!preset) return null;
	if (!isDeployed(hirelingItem)) return null;
	const allowedQuarters = isEveningShift(hirelingItem)
		? [...preset.workingQuarters, "evening"]
		: preset.workingQuarters;
	if (!allowedQuarters.includes(quarter)) return null;

	const count = Math.max(1, Number(hirelingItem.system?.quantity ?? 1));
	const outputsParts = [];
	for (const [name, perRun] of Object.entries(preset.outputs)) {
		const total = perRun * count;
		await incrementItem(stronghold, name, total);
		outputsParts.push(`${total} ${name}`);
	}
	return {
		building: hirelingItem.name,
		kind: "produced",
		inputsStr: null,
		outputsStr: outputsParts.join(", "),
		runs: count,
	};
}

/**
 * Weekly reminder for hirelings (Hunter beast attack). Same shape as
 * checkWeeklyReminder for buildings: anchor on first deploy, fire every
 * 28 quarters (= 7 days).
 */
export async function checkHirelingWeeklyReminder(stronghold, hirelingItem, absoluteQuarter) {
	const preset = getHirelingPreset(hirelingItem);
	if (!preset?.weeklyReminder) return;
	if (!isDeployed(hirelingItem)) return;
	const reminder = HIRELING_REMINDERS[preset.weeklyReminder];
	if (!reminder) return;

	const days = Math.max(1, Number(game.settings.get("fbl-stronghold-engine", "hunterAttackReminderDays")) || 7);
	const intervalQuarters = days * 4;
	const lastFired = hirelingItem.getFlag(FLAG_SCOPE, FLAG_LAST_REMINDER_Q);

	if (typeof lastFired !== "number") {
		await hirelingItem.setFlag(FLAG_SCOPE, FLAG_REMINDER_STARTED_AT, absoluteQuarter);
		await hirelingItem.setFlag(FLAG_SCOPE, FLAG_LAST_REMINDER_Q, absoluteQuarter);
		return;
	}

	if (absoluteQuarter - lastFired < intervalQuarters) return;
	await hirelingItem.setFlag(FLAG_SCOPE, FLAG_LAST_REMINDER_Q, absoluteQuarter);

	const title = game.i18n.localize(reminder.title);
	const body = game.i18n.format(reminder.body, {
		hireling: hirelingItem.name,
		stronghold: stronghold.name,
		count: Math.max(1, Number(hirelingItem.system?.quantity ?? 1)),
		skull: '<span class="skullz">l</span>',
	});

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

/* ─── Sheet-Tab Inline UI ───────────────────────────────────────── */

export function registerHirelingSheetHook() {
	const injector = (app, html, _data) => {
		const actor = app.actor ?? app.document;
		if (!actor || actor.type !== "stronghold") return;

		const root = html instanceof HTMLElement
			? html
			: (html?.[0] ?? html?.element ?? null);
		if (!root) return;

		// Header labels for our two toggles, in the same fixed-width slots
		// that .fbl-hireling-controls reserves on each row.
		const headerRow = root.querySelector('.header.hireling');
		if (headerRow && !headerRow.querySelector(".fbl-hireling-header")) {
			const wrap = document.createElement("span");
			wrap.className = "fbl-hireling-header fbl-hireling-controls";
			wrap.innerHTML = `
				<b class="fbl-header-cell fbl-header-deploy">${game.i18n.localize("FBLSE.HIRELING.HEADER_DEPLOY")}</b>
				<b class="fbl-header-cell fbl-header-overtime">${game.i18n.localize("FBLSE.HIRELING.HEADER_OVERTIME")}</b>
			`;
			const salaryHeader = headerRow.querySelector('b.salary');
			if (salaryHeader) headerRow.insertBefore(wrap, salaryHeader);
			else headerRow.appendChild(wrap);
		}

		const rows = root.querySelectorAll('.hireling.item[data-item-id]');
		rows.forEach((row) => {
			const itemId = row.dataset.itemId;
			const item = actor.items.get(itemId);
			if (!item) return;
			if (row.querySelector(".fbl-hireling-controls")) return;

			const preset = getHirelingPreset(item);   // null for non-wilderness
			const isWilderness = !!preset;

			// Body toggles are icon-only — the column header above already
			// labels them ("Deploy", "Overtime"). Tooltip provides the long
			// description on hover.
			const deployActive = isDeployed(item);
			const deployHtml = isWilderness ? `
				<a class="condition fbl-toggle-label ${deployActive ? "active" : ""}"
				   title="${game.i18n.localize("FBLSE.HIRELING.DEPLOYED")}"
				   data-fbl-action="toggleDeploy">
					<i class="far ${deployActive ? "fa-times-circle" : "fa-circle"}"></i>
				</a>
			` : `<span class="fbl-condition-placeholder"></span>`;

			const eveningActive = isEveningShift(item);
			const eveningHtml = `
				<a class="condition fbl-toggle-label ${eveningActive ? "active" : ""}"
				   title="${game.i18n.localize("FBLSE.HIRELING.OVERTIME_HINT")}"
				   data-fbl-action="toggleEvening">
					<i class="far ${eveningActive ? "fa-times-circle" : "fa-circle"}"></i>
				</a>
			`;

			const wrapper = document.createElement("div");
			wrapper.className = "fbl-hireling-controls";
			// Deploy on the left, Overtime on the right (user-preferred order).
			wrapper.innerHTML = `${deployHtml}${eveningHtml}`;

			// Place controls between Name and Salary so the row reads:
			//   Name | [Deploy] [Overtime] | Salary | Number | (button)
			// (User-confirmed layout — restored after a bad refactor.)
			const salaryEl = row.querySelector(".salary");
			const quantityEl = row.querySelector("input.quantity");
			const anchor = salaryEl ?? quantityEl ?? row.querySelector(".button");
			if (anchor) row.insertBefore(wrapper, anchor);
			else row.appendChild(wrapper);

			const toggleConditionAnchor = (anchor) => {
				const wasOn = anchor.classList.contains("active");
				const nowOn = !wasOn;
				anchor.classList.toggle("active", nowOn);
				const icon = anchor.querySelector("i");
				if (icon) icon.className = `far ${nowOn ? "fa-times-circle" : "fa-circle"}`;
				return nowOn;
			};

			wrapper.querySelector('[data-fbl-action="toggleDeploy"]')?.addEventListener("click", async (ev) => {
				ev.preventDefault();
				ev.stopPropagation();
				const nowOn = toggleConditionAnchor(ev.currentTarget);
				await setDeployed(item, nowOn);
			});
			wrapper.querySelector('[data-fbl-action="toggleEvening"]')?.addEventListener("click", async (ev) => {
				ev.preventDefault();
				ev.stopPropagation();
				const nowOn = toggleConditionAnchor(ev.currentTarget);
				await setEveningShift(item, nowOn);
			});
		});
	};
	Hooks.on("renderActorSheet", injector);
	Hooks.on("renderForbiddenLandsStrongholdSheet", injector);
}
