# Custom Exercises (manual + coach chat) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the user add custom exercises from a manual form (picker mid-workout + a new Exercise Library screen) and from coach chat, with edit/rename/delete on the Library screen — no migrations.

**Architecture:** Pure rules (value lists, field validation, duplicate classification, plan-name rewrite) live in a classic-script file `js/exercise-rules.js` with an ESM mirror `api/_exercise-rules.js`; a parity test keeps them identical in behavior. The client writes via the Supabase anon client under existing RLS; the coach writes via service-role PostgREST behind the existing Confirm gate and reports a `create_exercise` action the client merges into its in-memory library.

**Tech Stack:** Vanilla JS (classic scripts, globals) in `js/`, `index.html`; Vercel Node functions (ESM) in `api/`; Supabase PostgREST; plain-node tests (`node:assert`, `node:vm`).

**Spec:** `docs/superpowers/specs/2026-11-30-custom-exercises-design.md`

## Global Constraints

- No new migration. Custom rows: `user_id = <user>`, `is_custom = true`, name stored as `normName(name)` (trim + lowercase).
- Allowed values = DB CHECK constraints exactly:
  - equipment (8): `barbell, dumbbell, cable, machine, smith machine, bodyweight, band, other`
  - muscle_group and each secondary (16): `chest, back, shoulders, biceps, triceps, quads, hamstrings, glutes, calves, core, traps, forearms, lower back, full body, cardio, mobility`
  - movement_pattern (15): `horizontal press, vertical press, horizontal pull, vertical pull, squat, hip hinge, hip extension, isolation, isometric, olympic, compound, carry, plyometric, cardio, mobility`
  - weight_mode (4): `total, per_side, bodyweight, none`
- Required on create (both paths): name, equipment, muscle_group, movement_pattern, weight_mode. `secondary_muscles` optional, default `[]`, must not contain `muscle_group`, no duplicates.
- Do NOT use `EQUIPMENT_OPTIONS` / `MUSCLE_OPTIONS` (`js/ui.js:97-98`, trimmed picker-chip lists) for validation; leave them as-is.
- Seed rows (`user_id` null) are never edited or deleted.
- Coach writes only behind `WRITE_TOOLS` + `ctx.confirm === true`. Coach can create only — no edit/delete tools.
- Coach rules go in the cached system prompt in `api/coach-chat.js`, not per-request dynText.
- `APP_VERSION` in `js/app.js` → `v3.10.0` (final task). Run `npm test` before every commit. Never `git push` without explicit user approval.
- End commit messages with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **Messy name input** ("  Landmine Press ", "Landmine Press") → normalized to `landmine press`; second create of the same name is `exact`, not a new row. Test in Task 1.
2. **Name equal to an alias or a variant of a seed** ("db bench press", "squats") → `similar` to the seed row, not `new`; client and server agree. Parity test in Task 1.
3. **Coach creates then uses it in the same confirmed turn** (`create_exercise` then `build_session` naming it) → `build_session` resolves the new row. Test in Task 5.
4. **Rename mid-workout** while the renamed exercise is in today's session → next set save lands on the same `exercise_id` (old name stays in the in-memory index until reload); no bare row created. Manual check in Task 2/4.
5. **Bad enum values from the coach** (e.g. `muscle_group: "delts"`, secondary includes primary) → error listing allowed values, zero writes. Test in Task 5.

---

### Task 1: Shared exercise rules (client + server mirror)

**Files:**
- Create: `js/exercise-rules.js` (classic script, defines globals, no DOM/Supabase access)
- Create: `api/_exercise-rules.js` (ESM, same functions exported + `EXERCISE_ALIASES` + `resolveName`)
- Modify: `js/resolver.js` — move nothing; `EXERCISE_ALIASES` stays here as the client source
- Modify: `index.html:4354` — add `<script src="js/exercise-rules.js"></script>` after `resolver.js`
- Create: `test/exercise-rules.test.js`
- Modify: `package.json` — `"test": "node test/coach-tools.test.js && node test/exercise-rules.test.js"`

**Interfaces:**
- Produces (identical names/semantics in both files):
  - `EXERCISE_EQUIPMENT`, `EXERCISE_MUSCLES`, `EXERCISE_PATTERNS`, `EXERCISE_WEIGHT_MODES` — arrays, values from Global Constraints.
  - `validateExerciseFields(f) -> string|null` — `f = { name, equipment, muscle_group, secondary_muscles, movement_pattern, weight_mode }`; returns first error message (naming the field and listing allowed values) or null. Normalizes nothing; caller passes raw.
  - `isBareCustomRow(row) -> boolean` — `row.user_id != null && !row.equipment && !row.muscle_group && !row.movement_pattern`.
  - `classifyNewExerciseName(name, rows, resolveFn) -> { kind: 'new'|'exact'|'bare'|'similar', row: object|null }` — `rows` = library rows; exact = some row with `normName(row.name) === normName(name)` (→ `'bare'` if `isBareCustomRow(row)`, else `'exact'`); else `resolveFn(name)` hit → `'similar'`; else `'new'`. Optional 4th arg `excludeId` skips that row (used for rename).
  - `rewritePlanExerciseNames(planData, matchesFn, newName) -> number` — walks `planData.days[].exercises[]` including superset `exercises[]` members; for each entry where `matchesFn(entry.name)` is true sets `entry.name = newName`; mutates in place; returns count changed.
  - Server only: `EXERCISE_ALIASES` (copy of `js/resolver.js:17-38`), `makeNameResolver(rows) -> (name) => row|null` implementing the same candidate pipeline as `resolveLibraryRow` (`js/resolver.js:44-71`) incl. the dehyphenated secondary index from `loadExerciseLibrary`.

- [ ] **Step 1: Write the failing tests** in `test/exercise-rules.test.js`. Load the client file with `vm.runInNewContext(fs.readFileSync('js/exercise-rules.js') + fs.readFileSync('js/resolver.js'), ctx)` where `ctx.exerciseLibraryByName` is built from fixture rows (keyed by `normName`, plus dehyphenated key); import the server file normally. Fixture rows: seed `dumbbell bench press`, seed `squat`, seed `pull-up`, custom `{user_id:'u1', name:'landmine press', equipment:'barbell', muscle_group:'shoulders', movement_pattern:'vertical press'}`, bare custom `{user_id:'u1', name:'sissy squat', equipment:null, muscle_group:null, movement_pattern:null}`. Tests (run each against both client and server impls):
  - `validateExerciseFields` returns null for a full valid object; error matching `/muscle_group/` for `'delts'`; `/secondary/` when secondary includes the primary; `/equipment/` when equipment missing; null when `secondary_muscles` is `[]` or absent.
  - `classifyNewExerciseName('  Landmine Press ')` → `kind 'exact'`; `'Sissy Squat'` → `'bare'`; `'db bench press'` → `'similar'` with row `dumbbell bench press`; `'squats'` → `'similar'` (row `squat`); `'pull up'` → `'similar'` (row `pull-up`); `'zercher carry'` → `'new'`; `('landmine press', rows, resolve, <landmine id>)` → `'new'`.
  - `rewritePlanExerciseNames` on a plan with a plain entry `Landmine Press (half-kneeling)` and a superset member `landmine press` (matchesFn = resolves to landmine row) → returns 2, both names become the new name; unrelated entries unchanged.
  - Parity: for each fixture name above, client `resolveLibraryRow` and server `makeNameResolver(rows)` return the same row name; client `EXERCISE_ALIASES` deep-equals server `EXERCISE_ALIASES`.

- [ ] **Step 2: Run** `node test/exercise-rules.test.js` — Expected: FAIL (files don't exist).

- [ ] **Step 3: Implement** `js/exercise-rules.js` and `api/_exercise-rules.js` per Interfaces. Client file uses `var`/function declarations (globals) and calls the global `normName`; server file defines its own `normName`. Add the `<script>` tag and the `package.json` script change.

- [ ] **Step 4: Run** `npm test` — Expected: all tests pass in both files.

- [ ] **Step 5: Commit** spec + plan + this task:
```bash
git add docs/superpowers/specs/2026-11-30-custom-exercises-design.md docs/superpowers/plans/2026-11-30-custom-exercises.md js/exercise-rules.js api/_exercise-rules.js index.html package.json test/exercise-rules.test.js
git commit -m "custom exercises: shared rules + server resolver mirror"
```

---

### Task 2: Client data layer for custom exercises

**Files:**
- Modify: `js/data.js` (near `loadExerciseLibrary` ~493 and `ensureExerciseId` ~1903)

**Interfaces:**
- Consumes: Task 1 globals; existing globals `sb`, `userId`, `exerciseLibrary`, `exerciseLibraryByName`, `exerciseLibraryById`, `exerciseIdCache`, `plan`, `activePlanId`, `resolveLibraryRow`, `normName`, `saveHydrationSnapshot`.
- Produces:
  - `addToExerciseLibrary(row) -> void` — inserts/replaces `row` in all four in-memory indices (same keys as `loadExerciseLibrary`, incl. dehyphenated). Factor `loadExerciseLibrary`'s per-row indexing into this.
  - `createCustomExercise(fields, opts) -> Promise<{ ok: true, row } | { ok: false, duplicate: { kind: 'exact'|'similar', row } } | { ok: false, error: string }>` — `opts.allowSimilar` boolean. Validates (Task 1), classifies; `'bare'` → UPDATE that row's taxonomy instead of insert; `'similar'` without `allowSimilar` → returns duplicate; insert/update via `sb.from('exercises')`, then `addToExerciseLibrary`.
  - `findExerciseReferences(row) -> Promise<Array<{ plan_id, title, kind: 'active'|'plan'|'template' }>>` — loads the user's `plans` (`id,title,template_name,is_active,is_template,data`) and returns plans with ≥1 entry where `resolveLibraryRow(entry.name)` is `row` (use `rewritePlanExerciseNames` on a deep clone with a counting matchesFn).
  - `updateCustomExercise(id, fields) -> Promise<{ ok: true, row, rewrote: number } | { ok: false, error }>` — rejects seed rows; validates; on name change: `classifyNewExerciseName(newName, exerciseLibrary, resolveLibraryRow, id)` must be `'new'` else error "Another exercise already uses that name"; rewrites every referencing plan's `data` via `rewritePlanExerciseNames` and `sb.from('plans').update({ data })`; if the active plan was rewritten, apply the same rewrite to the in-memory `plan` and call `saveHydrationSnapshot()`. After update: `addToExerciseLibrary(newRow)` AND keep the old normalized name pointing at the row in `exerciseLibraryByName` / `exerciseIdCache` (until reload) so an in-progress session still resolves.
  - `countLoggedSets(exerciseId) -> Promise<number>` — `sb.from('sets').select('id', { count: 'exact', head: true }).eq('exercise_id', id)`.
  - `deleteCustomExercise(row) -> Promise<{ ok: true } | { ok: false, reason: 'seed'|'has_sets'|'referenced', count?: number, refs?: Array }>` — checks in that order; on success deletes and removes from in-memory indices.

- [ ] **Step 1: Implement** the functions above. No unit tests (Supabase-bound; pure logic is covered by Task 1).
- [ ] **Step 2: Run** `npm test` — Expected: PASS (no regressions).
- [ ] **Step 3: Manual check** in the browser console on the local app: `await createCustomExercise({name:'Test Zercher Carry', equipment:'barbell', muscle_group:'core', secondary_muscles:['quads'], movement_pattern:'carry', weight_mode:'total'})` → `{ok:true}`; repeat → `{ok:false, duplicate:{kind:'exact'}}`; `deleteCustomExercise(row)` → `{ok:true}`.
- [ ] **Step 4: Commit** `git add js/data.js && git commit -m "custom exercises: client create/update/delete with plan-name rewrite"`

---

### Task 3: Upgraded custom-exercise form + picker entry points

**Files:**
- Modify: `index.html:3821-3877` (`#customFormOverlay`)
- Modify: `js/ui.js:1727-1820` (`renderPickerResults`, `openCustomForm`, `submitCustomForm`), `js/ui.js:10047` (listener)

**Interfaces:**
- Consumes: Task 1 lists; Task 2 `createCustomExercise`, `updateCustomExercise`, `deleteCustomExercise`, `countLoggedSets`, `findExerciseReferences`.
- Produces: `openCustomForm(opts) -> void` where `opts = { name?: string, row?: object (edit mode), onSaved?: (row) => void }`. Picker calls it with `onSaved: (row) => selectExerciseFromPicker(row.id)`.

- [ ] **Step 1: Form markup.** Populate all selects from the Task 1 lists at open time (equipment adds `other`, muscle gets all 16). Add a Movement pattern `<select id="cfPattern">`, a Secondary muscles chip row `<div id="cfSecondary">` (toggle chips, primary's chip hidden), an inline message area `<div id="cfMsg">`, and a `Delete` button `#btnCfDelete` shown only in edit mode for custom rows.
- [ ] **Step 2: Save behavior.** Create mode: call `createCustomExercise`; on `similar` show in `#cfMsg`: "Did you mean ‹row.name›?" with **Use it** (→ `onSaved(row)`) and **Create anyway** (→ retry with `allowSimilar: true`); on `exact` show "Already exists — Use it". Edit mode: if the name changed, call `findExerciseReferences` first and, if any, show "Will also update: ‹titles›" and require a second Save tap; then `updateCustomExercise` and toast "Saved (updated N plans)" when N>0.
- [ ] **Step 3: Delete behavior.** Tap → `deleteCustomExercise`; `has_sets` → "Has N logged sets — can't delete"; `referenced` → "Used in ‹titles› — remove it there first"; ok → inline confirm ("Tap again to delete") then delete and `onSaved(null)`.
- [ ] **Step 4: Picker.** In `renderPickerResults`, when `q` is non-empty and there are no matches, render a `Create “‹q›”` button (class `picker-item`) that calls `openCustomForm({ name: q, onSaved: ... })`. Keep the bottom button.
- [ ] **Step 5: Run** `npm test` — PASS. **Manual:** mid-workout, search "zercher carry" → Create → fill → saved and added to session; search "db bench press" → create → "Did you mean dumbbell bench press?" both buttons work.
- [ ] **Step 6: Commit** `git add index.html js/ui.js && git commit -m "custom exercises: full form, edit/delete, create-from-search in picker"`

---

### Task 4: Exercise Library screen

**Files:**
- Modify: `index.html` — menu row `<button class="menu-row" id="menuExerciseLibrary">Exercise Library</button>` after `#menuTemplates` (~4061); new `#exerciseLibraryOverlay` modal following the Plans/Templates modal structure
- Modify: `js/ui.js` — `openExerciseLibrary()`, `renderExerciseLibrary()`, menu listener next to `menuPlans` (~9084)

**Interfaces:**
- Consumes: Task 3 `openCustomForm(opts)`; existing `openExerciseHistory(name)` (`js/ui.js:2047`), `exerciseLibrary`, `isBareCustomRow`.
- Produces: `renderExerciseLibrary() -> void` (Task 5 calls it if the overlay is open).

- [ ] **Step 1: Implement** the modal: header with `+ New` (→ `openCustomForm({ onSaved: renderExerciseLibrary })`), a search input, **My exercises (N)** (rows with `user_id` set, sorted by name; meta "equipment · muscle"; bare rows show a "needs details" tag), and a collapsed **Library (N)** section of seed rows (expands on tap or when search is non-empty). Custom row tap → `openCustomForm({ row, onSaved: renderExerciseLibrary })`; seed row tap → `openExerciseHistory(row.name)`.
- [ ] **Step 2: Run** `npm test` — PASS. **Manual:** open from menu with no workout running; create, edit, fill a "needs details" row, rename one used in a template (warning lists it; template shows new name after), delete one with history (blocked with count), delete an unused one. Then Review Focus #4: start a session containing a custom exercise, log a set, rename it from the Library, log another set → History shows both sets under one exercise.
- [ ] **Step 3: Commit** `git add index.html js/ui.js && git commit -m "custom exercises: Exercise Library screen in menu"`

---

### Task 5: Coach tools — search_exercises + create_exercise

**Files:**
- Modify: `api/_coach-tools.js` — `getLib` select (~114), `COACH_TOOLS` array, `WRITE_TOOLS` (~307), new executors, `executeCoachTool` switch
- Modify: `api/coach-chat.js` — TOOLS section of the system prompt (~83-105)
- Modify: `js/ui.js` — `describeCoachAction` (~6480), `handleCoachActions` (~6511)
- Modify: `test/coach-tools.test.js` — tool count test (13 → 15), new sections

**Interfaces:**
- Consumes: Task 1 server exports; Task 2 `addToExerciseLibrary`; Task 4 `renderExerciseLibrary`.
- Produces:
  - Tool `search_exercises({ query: string })` (read) → JSON array (≤15) of `{ name, equipment, muscle_group, secondary_muscles, movement_pattern, weight_mode, custom: boolean }` where every whitespace token of `normName(query)` is a substring of the row name.
  - Tool `create_exercise({ name, equipment, muscle_group, secondary_muscles?, movement_pattern, weight_mode, allow_similar? })` (write). Behavior: `validateExerciseFields` → error; classify against `getLib` rows with `makeNameResolver`: `exact` → error `already exists as "<name>"`; `similar` and not `allow_similar` → error `similar to "<name>" … set allow_similar only if the client confirmed a separate exercise`; `bare` → `sbWrite('PATCH', /exercises?id=eq.<id>&user_id=eq.<userId>, taxonomy)`; `new` → `sbWrite('POST', '/exercises', { user_id, name: normName(name), is_custom: true, ...taxonomy })`. Then `ctx._lib = null` and push `{ type: 'create_exercise', exercise: <returned row>, completed: kind === 'bare' }`.
  - `getLib` must also keep raw rows (`ctx._libRows`) and select `id,user_id,name,equipment,muscle_group,secondary_muscles,movement_pattern,weight_mode`.

- [ ] **Step 1: Write failing tests** in `test/coach-tools.test.js` (extend `mockSupabase` so `/exercises?` returns `state.exerciseRows || LIB_ROWS`, and a POST to `/exercises` returns the posted body with `id: 'NEW_EX'`):
  - tool count test → 15; `create_exercise` is in `WRITE_TOOLS` and is REFUSED without confirm (covered by the existing loop).
  - `create_exercise` with `muscle_group: 'delts'` → `ok false`, `/muscle_group/`, `m.writes.length === 0`.
  - with `secondary_muscles: ['shoulders']` and `muscle_group: 'shoulders'` → error, no writes.
  - name `'Face Pull'` → `/already exists/`, no writes; name `'face pulls'` → `/similar to/`, no writes; same with `allow_similar: true` → one POST.
  - name `'Landmine Press'` valid → one POST to `/exercises` with body `name === 'landmine press'`, `user_id === 'u1'`, `is_custom === true`; `actions[0].type === 'create_exercise'`.
  - bare row fixture `{ id: 'B1', user_id: 'u1', name: 'sissy squat', equipment: null, muscle_group: null, movement_pattern: null }` → create `'Sissy Squat'` issues a PATCH containing `id=eq.B1`, no POST; `actions[0].completed === true`.
  - Review Focus #3: one ctx `{ userId:'u1', actions:[], confirm:true }`; mock's exercise reads return LIB_ROWS before the POST and LIB_ROWS + the new row after; call `create_exercise` (`Landmine Press`) then `build_session` with `exercises: [{ name: 'landmine press', sets: [{ reps_target: 8 }] }]` → second result `ok true`.
  - `search_exercises({ query: 'press' })` → array containing `Dumbbell Bench Press`, length ≤ 15.
- [ ] **Step 2: Run** `npm test` — Expected: the new tests FAIL.
- [ ] **Step 3: Implement** tools, executors, `getLib` change, switch cases.
- [ ] **Step 4: System prompt.** In `api/coach-chat.js` TOOLS section add read tool `search_exercises` and, under the edit tools, `create_exercise` with rules: call `search_exercises` before proposing a create; infer equipment / primary + secondary muscles / movement pattern / weight mode from the exercise name and show them in the `<proposal>` (format: `Add "<name>": <equipment> · <primary> (+<secondaries>) · <pattern> · <weight mode>`); if a similar exercise exists, name it in the proposal and use `allow_similar: true` only if the client confirmed a separate one; the coach cannot edit or delete exercises — point the client to Menu → Exercise Library.
- [ ] **Step 5: Client action.** `describeCoachAction`: `create_exercise` → `✓ Added "<name>" to your exercise library.` (or `✓ Filled in details for "<name>".` when `completed`). `handleCoachActions`: for `create_exercise` call `addToExerciseLibrary(a.exercise)` and, if `#exerciseLibraryOverlay` is shown, `renderExerciseLibrary()`. No reload.
- [ ] **Step 6: Run** `npm test` — Expected: PASS.
- [ ] **Step 7: Commit** `git add api/_coach-tools.js api/coach-chat.js js/ui.js test/coach-tools.test.js && git commit -m "custom exercises: coach search_exercises + create_exercise"`

---

### Task 6: Version, docs, end-to-end check

**Files:**
- Modify: `js/app.js:10` → `var APP_VERSION = 'v3.10.0';`
- Modify: `ARCHITECTURE.md` (version history + exercise identity section: custom-exercise paths, rename rewrite rule), `HANDOFF.md`, `ROADMAP.md`, `DECISIONS.md` (entry: why no migration; rename rewrites plans; delete blocked on sets/references; two-tier duplicate check)

- [ ] **Step 1: Edit** the files above.
- [ ] **Step 2: Run** `npm test` — PASS.
- [ ] **Step 3: Manual end-to-end** on a Vercel preview (`vercel` deploy, not prod): coach chat "add a landmine press to my library" → proposal shows taxonomy → Confirm → system line → exercise immediately in picker; "build me a quick shoulder session with landmine press" works; "add db bench press" → coach mentions the existing dumbbell bench press.
- [ ] **Step 4: Commit** `git add js/app.js ARCHITECTURE.md HANDOFF.md ROADMAP.md DECISIONS.md && git commit -m "v3.10.0 -- custom exercises from the app (manual + coach chat)"`. Do not push; ask the user.
