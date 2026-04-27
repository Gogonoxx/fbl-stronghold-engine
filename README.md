# Forbidden Lands — Stronghold Engine

A complete stronghold-automation module for the [Forbidden Lands](https://freeleaguepublishing.com/games/forbidden-lands/) Foundry VTT system.

It runs the calendar, the day/night lighting, building production, livestock,
hireling salaries, food spoilage, defense rating, and the various weekly and
yearly reminders the rulebook asks the GM to track. The goal is that you never
again forget to pay your bakers, that your grain ages on the shelf, that
calves are born on Awakening Day, and that someone reminds you to roll on the
Events at the Stronghold table on Saturday evening.

The module is designed as a native extension of the Forbidden Lands system
— it reuses the system's CSS variables, fonts, item types and dialog styles,
so it shouldn't look or feel like an alien layer pasted on top.

## Requirements

- **Foundry VTT** v13 (verified on v13.x)
- **System:** `forbidden-lands` ≥ 13.0.0
- **Module:** `fbl-core-game` ≥ 7.0.0 (for the bundled item templates and
  the *Events at the Stronghold* roll table)

## Installation

In Foundry: **Add-on Modules → Install Module → Manifest URL**

```
https://github.com/Gogonoxx/fbl-stronghold-engine/releases/latest/download/module.json
```

## Features

### Calendar widget

A small parchment-styled widget pinned above the player list (similar to
SmallTime). It shows:

- Year (with configurable year offset, default `1165` — current Forbidden
  Lands canon year)
- Phase of the year (Winterwane, Springrise, etc.) and the season
- Day of the phase
- The four Quarter Days (Morning / Day / Evening / Night) as clickable cells

The GM can advance or rewind one Quarter Day or one full Day at a time, jump
to any date via the **Set Date** dialog, or click directly on a Quarter cell
to snap to it. World-time changes propagate to all the other features below.

The full Forbidden Lands calendar is built in: 8 phases (46+45+46+46+46+45+45+46
= 365 days) with 8 festivals, each falling on the last day of its phase
(Awakening Day, Springturn, Lushday, Midsummer, Harvest Day, Fallturn,
Rotday, Midwinter).

### Festival banners

10 days, 3 days, and on the day of each festival the players see a fading
banner across the top of the canvas, so the table is reminded that something
is coming up. Toggle with the **Festival notifications** setting.

### Season-aware scene lighting

Each scene has a **Auto Lighting (FBL Calendar)** checkbox. When enabled,
the scene's darkness level updates automatically as the calendar advances:

- Light Quarter Day → fully lit
- Dark Night → configurable `darkLevel` (default 0.8)
- Dark Morning or Evening (winter mornings, autumn evenings) → configurable
  `twilightLevel` (default 0.5)

The Light & Darkness table from PHB p.147 is built in.

### Building production

Drag a building item from the Forbidden Lands core compendium onto a
stronghold actor and you get a built-in toggle in the building tab. When
the toggle is on, the building runs its book recipe automatically:

| Building       | Per Quarter Day                                     |
| -------------- | --------------------------------------------------- |
| Bakery         | up to 12 Flour → 12 Bread                           |
| Forge          | up to 12 Iron Ore → 12 Iron                         |
| Mill           | up to 12 Grain → 12 Flour                           |
| Inn            | up to 12 Meat *or* Vegetables → 12 Field Ration     |
| Tailor Shop    | up to 12 Wool → 12 Cloth                            |
| Tannery        | up to 12 Pelt → 12 Leather                          |
| Quarry         | up to 24 Stone (no input)                           |
| Mine           | up to 24 Iron Ore (no input, weekly collapse check) |

For each building you can set a per-Quarter target lower than the maximum
(e.g. only produce 6 Bread per Quarter even if you have 12 Flour). When you
own multiple copies of the same building (system `quantity` field), the cap
scales linearly.

When you toggle a building on without the matching hireling (or the matching
talent on a PC), a small toast warns you — production is allowed regardless,
the toast is just a reminder.

### Year-event buildings

- **Field** — at every Harvest Day (last day of Summerwane), every active
  Field on the stronghold yields 300 Grain × number. No per-Quarter
  production, just one big payout in autumn. Idempotent per year.

### Weekly-harvest buildings

- **Garden** — every 28 Quarters since the toggle was activated, you get
  10 units of Vegetables *or* Herbs (per book), but only when the current
  season is Spring or Summer. The output is splittable: two number inputs
  in the row, with auto-balance, let the player decide e.g. `7 V / 3 H`.
  Multiple gardens (Number > 1) share a single split with the cap scaling
  linearly (Number = 2 → 20 total).

### Livestock buildings

**Pasture, Sheepfold, Pigsty** track their animals as gear-tab items
(`Cow`, `Sheep`, `Pig`). The building row displays a live `head / capacity`
counter and a slaughter button that opens a parchment-styled dialog —
"slaughter how many?" — and converts that many animals into Meat per the
book (8 / 5 / 6 per head respectively).

- **Pasture** — daily milk: one Field Ration per Cow, every Morning. A
  Bull checkbox in the row enables yearly calving: at every Awakening Day
  Morning the herd grows by 1d6.
- **Sheepfold** — yearly lambing (1d6 lambs at Awakening Day) plus a
  per-animal **Shear** action. Shearing produces 2 Wool per sheep, but each
  sheared animal then needs roughly six months to regrow its wool before it
  can be sheared again. Newborn or freshly bought sheep enter the available
  pool. The cooldown system uses cohorts internally and reconciles with the
  live herd count whenever you open the dialog, so births / slaughter /
  manual edits all propagate.
- **Pigsty** — yearly farrowing (1d36 piglets at Awakening Day).

Births are intentionally **not** capped at building capacity. If you roll
17 piglets in a 12-pig pen the herd really has 17 animals — the row shows
`17 / 12` with the live count in red so you see the over-capacity at a
glance, and the cap is applied to production / further births. The
players decide whether to slaughter down, build more pens, or live with
overflow.

All birth events from a single festival day are aggregated into one chat
card per stronghold ("4 calves were born", "17 piglets were born", etc.)
so Awakening Day doesn't flood your chat with one card per pen.

### Wilderness hirelings

**Hunter** and **Lumberjack** don't need a building — they get a
**Deploy** toggle directly in the hireling tab. Deployed hirelings produce
their resources every Quarter Day (1 Meat + 1 Pelt per Hunter, 2 Wood per
Lumberjack). Hunters get a configurable weekly reminder card that prompts
you to roll a Base Die for each hunter — on a skull they're attacked,
on a second skull they die. The actual roll is left to the GM.

### Hireling salaries (full payment loop)

Daily, at every Morning Quarter, the engine sums every hireling's salary
(parsed from the free-text `salary` field — `"6 copper"`, `"1 silver"`,
etc.), multiplied by their `quantity`, and spends that amount from the
stronghold's coin items.

- **Currency** is verified from PHB p.38: 10 Copper = 1 Silver, 10 Silver = 1 Gold.
- **Auto-conversion**: if there's not enough Copper but you have Silver, one
  Silver Coin is broken into 10 Copper Coin (creating the item from the
  compendium template if you don't have a Copper Coin item yet). Same with
  Gold → Silver.
- **Non-payment**: if even the auto-conversion doesn't cover the bill, the
  hireling is flagged unpaid and a styled chat card with the full PHB p.162
  D6 non-payment table is posted (the GM rolls and resolves at the table).
  After 7 days of continued non-payment a re-roll card is posted (PHB p.163).
- A **Daily Total** footer at the bottom of the hireling tab shows what
  today's payroll will cost.

### Overtime ("Work Hours" rule, PHB p.163)

Each hireling row has an **Overtime** toggle. By default a hireling works
two Quarter Days; with Overtime they work three (Morning + Day + Evening),
and their daily salary is doubled.

When a hireling with Overtime is paired with a matching building (one Baker
hireling unit per Bakery copy), the building also runs in the Evening for
that pairing. The pairing is `min(overtime hireling units, building copies)`
— so if you have one Baker on Overtime and two Bakeries, only one Bakery
gets the bonus Evening run; the second Bakery stops at the end of Day.

### Food spoilage

Quarter-granular cohort tracking on perishable items, verified against
PHB pp.192-194:

- 1-day shelf life: Meat, Vegetables, Fish
- 1-week: Bread, Pelt, Herbs, Field Ration
- 1-month: Wool, Grain, Flour
- Imperishable: ores, metals, leather, cloth, etc.

A **Root Cellar** in the stronghold multiplies the shelf life by 10 for
Grain, Flour, Meat, Vegetables and Field Ration (per book).

Each batch of an item enters the stronghold as a cohort with a creation
quarter; spoilage is computed cohort-by-cohort and the cohorts FIFO when
items are consumed (so the oldest Bread spoils first). Live hooks on
`createItem` / `updateItem` / `deleteItem` keep the cohort lists in sync
with manual edits in the gear tab.

A configurable **Spoilage Warning** posts a chat card before items spoil,
with a configurable lead time (1-5 days, default 1). Warnings only fire
for items with at least one week of shelf life — daily-fresh items like
fish would just spam.

### Auto-managed Defense Rating (PHB p.177)

The stronghold's `Defense Rating` field is recomputed automatically when
relevant items change. The book gives:

- Every 10 Guards (round up): +1, max +5
- Ramparts: +2
- Portcullis: +1
- Guard Tower: +1
- Moat: +1

A one-shot backfill runs at every world load so existing strongholds get
their rating set immediately. Toggle off in settings if you'd rather
manage it manually.

### Reputation Bonus footer

A small read-only footer below the building list sums the +1 Reputation
bonuses each Reputation-granting building contributes (Dovecote, Dungeon,
Forge, Gallows, Inn, Library, Marketplace, Mine, Moat, Ramparts,
Scriptorium, Shrine — verified from PHB pp.166-174). The footer hovers
the list of contributing buildings as a tooltip.

The actual Reputation lives on each PC's character sheet — this footer
is a reminder so you remember to credit the players when a function is
completed. We deliberately do not modify any actor data.

### Production digest modes

The setting **Production chat messages** controls how often production
output is summarised in chat:

- **Off** — never
- **Each Quarter Day** — one card per productive Quarter (default)
- **Daily digest** — one card per real day, bundling all 2-3 productive
  Quarters
- **Weekly digest** — one card per week (28 Quarters)

Daily and Weekly use a fixed-period flush: the digest fires after 4 (or 28)
real Quarters since its anchor, regardless of how many of those Quarters
were productive. Empty windows don't post a card.

### Stronghold events reminder

The PHB asks the GM to roll on the **Events at the Stronghold** table
(GMG p.12) approximately once per week. The module posts a styled reminder
card on a configurable interval (1-60 days, default 7). The card contains
a clickable Roll Table link that opens the official table from the
fbl-core-game compendium — one click and the roll is done.

The Mine collapse check and Hunter wild-beast attack reminders use the
same configurable-days pattern.

### Calendar set-date safety

Jumps of more than 4 days via the Set-Date dialog (or any scripted
`game.time.advance` of >16 Quarter Days) trigger a confirmation dialog
in the Forbidden Lands parchment style:

- **Simulate everything** — every Quarter is replayed (production,
  salaries, spoilage, births, reminders). Can produce a lot of chat cards.
- **Skip silently** — the clock jumps, but no production runs and no
  cards post. Strongholds are re-anchored to the new time.
- **Cancel jump** — rolls the time back.

Default action is *Skip silently*, which is the safe choice 99% of the
time. Smaller jumps run through the catch-up loop without prompting.

### Set-date dialog

Click the phase or year text on the calendar widget to open a parchment
dialog with year / phase / day / quarter selectors. Useful for reset to
campaign start or jumping ahead between sessions.

## Settings

| Setting                                      | Default | Range  |
| -------------------------------------------- | ------- | ------ |
| Show calendar widget                         | on      | -      |
| Starting year                                | 1165    | -      |
| Night darkness level                         | 0.8     | 0–1    |
| Twilight darkness level                      | 0.5     | 0–1    |
| Festival notifications                       | on      | -      |
| Production chat messages                     | quarter | -      |
| Salary chat messages (paid)                  | on      | -      |
| Spoilage automation                          | on      | -      |
| Spoilage warnings                            | on      | -      |
| Spoilage warning lead time (days)            | 1       | 1–5    |
| Auto-manage Defense Rating                   | on      | -      |
| Stronghold event reminder                    | on      | -      |
| Stronghold event reminder interval (days)    | 7       | 1–60   |
| Mine collapse check interval (days)          | 7       | 1–60   |
| Hunter wild-beast attack interval (days)     | 7       | 1–60   |

Unpaid-hireling alerts are always shown regardless of any setting, since
they require GM attention.

## What this module does *not* do

To set expectations:

- **Battle Resolution** (PHB pp.176-177): the Defense Rating vs Attack
  Rating combat for sieges is not implemented. Defense Rating is computed
  for use, but the actual battle resolution is a manual GM activity.
- **Stronghold Flaws** (PHB p.161): no auto-rolled flaws on creation.
- **Crafting roll / construction time tracking** (PHB p.158): the Master
  Builder rules and per-function build times are not tracked. Drag a
  building onto the sheet whenever you decide it's built.
- **PC reputation auto-credit**: Reputation is summed for the GM as a
  reminder, but never written to player actors.
- **Travel / hex crawl / journey rolls**: out of scope. Combine with
  another travel module.

## Credits

- The Forbidden Lands roleplaying game is © Free League Publishing.
- Built on top of the `forbidden-lands` system by Eclexia & contributors.
- Roll Table reference: *Events at the Stronghold* lives in the
  `fbl-core-game` Adventure compendium.

## License

MIT — see [LICENSE](LICENSE).
