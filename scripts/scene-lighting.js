import { decode, darknessFor } from "./calendar.js";

/**
 * Scene-lighting automation.
 *
 * Per-scene opt-in via `flags.fbl-stronghold-engine.autoLighting`. When set,
 * the active scene's `environment.darknessLevel` follows the calendar's
 * current Quarter Day × Season cell from the FBL light/darkness table.
 */

const FLAG_SCOPE = "fbl-stronghold-engine";
const FLAG_AUTO  = "autoLighting";

export async function applyLightingToActiveScene() {
	if (!game.user.isGM) return;
	const scene = game.scenes?.active;
	if (!scene) return;
	if (!scene.getFlag(FLAG_SCOPE, FLAG_AUTO)) return;

	const pos = decode(game.time.worldTime);
	const darkLevel = Number(game.settings.get("fbl-stronghold-engine", "darkLevel")) || 0.8;
	const twilightLevel = Number(game.settings.get("fbl-stronghold-engine", "twilightLevel")) || 0.5;
	const target = darknessFor(pos, { darkLevel, twilightLevel });
	const current = scene.environment?.darknessLevel ?? 0;
	if (Math.abs(current - target) < 0.001) return;

	await scene.update(
		{ "environment.darknessLevel": target },
		{ animateDarkness: 4000 },
	);
}

export function registerSceneLightingHooks() {
	Hooks.on("updateWorldTime", () => applyLightingToActiveScene());
	Hooks.on("canvasReady", () => applyLightingToActiveScene());

	// v13 Scene Config injection — the hook fires for ApplicationV2 SceneConfig.
	Hooks.on("renderSceneConfig", (app, html) => {
		try {
			const root = html instanceof HTMLElement
				? html
				: (html?.[0] ?? html?.element ?? null);
			if (!root) return;

			const scene = app.document;
			if (!scene) return;
			const current = !!scene.getFlag(FLAG_SCOPE, FLAG_AUTO);

			// Avoid double-injection on re-render.
			if (root.querySelector(`[data-fbl-flag="${FLAG_AUTO}"]`)) return;

			// Find the environment / lighting section, fall back to first form.
			const anchor =
				root.querySelector('section[data-tab="environment"]') ||
				root.querySelector('section[data-tab="basics"]') ||
				root.querySelector(".tab.active") ||
				root.querySelector("form");
			if (!anchor) return;

			const wrapper = document.createElement("div");
			wrapper.classList.add("form-group");
			wrapper.dataset.fblFlag = FLAG_AUTO;
			wrapper.innerHTML = `
				<label>${game.i18n.localize("FBLSE.SCENE.AUTO_LIGHTING")}</label>
				<div class="form-fields">
					<input type="checkbox" name="flags.${FLAG_SCOPE}.${FLAG_AUTO}" ${current ? "checked" : ""}/>
				</div>
				<p class="hint">${game.i18n.localize("FBLSE.SCENE.AUTO_LIGHTING_HINT")}</p>
			`;
			anchor.appendChild(wrapper);
		} catch (err) {
			console.warn("fbl-stronghold-engine renderSceneConfig hook failed:", err);
		}
	});
}
