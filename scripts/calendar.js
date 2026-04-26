/**
 * Forbidden Lands Calendar core logic.
 *
 * Verified from GM Guide p.36 (calendar wheel) and Players Handbook p.144 + p.147
 * (Quarter Days + Light & Darkness table).
 *
 * Year structure:
 *   - 365 days, 8 phases, 8 festivals
 *   - Each phase ends on a festival day (festival is the 45th or 46th day of its phase)
 *   - 4 seasons cover 2 phases each
 *
 * Time backend: game.time.worldTime (seconds since world epoch).
 * One Quarter Day = 6 hours = 21600 seconds.
 * One day = 4 Quarter Days = 86400 seconds.
 */

export const QUARTER_DAY_SECONDS = 6 * 60 * 60; // 21600
export const DAY_SECONDS = 4 * QUARTER_DAY_SECONDS; // 86400

/**
 * Quarter Days (Players Handbook p.144), in order. Index 0..3.
 */
export const QUARTERS = ["morning", "day", "evening", "night"];

/**
 * Phases of the year, in chronological order. Each entry:
 *   - key: machine-friendly slug
 *   - label: i18n key
 *   - days: total length including the festival day at the end
 *   - festival: machine-friendly festival slug (= the last day of this phase)
 *   - festivalLabel: i18n key
 *   - season: "winter" | "spring" | "summer" | "fall"
 *
 * House-canon distribution (user-confirmed 2026-04-25):
 *   46+45+46+46+46+45+45+46 = 365.
 */
export const PHASES = [
	{ key: "winterwane", label: "FBLSE.PHASE.WINTERWANE", days: 46, festival: "awakeningday", festivalLabel: "FBLSE.FESTIVAL.AWAKENINGDAY", season: "winter" },
	{ key: "springrise", label: "FBLSE.PHASE.SPRINGRISE", days: 45, festival: "springturn",  festivalLabel: "FBLSE.FESTIVAL.SPRINGTURN",  season: "spring" },
	{ key: "springwane", label: "FBLSE.PHASE.SPRINGWANE", days: 46, festival: "lushday",     festivalLabel: "FBLSE.FESTIVAL.LUSHDAY",     season: "spring" },
	{ key: "summerrise", label: "FBLSE.PHASE.SUMMERRISE", days: 46, festival: "midsummer",   festivalLabel: "FBLSE.FESTIVAL.MIDSUMMER",   season: "summer" },
	{ key: "summerwane", label: "FBLSE.PHASE.SUMMERWANE", days: 46, festival: "harvestday",  festivalLabel: "FBLSE.FESTIVAL.HARVESTDAY",  season: "summer" },
	{ key: "fallrise",   label: "FBLSE.PHASE.FALLRISE",   days: 45, festival: "fallturn",    festivalLabel: "FBLSE.FESTIVAL.FALLTURN",    season: "fall"   },
	{ key: "fallwane",   label: "FBLSE.PHASE.FALLWANE",   days: 45, festival: "rotday",      festivalLabel: "FBLSE.FESTIVAL.ROTDAY",      season: "fall"   },
	{ key: "winterrise", label: "FBLSE.PHASE.WINTERRISE", days: 46, festival: "midwinter",   festivalLabel: "FBLSE.FESTIVAL.MIDWINTER",   season: "winter" },
];

export const DAYS_IN_YEAR = PHASES.reduce((sum, p) => sum + p.days, 0); // 365

/**
 * Light & Darkness table (Players Handbook p.147).
 * true = Light, false = Dark.
 *
 *           Spring  Summer  Autumn  Winter
 * Morning   Light   Light   Light   Dark
 * Daytime   Light   Light   Light   Light
 * Evening   Dark    Light   Dark    Dark
 * Nighttime Dark    Dark    Dark    Dark
 */
export const LIGHT_TABLE = {
	spring: { morning: true,  day: true, evening: false, night: false },
	summer: { morning: true,  day: true, evening: true,  night: false },
	fall:   { morning: true,  day: true, evening: false, night: false },
	winter: { morning: false, day: true, evening: false, night: false },
};

/**
 * Convert a worldTime (in seconds) to a structured calendar position.
 * Year 0 starts at worldTime 0.
 *
 * @param {number} worldTime - seconds since world epoch
 * @returns {{
 *   year: number,
 *   dayOfYear: number,        // 1..365
 *   phase: typeof PHASES[number],
 *   phaseIndex: number,       // 0..7
 *   dayOfPhase: number,       // 1..days (last day = festival)
 *   isFestival: boolean,
 *   festival: string|null,
 *   season: "winter"|"spring"|"summer"|"fall",
 *   quarterIndex: number,     // 0..3
 *   quarter: "morning"|"day"|"evening"|"night",
 *   isLight: boolean,
 *   secondsIntoQuarter: number
 * }}
 */
export function decode(worldTime) {
	const t = Math.floor(worldTime);
	const totalDays = Math.floor(t / DAY_SECONDS);
	const secondsToday = ((t % DAY_SECONDS) + DAY_SECONDS) % DAY_SECONDS;

	const year = Math.floor(totalDays / DAYS_IN_YEAR);
	const dayOfYearZero = ((totalDays % DAYS_IN_YEAR) + DAYS_IN_YEAR) % DAYS_IN_YEAR; // 0..364

	let phaseIndex = 0;
	let cumulative = 0;
	for (let i = 0; i < PHASES.length; i++) {
		if (dayOfYearZero < cumulative + PHASES[i].days) {
			phaseIndex = i;
			break;
		}
		cumulative += PHASES[i].days;
	}
	const phase = PHASES[phaseIndex];
	const dayOfPhase = dayOfYearZero - cumulative + 1; // 1-based
	const isFestival = dayOfPhase === phase.days;

	const quarterIndex = Math.floor(secondsToday / QUARTER_DAY_SECONDS);
	const quarter = QUARTERS[quarterIndex];
	const isLight = LIGHT_TABLE[phase.season][quarter];
	const secondsIntoQuarter = secondsToday - quarterIndex * QUARTER_DAY_SECONDS;

	return {
		year,
		dayOfYear: dayOfYearZero + 1,
		phase,
		phaseIndex,
		dayOfPhase,
		isFestival,
		festival: isFestival ? phase.festival : null,
		season: phase.season,
		quarterIndex,
		quarter,
		isLight,
		secondsIntoQuarter,
	};
}

/**
 * Compute the worldTime delta needed to advance to the start of the *next* Quarter Day.
 * If you're already at exactly the start of one, advancing is one full Quarter (21600s).
 */
export function secondsToNextQuarter(worldTime) {
	const into = (Math.floor(worldTime) % QUARTER_DAY_SECONDS + QUARTER_DAY_SECONDS) % QUARTER_DAY_SECONDS;
	return into === 0 ? QUARTER_DAY_SECONDS : QUARTER_DAY_SECONDS - into;
}

/**
 * Convert a desired calendar position back to a worldTime in seconds.
 *
 * @param {object} pos
 * @param {number} pos.year - 0-based world year (NOT yearOffset-adjusted)
 * @param {number} pos.phaseIndex - 0..7
 * @param {number} pos.dayOfPhase - 1..phase.days
 * @param {number} [pos.quarterIndex=0] - 0..3
 * @returns {number} worldTime in seconds
 */
export function encode({ year = 0, phaseIndex = 0, dayOfPhase = 1, quarterIndex = 0 } = {}) {
	let cumulativeDaysBeforePhase = 0;
	for (let i = 0; i < phaseIndex; i++) cumulativeDaysBeforePhase += PHASES[i].days;
	const totalDays = year * DAYS_IN_YEAR + cumulativeDaysBeforePhase + (dayOfPhase - 1);
	return totalDays * DAY_SECONDS + quarterIndex * QUARTER_DAY_SECONDS;
}

/**
 * Compute the upcoming festival and how many days are left until it.
 * If today IS a festival, returns 0 with that festival.
 *
 * Each phase ends ON its festival day, so daysAway = phase.days - dayOfPhase.
 *
 * @param {ReturnType<typeof decode>} calendarPos
 * @returns {{ festival: string, festivalLabel: string, daysAway: number }}
 */
export function nextFestival(calendarPos) {
	const phase = calendarPos.phase;
	const daysAway = phase.days - calendarPos.dayOfPhase;
	return {
		festival: phase.festival,
		festivalLabel: phase.festivalLabel,
		daysAway,
	};
}

/**
 * Total absolute day index (year * 365 + dayOfYear-1). Used as a key for
 * deduplicating "fired today" notifications.
 */
export function absoluteDayIndex(calendarPos) {
	return calendarPos.year * DAYS_IN_YEAR + (calendarPos.dayOfYear - 1);
}

/**
 * Compute target darkness level (0 = full light, 1 = full dark) for a calendar
 * position. Three-tier model:
 *   - Day or Light Quarter Day  → 0 (full daylight)
 *   - Dark Morning or Dark Evening → twilightLevel (default 0.6, dim but readable)
 *   - Dark Night                → darkLevel (default 0.8, deep darkness)
 *
 * The rulebook treats Light/Dark as binary, but visually a dark Winter morning
 * feels different from full midnight — so we split twilight Quarters from Night.
 */
export function darknessFor(calendarPos, { darkLevel = 0.8, twilightLevel = 0.5 } = {}) {
	if (calendarPos.isLight) return 0;
	if (calendarPos.quarter === "night") return darkLevel;
	// morning or evening that the rulebook marks as dark = twilight
	return twilightLevel;
}
