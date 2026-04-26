import {
	mountCalendarWidget,
	unmountCalendarWidget,
	registerWidgetHooks,
	unregisterWidgetHooks,
	CalendarWidget,
} from "./calendar-widget.js";
import { registerSceneLightingHooks } from "./scene-lighting.js";
import {
	checkFestivalNotifications,
	registerFestivalBannerSocket,
	debugFireBanner,
} from "./festival-banner.js";
import {
	tickAllStrongholds,
	registerBuildingPresetHook,
	registerStrongholdSheetHook,
	migrateLegacyRecipes,
} from "./stronghold-recipes.js";
import { registerSalaryFooterHook } from "./stronghold-salaries.js";
import { registerHirelingSheetHook } from "./stronghold-hirelings.js";
import { registerDefenseHooks, backfillDefenseRating, registerReputationHintHook } from "./stronghold-defense.js";
import {
	migrateSpoilageToQuarters,
	registerSpoilageItemHooks,
	cleanupOrphanCohorts,
} from "./stronghold-spoilage.js";

const MODULE_ID = "fbl-stronghold-engine";
console.log(`${MODULE_ID} | module file loaded`);

Hooks.once("init", () => {
	console.log(`${MODULE_ID} | init hook running`);
	game.settings.register(MODULE_ID, "showWidget", {
		name: "FBLSE.SETTINGS.SHOW_WIDGET",
		hint: "FBLSE.SETTINGS.SHOW_WIDGET_HINT",
		scope: "client",
		config: true,
		type: Boolean,
		default: true,
		onChange: (value) => {
			if (value) mountCalendarWidget();
			else unmountCalendarWidget();
		},
	});

	game.settings.register(MODULE_ID, "yearOffset", {
		name: "FBLSE.SETTINGS.YEAR_OFFSET",
		hint: "FBLSE.SETTINGS.YEAR_OFFSET_HINT",
		scope: "world",
		config: true,
		type: Number,
		default: 1165,
		onChange: () => {
			if (CalendarWidget._instance?.rendered) CalendarWidget._instance.render(false);
		},
	});

	game.settings.register(MODULE_ID, "darkLevel", {
		name: "FBLSE.SETTINGS.DARK_LEVEL",
		hint: "FBLSE.SETTINGS.DARK_LEVEL_HINT",
		scope: "world",
		config: true,
		type: Number,
		range: { min: 0, max: 1, step: 0.05 },
		default: 0.8,
	});

	game.settings.register(MODULE_ID, "twilightLevel", {
		name: "FBLSE.SETTINGS.TWILIGHT_LEVEL",
		hint: "FBLSE.SETTINGS.TWILIGHT_LEVEL_HINT",
		scope: "world",
		config: true,
		type: Number,
		range: { min: 0, max: 1, step: 0.05 },
		default: 0.5,
	});

	game.settings.register(MODULE_ID, "festivalNotifications", {
		name: "FBLSE.SETTINGS.FESTIVAL_NOTIFICATIONS",
		hint: "FBLSE.SETTINGS.FESTIVAL_NOTIFICATIONS_HINT",
		scope: "world",
		config: true,
		type: Boolean,
		default: true,
	});

	game.settings.register(MODULE_ID, "productionChat", {
		name: "FBLSE.SETTINGS.PRODUCTION_CHAT",
		hint: "FBLSE.SETTINGS.PRODUCTION_CHAT_HINT",
		scope: "world",
		config: true,
		type: String,
		choices: {
			off: "FBLSE.SETTINGS.PRODUCTION_CHAT_OFF",
			quarter: "FBLSE.SETTINGS.PRODUCTION_CHAT_QUARTER",
			daily: "FBLSE.SETTINGS.PRODUCTION_CHAT_DAILY",
			weekly: "FBLSE.SETTINGS.PRODUCTION_CHAT_WEEKLY",
		},
		default: "quarter",
	});

	game.settings.register(MODULE_ID, "salaryPaidChat", {
		name: "FBLSE.SETTINGS.SALARY_PAID_CHAT",
		hint: "FBLSE.SETTINGS.SALARY_PAID_CHAT_HINT",
		scope: "world",
		config: true,
		type: Boolean,
		default: true,
	});

	game.settings.register(MODULE_ID, "strongholdEventReminder", {
		name: "FBLSE.SETTINGS.STRONGHOLD_EVENT_REMINDER",
		hint: "FBLSE.SETTINGS.STRONGHOLD_EVENT_REMINDER_HINT",
		scope: "world",
		config: true,
		type: Boolean,
		default: true,
	});

	game.settings.register(MODULE_ID, "strongholdEventReminderDays", {
		name: "FBLSE.SETTINGS.STRONGHOLD_EVENT_REMINDER_DAYS",
		hint: "FBLSE.SETTINGS.STRONGHOLD_EVENT_REMINDER_DAYS_HINT",
		scope: "world",
		config: true,
		type: Number,
		range: { min: 1, max: 60, step: 1 },
		default: 7,
	});

	game.settings.register(MODULE_ID, "mineCollapseReminderDays", {
		name: "FBLSE.SETTINGS.MINE_COLLAPSE_REMINDER_DAYS",
		hint: "FBLSE.SETTINGS.MINE_COLLAPSE_REMINDER_DAYS_HINT",
		scope: "world",
		config: true,
		type: Number,
		range: { min: 1, max: 60, step: 1 },
		default: 7,
	});

	game.settings.register(MODULE_ID, "hunterAttackReminderDays", {
		name: "FBLSE.SETTINGS.HUNTER_ATTACK_REMINDER_DAYS",
		hint: "FBLSE.SETTINGS.HUNTER_ATTACK_REMINDER_DAYS_HINT",
		scope: "world",
		config: true,
		type: Number,
		range: { min: 1, max: 60, step: 1 },
		default: 7,
	});

	game.settings.register(MODULE_ID, "autoDefenseRating", {
		name: "FBLSE.SETTINGS.AUTO_DEFENSE_RATING",
		hint: "FBLSE.SETTINGS.AUTO_DEFENSE_RATING_HINT",
		scope: "world",
		config: true,
		type: Boolean,
		default: true,
		onChange: (v) => { if (v) backfillDefenseRating(); },
	});

	game.settings.register(MODULE_ID, "spoilageEnabled", {
		name: "FBLSE.SETTINGS.SPOILAGE_ENABLED",
		hint: "FBLSE.SETTINGS.SPOILAGE_ENABLED_HINT",
		scope: "world",
		config: true,
		type: Boolean,
		default: true,
	});

	game.settings.register(MODULE_ID, "spoilageWarning", {
		name: "FBLSE.SETTINGS.SPOILAGE_WARNING",
		hint: "FBLSE.SETTINGS.SPOILAGE_WARNING_HINT",
		scope: "world",
		config: true,
		type: Boolean,
		default: true,
	});

	game.settings.register(MODULE_ID, "spoilageWarningLeadDays", {
		name: "FBLSE.SETTINGS.SPOILAGE_WARNING_LEAD_DAYS",
		hint: "FBLSE.SETTINGS.SPOILAGE_WARNING_LEAD_DAYS_HINT",
		scope: "world",
		config: true,
		type: Number,
		range: { min: 1, max: 5, step: 1 },
		default: 1,
	});

	// Internal: dedup-state for last festival notification fired (key string).
	game.settings.register(MODULE_ID, "lastFestivalNotificationDay", {
		scope: "world",
		config: false,
		type: String,
		default: "",
	});
});

Hooks.once("ready", () => {
	console.log(`${MODULE_ID} | ready hook running`);
	if (!game.fbl) game.fbl = {};
	if (!game.fbl.calendar) game.fbl.calendar = {};
	game.fbl.calendar.mount = mountCalendarWidget;
	game.fbl.calendar.unmount = unmountCalendarWidget;
	game.fbl.calendar.app = CalendarWidget;
	game.fbl.calendar.fireBanner = debugFireBanner;

	registerSceneLightingHooks();
	registerWidgetHooks();
	registerFestivalBannerSocket();
	registerBuildingPresetHook();
	registerStrongholdSheetHook();
	registerSalaryFooterHook();
	registerHirelingSheetHook();
	registerDefenseHooks();
	registerReputationHintHook();
	backfillDefenseRating();
	migrateLegacyRecipes();
	migrateSpoilageToQuarters();
	registerSpoilageItemHooks();
	cleanupOrphanCohorts();

	// Check festival notifications + tick stronghold recipes on every quarter change.
	Hooks.on("updateWorldTime", () => {
		checkFestivalNotifications();
		tickAllStrongholds();
	});

	if (game.settings.get(MODULE_ID, "showWidget")) {
		mountCalendarWidget();
	}
});
