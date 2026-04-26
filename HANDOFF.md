# FBL Stronghold Engine — Übergabe / Handoff

> **Wichtig zu wissen:** Dieses Modul ist eine Erweiterung des Forbidden-Lands-Foundry-Systems (`forbidden-lands` v13). Hartes Design-Prinzip: **Nichts neu erfinden — alles aus dem System wiederverwenden** (CSS-Variablen, Klassen, Custom-Fonts, Item-Templates). Das Modul soll sich anfühlen wie native System-Erweiterung.
>
> Dependencies in module.json: System `forbidden-lands` ≥ 13.0.0, Modul `fbl-core-game` ≥ 7.0.0.

## Status

✅ **Fertig & getestet:**
- Phase 1: Calendar Widget (oben rechts gepinnt, Quarter-Day-Buttons, Forward/Backward, Set-Date-Dialog, Festival-Banner, Year-Offset 1165)
- Phase 2: Scene-Lighting Automation (per-Scene Toggle, darkLevel/twilightLevel Settings)
- Phase 3a: Production Engine — 7 Buildings (Bakery, Forge, Mill, Inn, Tailor Shop, Tannery, Quarry, Mine)
- Phase 3b: Salary Engine (täglich Morning, Currency-Hierarchy mit Auto-Wechsel, Non-Payment-Tabelle bei Geld-leer mit 7-Tage Re-Roll)
- Phase 4: Spoilage Engine (Quarter-Granular, Cohort-Tracking, Root Cellar 10× Multiplier)

🔄 **Als nächstes:**
- Field (saisonale Herbst-Ernte 300 Grain, eine Woche Arbeit)
- Garden (Spring + Summer 10 Vegetables/Woche)
- Pasture / Pigsty / Sheepfold (Tier-basiert mit Year-Tick für Geburten + manueller Slaughter)
- Hunter / Lumberjack (Hireling-in-Wildnis, ohne Building)

## Datei-Layout

```
modules/fbl-stronghold-engine/
├── module.json
├── HANDOFF.md          ← du bist hier
├── lang/en.json
├── styles/fbl-stronghold-engine.css
├── templates/calendar-widget.hbs
├── reference/calendar.md   ← House-Canon Phasen + Festivals
└── scripts/
    ├── init.js                  ← Settings, Hooks-Registry, Lifecycle
    ├── calendar.js              ← Pure Logik (PHASES, decode, encode)
    ├── calendar-widget.js       ← Sidebar-pinned Widget (DOM-injected)
    ├── scene-lighting.js        ← updateWorldTime → scene.darknessLevel
    ├── festival-banner.js       ← 15s-Banner bei 10/3/0 Tage vor Festival
    ├── stronghold-recipes.js    ← Production-Engine (Tick, Buildings, Sheet-UI)
    ├── stronghold-salaries.js   ← Salary-Engine (Coin-Spend, Non-Payment-Tabelle)
    └── stronghold-spoilage.js   ← Cohort-Tracking, Reconciliation, Spoilage-Cards
```

**Installation:** Source liegt im Repo unter `modules/fbl-stronghold-engine/`. Wird per Bash-Copy in `C:\Users\joshu\AppData\Local\FoundryVTT\Data\modules\fbl-stronghold-engine\` gespiegelt:

```bash
SOURCE='c:\Users\joshu\OneDrive\Dokumente\Cursor\Foundry ModWiz\modules\fbl-stronghold-engine' && \
TARGET='C:\Users\joshu\AppData\Local\FoundryVTT\Data\modules\fbl-stronghold-engine' && \
rm -rf "$TARGET" && cp -r "$SOURCE" "$TARGET"
```

Nach jedem Reinstall **F5 in Foundry**.

## Architektur-Kernkonzepte

### Master-Tick (`stronghold-recipes.js → tickAllStrongholds`)

Hängt an `Hooks.on("updateWorldTime", ...)`. Bei jedem WorldTime-Update läuft Catch-Up-Loop pro Stronghold. Pro Quarter zwischen `lastTickedQuarterT + 1` und `nowT`:

1. **Morning only:** Salary tick (`paySalariesForStronghold`)
2. **Every quarter:** Spoilage tick (`tickSpoilageForStronghold`)
3. **Every quarter:** Production — alle aktiven Buildings → `runRecipeOnce`
4. **Every quarter:** Weekly Reminders (Mine-Collapse-Check)
5. **End of quarter:** Production Chat Card (sofort/daily-buffer/weekly-buffer je Setting)

Catch-Up cap: `MAX_CATCHUP = 16` Quarters (4 Tage). Bei größerem Sprung wird's nur einmal getickt um Spam zu vermeiden.

### Hybrid Recipe-Architektur (Phase 3a)

**Preset im Code, User-State am Item.** Buildings (Bakery, Forge etc.) sind kanonische Items aus dem fbl-core-game Compendium — Spieler ziehen sie ins Sheet, Namen sind nie user-erfunden. Daher:

- `PRESET_RECIPES["bakery"]` enthält statische Buchregeln (max, inputs, outputs, expectedStaff, workingQuarters, weeklyReminder)
- `flags.fbl-stronghold-engine.state` am Building speichert **nur** User-State `{active, target}`
- `getEffectiveRecipe(item)` merged beide live

**Vorteil:** Updates am Recipe gehen automatisch live für alle Strongholds, keine Migration. Number-Scaling: `state.target` und `preset.max` werden mit `system.quantity` multipliziert (3 Bakeries × 12 Bread = 36/Quarter).

### Sheet-Inline-UI

`renderActorSheet` + `renderForbiddenLandsStrongholdSheet` Hooks injecten in der Building-Row vor `.quantity` einen `.fbl-recipe-controls` div mit:
- iOS-Style Active-Toggle (CSS-only via `:has(input:checked)`)
- Number-Input mit `target / max` Format

ApplicationV1 vs V2: System nutzt V1, also `html` ist jQuery → handle beide Formen mit:
```js
const root = html instanceof HTMLElement ? html : (html?.[0] ?? html?.element ?? null);
```

### Recipe-Schema (Phase 3a)

```js
PRESET_RECIPES = {
  "building name": {
    max: 12,                          // base cap per quarter
    inputs: { "Item Name": 1 },       // OR
    inputsAny: [{ Meat: 1 }, { Vegetables: 1 }],   // alternatives (Inn)
    outputs: { "Item Name": 1 },
    workingQuarters: ["morning", "day"],
    expectedStaff: ["smith"],         // hireling name partial (case-insensitive)
    staffTalentHint: "Smith",         // optional, only if book mentions a talent
    weeklyReminder: "collapseCheck",  // optional, key into WEEKLY_REMINDERS
    referenceUuid: "Item.xxx",        // optional, @UUID link in chat cards
  }
}
```

Aktuell drin:
- `bakery`: Flour → Bread, max 12, Baker, Chef talent
- `forge`: Iron Ore → Iron, max 12, Smith, Smith talent
- `mill`: Grain → Flour, max 12, Miller, no talent
- `inn`: (Meat OR Vegetables) → Field Ration, max 12, Innkeeper, no talent
- `tailor shop`: Wool → Cloth, max 12, Tailor, Tailor talent
- `tannery`: Pelts → Leather, max 12, Tanner, Tanner talent
- `quarry`: → Stone, max 24, no staff requirement
- `mine`: → Iron Ore, max 24, Miner, weeklyReminder collapseCheck, UUID Item.EhcqfI6CS3CXMZzt

### Salary-Engine (Phase 3b)

**Currency-System (PHB S.38):** 1 Gold = 10 Silver = 100 Copper. Items im Compendium: `Copper Coin`, `Silver Coin`, `Gold Coin` (Folder "Valuables").

**Salary-Parser:** parsed `system.salary` String wie `"6 copper"` / `"1 silver"`. Per-event Salaries (`"1 silver per execution"`) ignoriert.

**Spend-Algorithmus:** erst Copper, dann Silver brechen (1 Silver → 10 Copper), dann Gold (1 Gold → 10 Silver → ...). Bei nicht-existenten Coin-Items werden via `findCoinTemplate` aus dem Compendium kreiert.

**Non-Payment (PHB S.162):** D6-Tabelle als Chat-Card. Erste Tag-Miss → Card. 6 Tage silent. Tag 7+ → Re-Roll-Card. Alles per `flags.unpaid` + `lastNonPayRollDay` am Hireling-Item gespeichert.

**Footer im Hireling-Tab:** "DAILY TOTAL: X copper" — Strich drüber, Number-skaliert.

### Spoilage-Engine (Phase 4) — Quarter-Granular

**Konstanten:** 1 Day = 4 Quarters, 1 Week = 28 Quarters, 1 Month = 180 Quarters (45 × 4).

**Shelf Life Tabelle** (PHB S.192-194):
- 1 Day: Meat, Vegetables, Fish
- 1 Week: Bread, Pelt, Pelts, Herbs, Field Ration
- 1 Month: Wool, Grain, Flour
- Imperishable (nicht in Tabelle): Iron Ore, Iron, Silver, Gold, Stone, Glass, Wood, Leather, Cloth (Wool/Silk), Tallow

**Root Cellar 10×** für: Grain, Flour, Meat, Vegetables, Field Ration. NICHT für: Bread, Pelt, Herbs, Wool, Fish.

**Cohort-Tracking** (`flags.fbl-stronghold-engine.cohorts`):
```js
{
  "Bread": [
    { qty: 24, createdQuarter: 612, warned: false }
  ]
}
```

**Live Item-Hooks (kritisch — siehe Lesson):**
- `createItem` → frische Cohort, alte Phantom-Liste überschreiben
- `updateItem` → Quantity-Diff syncen (FIFO bei runter, append fresh bei hoch)
- `deleteItem` → Cohort-Liste droppen
- Reconciliation am Tick als Backup
- `cleanupOrphanCohorts()` beim Ready: re-anchored alle inkonsistenten Cohort-Gruppen zu jetzt

**Warning-Logik:**
- Nur für Items mit effective Shelf Life ≥ 1 Week (Meat ohne Cellar → keine Warning, Meat mit Cellar → ja)
- Per-Cohort `warned` Flag verhindert Spam — feuert genau einmal beim Erreichen der Lead-Time
- Lead-Time konfigurierbar via Setting `spoilageWarningLeadDays` (1-5 days, default 1)
- Text dynamisch: `"will spoil in 1 day"` / `"will spoil in 3 days"`

## Settings (alle world-scope)

| Setting | Type | Default | Bedeutung |
|---------|------|---------|-----------|
| `showWidget` | Boolean (client) | true | Calendar-Widget pin |
| `yearOffset` | Number | 1165 | Display-Year offset |
| `darkLevel` | Number 0-1 | 0.8 | Scene darkness bei Night |
| `twilightLevel` | Number 0-1 | 0.5 | Bei dunklem Morning/Evening |
| `festivalNotifications` | Boolean | true | 10/3/0 Tage Festival-Banner |
| `productionChat` | String | "quarter" | off / quarter / daily / weekly |
| `salaryPaidChat` | Boolean | true | Erfolgs-Salary-Cards (Unpaid immer) |
| `spoilageEnabled` | Boolean | true | Spoilage-Engine an/aus |
| `spoilageWarning` | Boolean | true | Warning-Cards an/aus |
| `spoilageWarningLeadDays` | Number 1-5 | 1 | Tage vor Spoilage warnen |

## FBL System Internals — Cheat-Sheet

**System CSS-Variablen:** `var(--color-theme-accent)` (#a00404), `var(--color-theme-text)`, `var(--font-header-sc)` (IM Fell Pica SC), `var(--font-alternative)` (IM Fell Great Primer), `var(--font-primary)`, `var(--color-theme-alt-1000)` (#bcb192 Pergament — direkt nutzen, nicht `--color-theme-background` weil das im Light-Theme weiß ist).

**System CSS-Klassen:** `.border` (Pergament-Border), `.sheet-tabs` (dunkle Bar) + `.tab-item` Children, `.flex .row .column .gap`, `.item-list` mit `.header` + `.items`.

**Custom-Fonts (Glyphen):**
- Header-Größe: `<span class="fbl-skull">l</span>`, `<span class="fbl-swords">x</span>` — 1.75rem
- Inline (Chat-Body): `<span class="skullz">l</span>`, `<span class="sword">x</span>` — textgroß

**Würfel-Begriffe (PHB S.43):** Bane (Skull), Successes (gekreuzte Schwerter). Inline-Glyph immer rendern, nicht Wort.

**Pro Foundry-V13 + System:** System nutzt ApplicationV1 für Sheets! `renderActorSheet` Hook bekommt jQuery, V2 HTMLElement → beide handhaben.

**i18n mit Glyphen:** `format(string, { skull: '<span class="skullz">l</span>' })` plus `enrichHTML` für `@UUID` Links.

## Verifikations-Workflow für Buchregeln

**Hartes Prinzip:** keine Buchregel hardcoden ohne Verifikation aus dem PDF (nicht aus Text-Extraktion — die hat Tabellen kaputt).

```bash
# Page als PNG rendern, visuell anschauen
python -c "
import fitz
ph = fitz.open(r'C:\Users\joshu\OneDrive\Dokumente\Pathfinder 2E\Zusätzliche Lektüre\Forbidden Lands Players Handbook (Tomas Härenstam, Erik Granström etc.) (Z-Library).pdf')
ph.load_page(N).get_pixmap(dpi=200).save('out.png')
"
```

Dann das PNG mit Read-Tool anschauen. Erfundene Werte sind nicht akzeptabel.

## Item-Naming Conventions (verifiziert)

- Hirelings: `"Hireling - Baker"`, `"Hireling - Smith"` etc. (mit "Hireling - " Präfix)
- Coin-Items: `"Copper Coin"`, `"Silver Coin"`, `"Gold Coin"`
- Raw Materials: `"Flour"`, `"Bread"`, `"Iron Ore"`, `"Iron"`, `"Stone"`, `"Wood"`, `"Wool"`, `"Cloth"`, `"Pelt"` / `"Pelts"`, `"Leather"`, `"Meat"`, `"Vegetables"`, `"Fish"`, `"Herbs"`, `"Tallow"`, `"Grain"`, `"Glass"`, `"Tallow"`
- "FOOD" im Buch = `"Field Ration"` (Bread und Field Ration sind separate Items)

## Calendar (verifiziert PHB S.36, S.144, S.147)

- 365 Tage / 8 Phasen / 8 Festivals (letzter Tag jeder Phase)
- Phasen-Tagverteilung (User-Festlegung): 46+45+46+46+46+45+45+46
- Order: Winterwane → Awakening Day → Springrise → Springturn → Springwane → Lushday → Summerrise → Midsummer → Summerwane → Harvest Day → Fallrise → Fallturn → Fallwane → Rotday → Winterrise → Midwinter → (loop)
- Quarter Days: Morning, Day, Evening, Night (je 6 Stunden)
- Light-Tabelle (PHB S.147):
  - Morning: Light/Light/Light/**Dark** (Spring/Summer/Autumn/**Winter**)
  - Day: Light/Light/Light/Light
  - Evening: **Dark**/Light/**Dark**/**Dark**
  - Night: alle Dark

## Bekannte Edge-Cases

1. **Stronghold-Building "Quarry" / "Mine":** kein Input (`inputs: {}`) — `resolveInputs` returned `Infinity` als maxRuns → Cap nur durch `target` begrenzt
2. **Time-Reverse via Set-Date:** age wird negativ → kein Spoil (sicher)
3. **Mehrere Strongholds parallel:** unabhängige Flags pro Actor
4. **Phantom-Cohorts beim Welt-Reload:** `cleanupOrphanCohorts()` re-anchored alles zum aktuellen Quarter
5. **Catch-Up cap 16 Quarters:** schützt vor Massive-Skip-Spam beim ersten Modul-Install in Welt mit hohem worldTime

## Brain-Notes (immer aktuell zu halten)

- `Tools/foundry-fbl-system-internals.md` — System-CSS, Klassen, Glyphen, Currency, Shelf Life
- `Tools/foundry-sidebar-widget-pattern.md` — DOM-Mounting Pattern für Widgets
- `Tools/fbl-stronghold-engine-project.md` — dieser Projekt-Status
- `feedback_pdf-verification.md` — IMMER Page-Images, nie Text-Extraktion
- `feedback_module-extension-style.md` — System-Reuse über alles

## Workflow für nächstes Building

1. Buchseite mit Buchstaben-Beschreibung als PNG rendern → mit User verifizieren
2. Falls reine Quarter-Produktion (Pattern wie Bakery): `PRESET_RECIPES` Eintrag — fertig
3. Falls saisonal/jährlich: neue Mechanik notwendig, Plan mit User abstimmen
4. Test mit:
   - Toggle aktivieren ohne Hireling → Toast Warning
   - Mit Hireling → Production läuft
   - Number erhöhen → Output skaliert
   - Catch-up Day → mehrere Reports im Buffer

## Letzte Test-Checkliste (komplett bestanden 2026-04-25)

- [x] Calendar-Widget Year + Setting korrekt
- [x] Production für alle 8 Buildings
- [x] Number-Scaling
- [x] Salary täglich am Morning, Auto-Wechsel
- [x] Non-Payment-Card mit Re-Roll nach 7 Tagen
- [x] Spoilage Quarter-granular für alle Items
- [x] Root Cellar 10× verifiziert (Field Ration getestet)
- [x] Warning genau einmal pro Cohort, konfigurierbare Lead-Time
- [x] Public Chat (alle Spieler sehen)
