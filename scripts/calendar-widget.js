import {
	PHASES, QUARTERS, QUARTER_DAY_SECONDS, DAY_SECONDS,
	decode, secondsToNextQuarter, encode,
} from "./calendar.js";

/**
 * Calendar Widget — ApplicationV2 pinned above #players.
 *
 * Architecture mirrors SmallTime (unsoluble/smalltime):
 *   1. Real ApplicationV2 with HandlebarsApplicationMixin
 *   2. _onRender pins the app's element before #players
 *   3. renderPlayers / renderPlayerList hooks re-pin on Foundry re-renders
 *   4. CSS: .pinned class uses position:relative inside the right column
 *
 * Why an App, not a raw <aside>: Foundry re-renders the players list and
 * sidebar at various points (joined/left, settings change). A raw DOM node
 * gets clobbered or shadowed. ApplicationV2 owns its element lifecycle and
 * stays clickable.
 */

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

const QUARTER_ICONS = {
	morning: { fa: "fa-solid fa-sunrise" },
	day:     { fa: "fa-solid fa-sun" },
	evening: { fa: "fa-solid fa-sunset" },
	night:   { fa: "fa-solid fa-moon" },
};

const MODULE_ID = "fbl-stronghold-engine";

function getYearOffset() {
	try { return Number(game.settings.get(MODULE_ID, "yearOffset")) || 0; }
	catch { return 0; }
}

function getPlayersAnchor() {
	return document.getElementById("players-active")
		|| document.getElementById("players")
		|| document.getElementById("players-inactive");
}

export class CalendarWidget extends HandlebarsApplicationMixin(ApplicationV2) {
	static DEFAULT_OPTIONS = {
		id: "fbl-calendar-app",
		tag: "section",
		classes: ["fbl-calendar", "forbidden-lands"],
		window: {
			frame: false,        // No window chrome — we handle our own look
			positioned: false,   // Pinned, not absolute-positioned
		},
		position: { width: 220, height: "auto" },
		actions: {
			setQuarter: CalendarWidget.#onSetQuarter,
			advanceQuarter: CalendarWidget.#onAdvanceQuarter,
			advanceDay: CalendarWidget.#onAdvanceDay,
			rewindQuarter: CalendarWidget.#onRewindQuarter,
			rewindDay: CalendarWidget.#onRewindDay,
			openSetDate: CalendarWidget.#onOpenSetDate,
		},
	};

	static PARTS = {
		body: { template: "modules/fbl-stronghold-engine/templates/calendar-widget.hbs" },
	};

	async _prepareContext() {
		const pos = decode(game.time.worldTime);
		const baseTime = game.time.worldTime - pos.secondsIntoQuarter - pos.quarterIndex * QUARTER_DAY_SECONDS;

		const quarters = QUARTERS.map((q, i) => {
			const probe = decode(baseTime + i * QUARTER_DAY_SECONDS);
			return {
				index: i,
				key: q,
				label: game.i18n.localize(`FBLSE.QUARTER.${q.toUpperCase()}`),
				iconClass: QUARTER_ICONS[q].fa,
				active: i === pos.quarterIndex,
				dark: !probe.isLight,
			};
		});

		return {
			isGM: game.user.isGM,
			phaseLabel: game.i18n.localize(pos.phase.label),
			seasonLabel: game.i18n.localize(`FBLSE.SEASON.${pos.season.toUpperCase()}`),
			festivalLabel: pos.isFestival ? game.i18n.localize(pos.phase.festivalLabel) : null,
			isFestival: pos.isFestival,
			dayOfPhase: pos.dayOfPhase,
			phaseDays: pos.phase.days,
			year: pos.year + getYearOffset(),
			yearLabel: game.i18n.localize("FBLSE.UI.YEAR"),
			advanceQuarterLabel: game.i18n.localize("FBLSE.UI.ADVANCE_QUARTER"),
			advanceDayLabel: game.i18n.localize("FBLSE.UI.ADVANCE_DAY"),
			rewindQuarterLabel: game.i18n.localize("FBLSE.UI.REWIND_QUARTER"),
			rewindDayLabel: game.i18n.localize("FBLSE.UI.REWIND_DAY"),
			quarters,
		};
	}

	async _onRender(context, options) {
		await super._onRender(context, options);
		this.#pinAboveSidebar();
	}

	#pinAboveSidebar() {
		const anchor = getPlayersAnchor();
		if (!anchor || !this.element) return false;

		if (this.element.nextElementSibling !== anchor) {
			anchor.insertAdjacentElement("beforebegin", this.element);
		}
		this.element.classList.add("pinned");
		return true;
	}

	async close(options = {}) {
		CalendarWidget._isOpen = false;
		return super.close(options);
	}

	static _isOpen = false;
	static _instance = null;

	static getInstance() {
		if (!CalendarWidget._instance) CalendarWidget._instance = new CalendarWidget();
		return CalendarWidget._instance;
	}

	/* ─── Actions ─────────────────────────────────────────────── */

	static async #onSetQuarter(_event, target) {
		if (!game.user.isGM) return ui.notifications.warn(game.i18n.localize("FBLSE.UI.GM_ONLY"));
		const targetQ = Number(target.dataset.quarterIndex);
		const pos = decode(game.time.worldTime);
		let delta = (targetQ - pos.quarterIndex) * QUARTER_DAY_SECONDS - pos.secondsIntoQuarter;
		if (delta === 0) delta = DAY_SECONDS;
		await game.time.advance(delta);
	}

	static async #onAdvanceQuarter(_event, _target) {
		if (!game.user.isGM) return ui.notifications.warn(game.i18n.localize("FBLSE.UI.GM_ONLY"));
		await game.time.advance(secondsToNextQuarter(game.time.worldTime));
	}

	static async #onAdvanceDay(_event, _target) {
		if (!game.user.isGM) return ui.notifications.warn(game.i18n.localize("FBLSE.UI.GM_ONLY"));
		await game.time.advance(DAY_SECONDS);
	}

	static async #onRewindQuarter(_event, _target) {
		if (!game.user.isGM) return ui.notifications.warn(game.i18n.localize("FBLSE.UI.GM_ONLY"));
		// Step back to the start of the previous quarter (snap if mid-quarter,
		// else go a full quarter back).
		const into = ((game.time.worldTime % QUARTER_DAY_SECONDS) + QUARTER_DAY_SECONDS) % QUARTER_DAY_SECONDS;
		const delta = into === 0 ? -QUARTER_DAY_SECONDS : -into;
		await game.time.advance(delta);
	}

	static async #onRewindDay(_event, _target) {
		if (!game.user.isGM) return ui.notifications.warn(game.i18n.localize("FBLSE.UI.GM_ONLY"));
		await game.time.advance(-DAY_SECONDS);
	}

	static async #onOpenSetDate(_event, _target) {
		if (!game.user.isGM) return ui.notifications.warn(game.i18n.localize("FBLSE.UI.GM_ONLY"));

		const pos = decode(game.time.worldTime);
		const yearOffset = getYearOffset();
		const displayedYear = pos.year + yearOffset;

		const phaseOptions = PHASES.map((p, i) =>
			`<option value="${i}" ${i === pos.phaseIndex ? "selected" : ""}>${game.i18n.localize(p.label)} (${p.days} ${game.i18n.localize("FBLSE.UI.DAYS")})</option>`
		).join("");

		const quarterOptions = QUARTERS.map((q, i) =>
			`<option value="${i}" ${i === pos.quarterIndex ? "selected" : ""}>${game.i18n.localize(`FBLSE.QUARTER.${q.toUpperCase()}`)}</option>`
		).join("");

		const content = `
			<form class="fbl-set-date">
				<div class="form-group">
					<label>${game.i18n.localize("FBLSE.UI.YEAR")}</label>
					<input type="number" name="year" value="${displayedYear}" step="1"/>
				</div>
				<div class="form-group">
					<label>${game.i18n.localize("FBLSE.UI.PHASE")}</label>
					<select name="phaseIndex">${phaseOptions}</select>
				</div>
				<div class="form-group">
					<label>${game.i18n.localize("FBLSE.UI.DAY")}</label>
					<input type="number" name="dayOfPhase" value="${pos.dayOfPhase}" min="1" max="46" step="1"/>
				</div>
				<div class="form-group">
					<label>${game.i18n.localize("FBLSE.UI.QUARTER")}</label>
					<select name="quarterIndex">${quarterOptions}</select>
				</div>
			</form>
		`;

		await foundry.applications.api.DialogV2.prompt({
			window: { title: game.i18n.localize("FBLSE.UI.SET_DATE_TITLE") },
			content,
			ok: {
				label: game.i18n.localize("FBLSE.UI.SET_DATE"),
				callback: (_event, button, dialog) => {
					// DialogV2 passes the clicked button; the form is on the dialog element.
					const dialogEl = dialog?.element ?? button?.form ?? button?.closest?.("dialog");
					const form = dialogEl?.querySelector?.("form") ?? button?.form;
					if (!form) return;

					const inputYear = Number(form.elements.year?.value ?? form.querySelector('[name="year"]')?.value);
					const phaseIndex = Number(form.elements.phaseIndex?.value ?? form.querySelector('[name="phaseIndex"]')?.value);
					const dayInput = Number(form.elements.dayOfPhase?.value ?? form.querySelector('[name="dayOfPhase"]')?.value);
					const dayOfPhase = Math.max(1, Math.min(PHASES[phaseIndex].days, dayInput));
					const quarterIndex = Number(form.elements.quarterIndex?.value ?? form.querySelector('[name="quarterIndex"]')?.value);

					const internalYear = inputYear - yearOffset;
					const targetTime = encode({ year: internalYear, phaseIndex, dayOfPhase, quarterIndex });
					const delta = targetTime - game.time.worldTime;
					if (Math.abs(delta) < 1) return;
					game.time.advance(delta);
				},
			},
			rejectClose: false,
		});
	}
}

/* ─── Public API ─────────────────────────────────────────────── */

export async function mountCalendarWidget() {
	const app = CalendarWidget.getInstance();
	await app.render({ force: true });
	CalendarWidget._isOpen = true;
	return app;
}

export function unmountCalendarWidget() {
	if (CalendarWidget._instance) CalendarWidget._instance.close();
}

/* ─── Lifecycle hooks (invoked from init.js) ─────────────────── */

let _renderPlayersHook = null;
let _renderPlayerListHook = null;
let _updateWorldTimeHook = null;

export function registerWidgetHooks() {
	// Re-pin on player list re-renders (SmallTime pattern).
	const repin = () => {
		if (CalendarWidget._instance?.element) {
			const anchor = getPlayersAnchor();
			if (anchor && CalendarWidget._instance.element.nextElementSibling !== anchor) {
				anchor.insertAdjacentElement("beforebegin", CalendarWidget._instance.element);
				CalendarWidget._instance.element.classList.add("pinned");
			}
		}
	};
	_renderPlayersHook = Hooks.on("renderPlayers", repin);
	_renderPlayerListHook = Hooks.on("renderPlayerList", repin);

	// Re-render on time changes.
	_updateWorldTimeHook = Hooks.on("updateWorldTime", () => {
		if (CalendarWidget._instance?.rendered) {
			CalendarWidget._instance.render(false);
		}
	});
}

export function unregisterWidgetHooks() {
	if (_renderPlayersHook) Hooks.off("renderPlayers", _renderPlayersHook);
	if (_renderPlayerListHook) Hooks.off("renderPlayerList", _renderPlayerListHook);
	if (_updateWorldTimeHook) Hooks.off("updateWorldTime", _updateWorldTimeHook);
	_renderPlayersHook = _renderPlayerListHook = _updateWorldTimeHook = null;
}
