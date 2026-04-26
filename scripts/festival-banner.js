/**
 * Festival Banner — custom 15-second notification overlay.
 *
 * Fired by the calendar tick logic when a festival is approaching at one of
 * the configured day-thresholds (10 days, 3 days, day-of). Styled to match
 * the Forbidden Lands look: dark parchment, IM Fell Pica SC header, gold
 * accent. Anchored top-center over the canvas, fades out after 15s.
 *
 * Why custom instead of ui.notifications: we want a thematic look, multi-
 * line content, and to be able to broadcast it to all players (the standard
 * toast is per-client and visually generic).
 */

import { decode, nextFestival, absoluteDayIndex } from "./calendar.js";

const MODULE_ID = "fbl-stronghold-engine";
const FLAG_LAST_NOTIFIED = "lastFestivalNotificationDay";
const SOCKET = "module.fbl-stronghold-engine";

/**
 * Show a festival banner on this client. Fades in, holds, fades out, removes.
 *
 * @param {{ festivalLabel: string, daysAway: number }} payload
 */
export function showFestivalBanner(payload) {
	// Localize lazily — client locale.
	const title = game.i18n.localize(payload.festivalLabel);
	let body;
	if (payload.daysAway === 0) {
		body = game.i18n.localize("FBLSE.BANNER.TODAY");
	} else if (payload.daysAway === 1) {
		body = game.i18n.localize("FBLSE.BANNER.TOMORROW");
	} else {
		body = game.i18n.format("FBLSE.BANNER.IN_DAYS", { days: payload.daysAway });
	}

	// Remove any existing banner first so a rapid repeat doesn't stack.
	document.getElementById("fbl-festival-banner")?.remove();

	const banner = document.createElement("div");
	banner.id = "fbl-festival-banner";
	banner.classList.add("fbl-festival-banner", "forbidden-lands", "app", "border");
	banner.innerHTML = `
		<div class="ornament top"><span class="fbl-swords">x</span></div>
		<div class="title">${title}</div>
		<div class="body">${body}</div>
		<div class="ornament bottom"><span class="fbl-skull">l</span></div>
	`;
	document.body.appendChild(banner);

	// Trigger fade-in next frame.
	requestAnimationFrame(() => banner.classList.add("visible"));

	// Schedule fade-out + removal.
	const VISIBLE_MS = 12000;
	const FADE_MS = 1000;
	setTimeout(() => banner.classList.remove("visible"), VISIBLE_MS);
	setTimeout(() => banner.remove(), VISIBLE_MS + FADE_MS + 100);
}

/**
 * Process a worldTime change: if we crossed into a new day on which a festival
 * threshold is met, broadcast a banner to everyone.
 *
 * GM-only: only the GM checks and broadcasts. Other clients receive via socket.
 */
export async function checkFestivalNotifications() {
	if (!game.user.isGM) return;
	if (!game.settings.get(MODULE_ID, "festivalNotifications")) return;

	const pos = decode(game.time.worldTime);
	const { festivalLabel, daysAway } = nextFestival(pos);
	const thresholds = [10, 3, 0];
	if (!thresholds.includes(daysAway)) return;

	// Dedup: store "fired-on-day-X-for-festival-Y" state per-world.
	const today = absoluteDayIndex(pos);
	const key = `${today}:${pos.phase.festival}:${daysAway}`;
	const last = game.settings.get(MODULE_ID, FLAG_LAST_NOTIFIED) ?? "";
	if (last === key) return;
	await game.settings.set(MODULE_ID, FLAG_LAST_NOTIFIED, key);

	const payload = { festivalLabel, daysAway };
	showFestivalBanner(payload);
	game.socket.emit(SOCKET, { type: "festival-banner", payload });
}

/**
 * Register socket listener so all players see the banner.
 */
export function registerFestivalBannerSocket() {
	game.socket.on(SOCKET, (msg) => {
		if (msg?.type === "festival-banner" && msg.payload) {
			showFestivalBanner(msg.payload);
		}
	});
}

/**
 * Manually fire a banner via macro / debug.
 */
export function debugFireBanner(daysAway = 0) {
	const pos = decode(game.time.worldTime);
	const { festivalLabel } = nextFestival(pos);
	const payload = { festivalLabel, daysAway };
	showFestivalBanner(payload);
	game.socket?.emit(SOCKET, { type: "festival-banner", payload });
}
