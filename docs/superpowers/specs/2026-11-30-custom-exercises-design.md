# Custom exercises from the app (manual + coach chat) — design

Date: 2026-11-30 · Target version: v3.10.0 (new user-facing feature set → minor bump)

## Why

Sometimes an exercise the user does isn't in the seed library. Today the only
reliable way to add one "properly" (with taxonomy) has been writing a seed
migration. That's the wrong tool: seed migrations are for global rows. The
schema has supported per-user custom exercises since
`20260416000000_expand_exercises_library.sql` (`user_id = auth.uid()`,
`is_custom = true`, RLS allows insert/update/delete of own rows). **No
migration is needed for this feature** — adding an exercise is a data insert.

The user wants two paths to add one, usable both mid-workout and outside a
workout:

1. **Manual** — a form in the app.
2. **Coach chat** — "add landmine press to my library", coach proposes, user
   confirms.

## Goals

- Add a custom exercise manually from (a) the exercise picker mid-workout and
  (b) a new **Exercise Library** screen reachable from the menu any time.
- Add a custom exercise from coach chat via a confirm-gated write tool.
- Both paths produce the same data quality: name, equipment, primary muscle,
  secondary muscles, movement pattern, weight mode.
- New exercise is usable immediately (picker, logging, coach tools) without a
  page reload.
- Edit and delete custom exercises from the Library screen, within safe rules
  (below).

## Non-goals

- Editing seed (global) exercises. Seed rows are read-only for users (RLS
  already enforces this).
- Coach editing or deleting exercises. Chat path is **create only** for now.
- Merging duplicates / re-pointing historical sets from one exercise to
  another.
- Promoting a custom exercise to a seed row (still a migration, rare).
- Form notes / videos on the create form (already exist via the per-exercise
  modal after creation).

## Anti-goals (would be a failure even if it works)

- Creating a duplicate of an exercise that already exists under a slightly
  different name ("Landmine Press" vs "landmine press" vs an alias). Both
  paths must run the duplicate check.
- Chat writing without the user tapping Confirm.
- Deleting or renaming something in a way that silently breaks logged history,
  plans, or templates.

## Constraints found in the code

- `sets.exercise_id` references `exercises(id)` with **no** `on delete` clause
  → deleting an exercise with logged sets fails at the DB. (`exercise_prefs`,
  `exercise_form_notes` cascade; `sets.prescribed_exercise_id` sets null.)
- Plans and templates store exercises **by name** (display labels resolved via
  `resolveLibraryRow` in `js/resolver.js`). Renaming a custom exercise can
  orphan plan/template references.
- Names are stored normalized (`normName` = trim + lowercase) — see
  `submitCustomForm` and `ensureExerciseId` in `js/data.js` / `js/ui.js`.
- Allowed values are fixed by CHECK constraints: `equipment`, `muscle_group`,
  `secondary_muscles` (same 16-value list as muscle_group),
  `movement_pattern`, `weight_mode` (see the expand-library and
  secondary-muscles migrations).
- Coach write tools follow one pattern (`api/_coach-tools.js`): listed in
  `WRITE_TOOLS`, refused unless `ctx.confirm === true`, push an entry onto
  `ctx.actions`, and the client renders/applies it in `handleCoachActions`
  (`js/ui.js`).
- The coach does not receive the full library in its prompt; it learns names
  via validator errors. `getLib` caches the library per request in
  `ctx._lib`.
- The server's `makeLib.resolve` is exact/lowercase only; the client's
  `resolveLibraryRow` is fuzzier (paren-strip, hyphen↔space, depluralize,
  `EXERCISE_ALIASES`).

## Approaches considered

- **A. Two write paths, shared rules (chosen).** Client form(s) save through
  one shared function in `js/data.js`; coach gets a `create_exercise` write
  tool that inserts server-side under the existing Confirm gate. Shared
  vocab + duplicate rules; client merges the new row into its in-memory
  library after a chat insert. Trade-off: insert logic in two places — the
  same pattern every other coach write already uses.
- **B. Chat pre-fills the manual form, user taps Save.** One write path, but
  inconsistent with every other coach action and awkward mid-workout.
  Rejected.
- **C. New `/api/exercises` endpoint used by both.** Adds a function + auth
  plumbing to wrap a single insert the client can already do via RLS.
  Rejected.

User picked **A**.

## Design

### 1. Shared client save path (`js/data.js`)

`createCustomExercise({ name, equipment, muscle_group, secondary_muscles,
movement_pattern, weight_mode })`:

- Normalize name (`normName`). Reject empty.
- **Required fields (builder's-call, decided):** name, equipment, primary
  muscle, movement pattern, weight mode. Secondary muscles optional (may be
  empty). Same rule on the coach tool's `required` list.
- **Duplicate check, two tiers (decided):**
  - *Exact* — normalized name equals an existing row's name. If that row is a
    **bare custom row** (custom, taxonomy null — the rows `ensureExerciseId`
    auto-creates from unresolved plan names), create **completes that row**
    (UPDATE its taxonomy) instead of refusing. Otherwise refuse: "already
    exists — use it".
  - *Similar* — `resolveLibraryRow(name)` hits a different row (paren-strip,
    depluralize, hyphen↔space, `EXERCISE_ALIASES`). Form shows "Did you mean
    ‹row›? [Use it] [Create anyway]". Real variants ("squat (paused)") stay
    creatable.
- Validate enums against **full** value lists matching the DB CHECK
  constraints (8 equipment, 16 muscles, 15 patterns, 4 weight modes). Note:
  `EQUIPMENT_OPTIONS` / `MUSCLE_OPTIONS` in `js/ui.js` are trimmed picker-chip
  lists — do not use them for validation; add full lists alongside and leave
  the picker chips alone. Secondary muscles must not include the primary.
- Insert with `user_id`, `is_custom: true`; then merge into the in-memory
  indices via a new `addToExerciseLibrary(row)` helper (`exerciseLibrary`,
  `exerciseLibraryByName` incl. dehyphenated key, `exerciseLibraryById`,
  `exerciseIdCache`) — the same indexing `loadExerciseLibrary` does.

Also `updateCustomExercise(id, fields)` and `deleteCustomExercise(id)` for the
Library screen (rules in §4).

### 2. Manual form (shared by picker + Library screen)

Reuse the existing `customFormOverlay` modal, extended:

- Add **Movement pattern** select and **Secondary muscles** multi-select
  (chips, reusing the picker chip style).
- Form works in create and edit mode. Opened with a callback so each entry
  point decides what happens after save.
- Picker: keep the bottom "+ Create Custom Exercise" button; additionally,
  when a search yields no results, show **"Create ‘‹query›’"** at the top of
  results with the name pre-filled. After save → select into session (current
  behavior).
- Library screen: after save → refresh the list, stay on the screen.

### 3. Exercise Library screen (new, menu)

New menu row **"Exercise Library"** (in `#menuOverlay`, near Plans/Templates).
Modal, same structure/styling as existing list modals:

```
Exercise Library                         [+ New]
[ search…                              ]
My exercises (3)
  landmine press      barbell · shoulders   ›
  sissy squat         bodyweight · quads    ›
Library (≈200)  ▸ collapsed by default, searchable, read-only
```

- "My exercises" includes bare auto-created custom rows, tagged
  **"needs details"**; tapping one opens the form to fill them in.
- Tapping a custom exercise opens the form in edit mode with a **Delete**
  button (subject to §4).
- Tapping a seed exercise opens the existing per-exercise modal (Recent /
  Form tabs) — read-only for taxonomy.

### 4. Edit / delete rules

- **Rename (user decided: rename rewrites references).** Renaming a custom
  exercise also rewrites every reference to it in the user's plans — active,
  inactive, and templates (all rows in `plans` for the user, including
  superset members). A plan exercise references this row when
  `resolveLibraryRow(planName)` resolves to it. The rewrite replaces the
  exercise's name with the new name (display-label suffixes like
  "(30°)" may be dropped — acceptable; correctness of identity wins).
  Before saving, show a summary: "Will also update: Push Pull Legs (active),
  Upper/Lower (template)". Today's live session: update its in-memory plan
  names too so the next set save resolves. Duplicate check applies to the
  new name. Why: without this, `ensureExerciseId` silently recreates a bare
  row under the old name on next log and history forks.
- **Taxonomy edits:** always allowed (equipment, muscles, pattern, weight
  mode). Note: changing weight_mode affects how existing logged sets display;
  acceptable.
- **Delete:** also blocked if any plan/template still references it (same
  reference scan as rename), listing them — otherwise logging that plan
  would recreate a bare row. Otherwise only if the exercise has zero logged sets (count `sets` where
  `exercise_id = id`). If it has history, Delete is disabled with text "Has N
  logged sets — can't delete". If unused, confirm inline then delete.
- Seed rows: no edit/delete.

### 5. Coach chat path (`api/_coach-tools.js`, `api/coach-chat.js`)

New tools:

- **`search_exercises({ query })`** — read-only. Returns up to ~15 library
  rows (seed + own) whose normalized name contains the query tokens, with
  taxonomy. Lets the coach check existence before proposing a create, and
  answer "do I have X?" without guessing.
- **`create_exercise({ name, equipment, muscle_group, secondary_muscles,
  movement_pattern, weight_mode })`** — write, added to `WRITE_TOOLS`
  (confirm-gated). Executor:
  - Validates enums against server-side constants (mirroring the CHECK
    constraints) and returns a clear error listing allowed values on miss.
  - Same two-tier duplicate check as the client. The server gets a mirror
    of `resolveLibraryRow` + `EXERCISE_ALIASES` (per the repo's
    helper-mirror convention — client is a classic script, server is ESM),
    so both paths agree. Exact hit on a bare custom row → complete it;
    exact hit otherwise → error "already exists as ‹name›". Similar hit →
    error "similar to ‹name›" unless the tool input has
    `allow_similar: true`, which the coach may set only when its
    `<proposal>` named the similar exercise and the client confirmed
    creating a separate one.
  - Inserts via `sbWrite` with `user_id = userId`, `is_custom = true`,
    normalized name; `Prefer: return=representation`.
  - Invalidates `ctx._lib` so a later tool in the same confirmed turn (e.g.
    `build_session` using the new exercise) resolves it.
  - Pushes `{ type: 'create_exercise', exercise: <row> }` to `ctx.actions`.
- System prompt (`api/coach-chat.js` tool docs): describe both tools; the
  coach infers taxonomy from the exercise name, shows it in the
  `<proposal>` (e.g. "Add *landmine press*: barbell · shoulders (+triceps,
  chest) · vertical press · total load"), and searches first to avoid
  duplicates. Rules go in the cached system prompt, not dynText (per the
  prompt-engineering convention).

Client (`js/ui.js` `handleCoachActions` / `describeCoachAction`):

- `create_exercise` → `addToExerciseLibrary(action.exercise)` (no reload) and
  system line "✓ Added ‹name› to your exercise library."
- If the Library modal is open, refresh it.

### 6. Tests

`test/coach-tools.test.js`: `create_exercise` refused without confirm;
enum validation errors; duplicate refusal (exact, case, hyphen/plural
variants); success pushes action and invalidates `ctx._lib`;
`search_exercises` returns matches. Client paths verified manually in the
running app (picker create mid-workout, empty-search create, library
create/edit/rename-warning/delete-blocked/delete-ok, chat create → immediately
usable in picker and in `build_session`).

## Left to the builder

- Exact markup/CSS of the Library modal and secondary-muscle chips (match
  existing modals).
- Search matching details for `search_exercises` and the Library search.
- Where the shared enum constants live on the client (keep a single source).
- Whether the "logged sets" count is fetched on open of the edit form or
  lazily on Delete tap.
- Docs updates (ARCHITECTURE.md, HANDOFF.md, ROADMAP.md) per repo convention.
