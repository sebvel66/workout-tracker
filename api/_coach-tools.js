// api/_coach-tools.js — Tool definitions + server-side executors for the
// coach-chat agentic loop (v3.8.0).
//
// This commit ships the READ-ONLY tools (get_training_history,
// get_active_plan, list_plans, get_plan). Write tools (update_plan,
// set_active_plan, activate_plan, end_active_plan, save_template,
// delete_plan, update_coaching_profile) + the confirm gate land in the
// next commit and extend COACH_TOOLS / executeCoachTool here.
//
// Every query is scoped to the authenticated userId (passed in ctx by the
// caller, which already validated the session JWT) and uses the service
// role key. NOTHING here ever inserts/updates/deletes `workouts` or `sets`
// — the training log is read-only to the coach, by construction.
//
// Designed for testability: uses the global `fetch` + process.env so the
// commit-7 test harness can stub `global.fetch` and exercise handlers
// without a live Supabase.

import {
  fetchRecentWorkouts,
  splitHistoryByRecency,
  formatVerbatimHistory,
  formatSummarizedHistory,
  formatVolumeByMuscleGroup,
  fetchLastTrainedDate,
  historyWindow,
} from './_history.js';
import { validatePlanStrict, makeLib, expandSetRepeatsInPlan } from './_plan-validate.js';
import {
  normName, validateExerciseFields, classifyNewExerciseName, makeNameResolver,
  EXERCISE_EQUIPMENT, EXERCISE_MUSCLES, EXERCISE_PATTERNS, EXERCISE_WEIGHT_MODES,
} from './_exercise-rules.js';

const DEFAULT_HISTORY_WEEKS = 6;  // v3.8.0 default (analyze default also 6)
const MAX_HISTORY_WEEKS = 12;
const MAX_VERBATIM_WEEKS = 2;     // mirror generate-plan.js

// ---- service-role PostgREST read helper ----
function sbUrl(route) {
  return `${process.env.SUPABASE_URL}/rest/v1${route}`;
}
function sbHeaders() {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return { apikey: key, Authorization: `Bearer ${key}` };
}
async function sbJson(route) {
  const res = await fetch(sbUrl(route), { headers: sbHeaders() });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Supabase ${res.status}: ${body.slice(0, 200)}`);
  }
  return res.json();
}

// Service-role write (POST/PATCH/DELETE). Returns the representation array
// (Prefer: return=representation) or null on empty body. `extraPrefer` adds
// e.g. 'resolution=merge-duplicates' for upserts. NEVER called for the
// workouts/sets tables — plan rows + coaching_profile only.
async function sbWrite(method, route, body, extraPrefer) {
  const headers = Object.assign({ 'Content-Type': 'application/json' }, sbHeaders());
  const prefer = ['return=representation'];
  if (extraPrefer) prefer.push(extraPrefer);
  headers['Prefer'] = prefer.join(',');
  const res = await fetch(sbUrl(route), {
    method,
    headers,
    body: body != null ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`Supabase ${method} ${res.status}: ${t.slice(0, 200)}`);
  }
  const txt = await res.text();
  return txt ? JSON.parse(txt) : null;
}

function clampInt(v, min, max, fallback) {
  const n = typeof v === 'number' ? v : parseInt(v, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

// UTC today (YYYY-MM-DD). Server has no client timezone; a midnight-edge
// off-by-one vs the frontend's local date is acceptable for a coach-stamped
// start_date (planWeekLabel re-derives the display label on next load).
function todayYmd() {
  return new Date().toISOString().slice(0, 10);
}

// Sun–Sat label for the week containing `ymd`, e.g. "Oct 5 – Oct 11". Stored
// as a hint; the frontend's planWeekLabel is the render-time source of truth.
function sundayWeekLabel(ymd) {
  const d = new Date(ymd + 'T00:00:00Z');
  if (isNaN(d)) return '';
  const sun = new Date(d);
  sun.setUTCDate(d.getUTCDate() - d.getUTCDay());
  const sat = new Date(sun);
  sat.setUTCDate(sun.getUTCDate() + 6);
  const fmt = (x) => x.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return `${fmt(sun)} – ${fmt(sat)}`;
}

// Coaching-profile fields the coach may write via update_coaching_profile.
// "The fields that exist today plus coaching_rules." Injuries are an array;
// everything else is scalar/string. model_* + muscle_bands + coach_context_weeks
// are included since they already live in data and the client may ask to change
// them in chat.
const PROFILE_WRITABLE = new Set([
  'sex', 'height_ft', 'height_in', 'weight_lbs', 'experience_level',
  'environment', 'split_preference', 'goal_type', 'goal_detail',
  'phase', 'phase_start_date', 'phase_notes', 'injuries',
  'special_instructions', 'coaching_rules', 'coach_context_weeks',
  'model_coach', 'model_plan', 'model_analyze', 'muscle_bands',
]);

// Fetch (and per-request cache) the exercise library as a validator `lib`.
async function getLibRows(userId, ctx) {
  if (ctx && ctx._libRows) return ctx._libRows;
  const rows = await sbJson(
    `/exercises?or=(user_id.is.null,user_id.eq.${userId})&select=id,user_id,name,equipment,muscle_group,secondary_muscles,movement_pattern,weight_mode`
  );
  if (ctx) ctx._libRows = rows;
  return rows;
}
async function getLib(userId, ctx) {
  if (ctx && ctx._lib) return ctx._lib;
  const lib = makeLib(await getLibRows(userId, ctx));
  if (ctx) ctx._lib = lib;
  return lib;
}
// Drop the per-request library cache so a later tool in the same turn sees a
// row create_exercise just wrote.
function invalidateLib(ctx) {
  if (!ctx) return;
  ctx._lib = null;
  ctx._libRows = null;
}

function ok(content) { return { ok: true, content: content }; }
function err(content) { return { ok: false, content: content }; }

// ---- Tool specifications (Anthropic `tools` array) ----
export const COACH_TOOLS = [
  {
    name: 'get_training_history',
    description:
      "The client's logged training over the last N weeks (default 6, max 12), anchored on their LAST TRAINED DAY: if they haven't trained recently, the window also covers the N weeks leading up to their most recent completed workout (a note at the top says so and gives the date), so a break never reads as 'no history'. Returns the same per-week structure the plan/analyze prompts use: recent sessions verbatim with per-exercise sets (prescribed vs actual weight×reps, RPE, done/skipped, notes), older weeks summarized, and the weekly fractional sets-per-muscle table (Schoenfeld counting: primary 1.0 + each secondary 0.5) shown on the Body tab. Read-only. Use for multi-week reviews, progression/stagnation checks, adherence, and skip patterns.",
    input_schema: {
      type: 'object',
      properties: {
        weeks: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_HISTORY_WEEKS,
          description: 'How many weeks of history to include. Defaults to 6; capped at 12.',
        },
      },
    },
  },
  {
    name: 'get_exercise_history',
    description:
      "Every logged session of ONE exercise over the N weeks (default 6, max 12) ending on the LAST DAY the client did it — not counted back from today, so it works after a break or for a lift they haven't done in a while. Per session: date, weight×reps per set (prescribed vs actual), RPE, done/skipped, notes. Use for 'what did I do last time on X', load suggestions for an exercise, and progression on one lift. Read-only.",
    input_schema: {
      type: 'object',
      properties: {
        exercise: { type: 'string', description: 'Exercise name (library name; close variants resolve).' },
        weeks: { type: 'integer', minimum: 1, maximum: MAX_HISTORY_WEEKS, description: 'Weeks back from the last time it was done. Defaults to 6.' },
      },
      required: ['exercise'],
    },
  },
  {
    name: 'get_active_plan',
    description:
      "The client's current ACTIVE plan: { id, title, week, start_date, data }, or null if no plan is active. `data` is the full plan blob (days → exercises → sets with weights/reps/rest). Read-only.",
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'list_plans',
    description:
      "List the client's plans and templates: id, title, week, is_active, is_template, template_name, created_at, and workout_count (how many logged workouts reference each plan). Pass templates_only:true to list only saved templates. Use to find a specific plan/template by id before get_plan / update_plan / activate_plan / delete_plan. Read-only.",
    input_schema: {
      type: 'object',
      properties: {
        templates_only: {
          type: 'boolean',
          description: 'When true, return only template rows (is_template = true).',
        },
      },
    },
  },
  {
    name: 'get_plan',
    description:
      "The full contents of ONE plan or template by id: { id, title, week, is_active, is_template, template_name, data }. Use after list_plans to read a plan you intend to discuss or edit. Read-only.",
    input_schema: {
      type: 'object',
      properties: {
        plan_id: { type: 'string', description: 'The plan row id (uuid) from list_plans.' },
      },
      required: ['plan_id'],
    },
  },

  {
    name: 'search_exercises',
    description:
      "Search the client's exercise library (built-in + their custom exercises) by name. Every word of the query must appear in the name. Returns up to 15 matches with equipment, muscles, movement pattern, weight mode and whether it's custom. Use it to check whether an exercise exists before proposing create_exercise, and to find exact library names.",
    input_schema: {
      type: 'object',
      properties: { query: { type: 'string', description: 'Words to match, e.g. "landmine press".' } },
      required: ['query'],
    },
  },

  // ---- WRITE tools (require client confirmation; see CONFIRMATION in the
  // system prompt and the mechanical confirm gate in executeCoachTool) ----
  {
    name: 'update_plan',
    description:
      "Replace the contents of an existing plan or template (by id) with a revised plan blob — IN PLACE (same row id, same start_date/week for a plan; history stays linked). Use for 'swap/move/add/remove an exercise', 'change the sets/load', 'drop the drop set', etc. Send the FULL plan blob with ONLY the requested change applied; keep every other day/exercise exactly as it was. The blob is validated (names must be exact library names; integer rest; superset members carry no rest; timed exercises need duration_seconds) and repeat-expanded before saving; a readable error comes back if it fails. For a template, start_date/week are stripped. Never touches the workout log. Requires confirmation.",
    input_schema: {
      type: 'object',
      properties: {
        plan_id: { type: 'string', description: 'id of the plan/template to overwrite (from list_plans).' },
        plan: { type: 'object', description: 'The full revised plan blob: { title, week?, start_date?, days: [...] }.' },
        summary: { type: 'string', description: 'One-line plain-language description of what changed, for the confirmation card.' },
      },
      required: ['plan_id', 'plan'],
    },
  },
  {
    name: 'set_active_plan',
    description:
      "Save a NEW plan and make it the active plan (inserts a new row, flips the previous active plan to inactive). Stamps start_date (today, or the provided start_date) and a Sun–Sat week label. Use for a brand-new plan, or to start a template as a fresh dated plan. To edit the plan already on screen in place, use update_plan instead (that keeps the same row + history). Validated + repeat-expanded. Requires confirmation.",
    input_schema: {
      type: 'object',
      properties: {
        plan: { type: 'object', description: 'The full plan blob: { title, days: [...] }.' },
        start_date: { type: 'string', description: 'Optional YYYY-MM-DD Sunday start date. Defaults to today.' },
      },
      required: ['plan'],
    },
  },
  {
    name: 'activate_plan',
    description:
      "Re-activate an existing (non-template) plan by id, flipping the current active plan to inactive. Does NOT create a new row or change the plan's start_date. Use for 'make the Jul 12 plan active again'. Requires confirmation.",
    input_schema: {
      type: 'object',
      properties: {
        plan_id: { type: 'string', description: 'id of the plan to activate (from list_plans; must not be a template).' },
      },
      required: ['plan_id'],
    },
  },
  {
    name: 'end_active_plan',
    description:
      "End the current active plan (flips is_active to false) leaving the client in a no-plan state. The plan row + all logged workouts are preserved and it can be re-activated later. Requires confirmation.",
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'save_template',
    description:
      "Save a plan blob as a reusable template (is_template = true, not active). Use for 'save this week as a template called X'. start_date/week are stripped. Validated + repeat-expanded. Requires confirmation.",
    input_schema: {
      type: 'object',
      properties: {
        plan: { type: 'object', description: 'The full plan blob to store as a template.' },
        template_name: { type: 'string', description: 'The template name the client chose.' },
      },
      required: ['plan', 'template_name'],
    },
  },
  {
    name: 'delete_plan',
    description:
      "Delete a plan or template by id. If logged workouts reference the plan, the deletion is REFUSED (with the count) unless force:true — and even with force, the workouts/sets are preserved (their plan_id is just set null). Templates have no references and delete directly. Use for 'delete the X template'. Requires confirmation.",
    input_schema: {
      type: 'object',
      properties: {
        plan_id: { type: 'string', description: 'id of the plan/template to delete.' },
        force: { type: 'boolean', description: 'Set true to delete a plan that still has logged workouts (workouts survive, plan_id nulled).' },
      },
      required: ['plan_id'],
    },
  },
  {
    name: 'update_coaching_profile',
    description:
      "Shallow-merge a patch into the client's coaching profile (coaching_profile.data). Allowed fields: weight_lbs, experience_level, environment, split_preference, goal_type, goal_detail, phase, phase_start_date, phase_notes, special_instructions, coaching_rules, injuries (full array), sex, height_ft, height_in, coach_context_weeks. Use when the client asks to update a standing fact ('I'm cutting now', 'add this rule'). Requires confirmation.",
    input_schema: {
      type: 'object',
      properties: {
        patch: { type: 'object', description: 'Object of profile fields to merge; only allowed keys are applied.' },
      },
      required: ['patch'],
    },
  },

  {
    name: 'create_exercise',
    description:
      "Add a custom exercise to the client's library so it can be logged and used in plans and sessions. Search first (search_exercises) so you don't duplicate one. Infer the taxonomy from the movement and show it in your proposal. If an existing exercise is similar, name it in the proposal and set allow_similar only if the client confirmed they want a separate one. If a bare auto-created row with the same name exists, this fills in its details instead. Cannot edit or delete exercises. Requires confirmation.",
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Exercise name, e.g. "Landmine Press".' },
        equipment: { type: 'string', enum: EXERCISE_EQUIPMENT },
        muscle_group: { type: 'string', enum: EXERCISE_MUSCLES, description: 'Primary muscle.' },
        secondary_muscles: { type: 'array', items: { type: 'string', enum: EXERCISE_MUSCLES }, description: 'Other muscles meaningfully trained (not the primary). Optional.' },
        movement_pattern: { type: 'string', enum: EXERCISE_PATTERNS },
        weight_mode: { type: 'string', enum: EXERCISE_WEIGHT_MODES, description: "total = one load number; per_side = load per dumbbell/side; bodyweight = bodyweight + added load; none = no load." },
        allow_similar: { type: 'boolean', description: 'Create even though a similar exercise exists — only after the client confirmed.' },
      },
      required: ['name', 'equipment', 'muscle_group', 'movement_pattern', 'weight_mode'],
    },
  },

  // ---- LIVE-SESSION tools (v3.9.0). These NEVER touch workouts/sets on the
  // server — they validate + resolve the request and emit a structured action
  // the FRONTEND applies through its existing live-log write paths (which own
  // the done/completed_at CHECK, the unique-index dedup, in-memory todayState,
  // and re-render). Keeps the read-only-log invariant above true server-side. ----
  {
    name: 'build_session',
    description:
      "Build a brand-new workout for TODAY from scratch and drop it into the app as a standalone session the client can start logging right now. Use when they ask you to put a workout together to do now ('give me a push session', 'quick 20-min arms'). This creates an ad-hoc session (not tied to the active plan) and does NOT change the active plan. If they might instead want to KEEP it as a reusable plan, use set_active_plan (a new active plan) or save_template — ask first when it's ambiguous. Every exercise name must be an exact library name; give every set a suggested weight AND reps_target (or duration_seconds for holds) — the app pre-fills both so the client can tick sets done as-is. Supersets aren't supported from chat yet — list members as separate exercises. Validated before it's applied. Requires confirmation.",
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short session title, e.g. "Push (coach)". Optional.' },
        exercises: {
          type: 'array',
          description: 'Ordered exercises. Each: { name (exact library name), note?, sets: [ { weight?, reps_target? | reps_range?, duration_seconds?, repeat? } ] }.',
          items: { type: 'object' },
        },
      },
      required: ['exercises'],
    },
  },
  {
    name: 'modify_session',
    description:
      "Edit the client's CURRENT in-progress session: add exercises, add sets, change a set's weight/reps/RPE, or tick sets done/undone. Reference an existing exercise by its exercise_order (the #N shown in CURRENT SESSION) and a set by its 0-based set_index. Only works on today's editable in-progress session — if there's no session yet, use build_session instead. Names for added exercises must be exact library names; supersets aren't supported from chat yet. Requires confirmation.",
    input_schema: {
      type: 'object',
      properties: {
        ops: {
          type: 'array',
          description:
            "Ordered edits, each one of: " +
            "{ op:'add_exercise', name, note?, sets:[{weight?,reps_target?|reps_range?,duration_seconds?,repeat?}] } — append an exercise; " +
            "{ op:'add_set', exercise_order, weight?, reps_target?, reps_range?, duration_seconds? } — append a set to log into; " +
            "{ op:'edit_set', exercise_order, set_index, weight?, reps?, rpe? } — change values on an existing set (include only the fields to change); " +
            "{ op:'set_done', exercise_order, set_index, done } — mark a set done (true) or not-done (false).",
          items: { type: 'object' },
        },
      },
      required: ['ops'],
    },
  },
];

// Which tools mutate state and therefore require an explicit confirmed turn.
const WRITE_TOOLS = new Set([
  'update_plan', 'set_active_plan', 'activate_plan', 'end_active_plan',
  'save_template', 'delete_plan', 'update_coaching_profile',
  'build_session', 'modify_session', 'create_exercise',
]);

// ---- read-only handlers ----
function weeksWord(n) { return `${n} week${n === 1 ? '' : 's'}`; }

async function getTrainingHistory(userId, weeksInput) {
  const weeks = clampInt(weeksInput, 1, MAX_HISTORY_WEEKS, DEFAULT_HISTORY_WEEKS);
  const verbatimWeeks = Math.min(MAX_VERBATIM_WEEKS, weeks);
  const [activePlan, lastYmd] = await Promise.all([
    getActivePlanRow(userId),
    fetchLastTrainedDate(userId),
  ]);
  if (!lastYmd) return 'No completed workouts on record yet.';
  const win = historyWindow(weeks, lastYmd, todayYmd());
  const workouts = await fetchRecentWorkouts(userId, weeks, win.startYmd);
  let out = '';
  if (win.gap) {
    out += `NOTE: No completed workouts in the last ${weeksWord(weeks)}. Last trained ${lastYmd} (${win.daysSinceLast} days ago). Showing the ${weeksWord(weeks)} leading up to that, plus anything since.\n\n`;
  } else {
    out += `Last trained ${lastYmd}. Window starts ${win.startYmd}.\n\n`;
  }
  // Verbatim = the most recent weeks of REAL training (anchored on the last
  // trained day), not just the most recent calendar weeks.
  const { verbatim, summarized } = splitHistoryByRecency(workouts, verbatimWeeks, lastYmd);
  out += formatVerbatimHistory(verbatim, activePlan, verbatimWeeks);
  out += formatSummarizedHistory(summarized);
  out += formatVolumeByMuscleGroup(workouts, weeks);
  return out.trim();
}

// One exercise's sessions over the `weeks` weeks ending on the last day it
// was completed. Resolves the name against the client's library (aliases,
// parentheticals, plurals) and matches sets by actual exercise_id.
async function getExerciseHistory(userId, args, ctx) {
  const name = typeof args.exercise === 'string' ? args.exercise.trim() : '';
  if (!name) return err('exercise (a name) is required.');
  const weeks = clampInt(args.weeks, 1, MAX_HISTORY_WEEKS, DEFAULT_HISTORY_WEEKS);
  const row = makeNameResolver(await getLibRows(userId, ctx))(name);
  if (!row || !row.id) return err(`"${name}" isn't in the exercise library — try search_exercises for the exact name.`);
  const lastYmd = await fetchLastTrainedDate(userId, row.id);
  if (!lastYmd) return ok(`No completed sets of "${row.name}" on record.`);
  const start = new Date(lastYmd + 'T00:00:00Z');
  start.setUTCDate(start.getUTCDate() - weeks * 7);
  const startYmd = start.toISOString().slice(0, 10);
  const select = encodeURIComponent('performed_on,title,plan_id,sets!inner(set_order,exercise_order,weight,reps,rpe,done,note,prescribed_weight,prescribed_reps,duration_seconds,set_type)');
  const workouts = await sbJson(
    `/workouts?user_id=eq.${userId}&performed_on=gte.${startYmd}&performed_on=lte.${lastYmd}&sets.exercise_id=eq.${row.id}&order=performed_on.desc&select=${select}`
  );
  const daysAgo = Math.round((new Date(todayYmd() + 'T00:00:00Z') - new Date(lastYmd + 'T00:00:00Z')) / 86400000);
  let out = `${row.name} (${row.weight_mode || 'total'}) — last done ${lastYmd} (${daysAgo} days ago). Sessions in the ${weeksWord(weeks)} up to then, newest first:\n`;
  for (const w of workouts) {
    const sets = (w.sets || []).slice().sort((a, b) => (a.exercise_order - b.exercise_order) || (a.set_order - b.set_order));
    const setStrs = sets.map((s) => {
      const body = s.duration_seconds != null && s.reps == null
        ? `${s.weight != null ? s.weight + ' × ' : ''}${s.duration_seconds}s`
        : `${s.weight != null ? s.weight : '?'}×${s.reps != null ? s.reps : '?'}`;
      return body + (s.set_type === 'drop' ? ' (drop)' : '') + (s.done ? '' : ' (not completed)');
    });
    let line = `  ${w.performed_on}${w.plan_id ? '' : ' (ad-hoc)'}: ${setStrs.join(', ')}`;
    const rpes = sets.map((s) => s.rpe).filter((v) => v != null);
    if (rpes.length) line += ` | RPE ${Math.round(rpes.reduce((a, b) => a + b, 0) / rpes.length * 10) / 10}`;
    const p = sets.find((s) => s.prescribed_weight != null || s.prescribed_reps != null);
    if (p) line += ` | Prescribed: ${p.prescribed_weight != null ? p.prescribed_weight : '?'}×${p.prescribed_reps != null ? p.prescribed_reps : '?'}`;
    const notes = [...new Set(sets.map((s) => s.note).filter(Boolean))];
    if (notes.length) line += ` | Note: "${notes.join('; ')}"`;
    out += line + '\n';
  }
  return ok(out.trim());
}

async function getActivePlanRow(userId) {
  const rows = await sbJson(
    `/plans?user_id=eq.${userId}&is_active=eq.true&select=id,title,week,data,created_at&limit=1`
  );
  return rows[0] || null;
}

async function getActivePlan(userId) {
  const p = await getActivePlanRow(userId);
  if (!p) return null;
  return {
    id: p.id,
    title: p.title,
    week: p.week,
    start_date: (p.data && p.data.start_date) || null,
    data: p.data,
  };
}

async function listPlans(userId, templatesOnly) {
  let route = `/plans?user_id=eq.${userId}&select=id,title,week,is_active,is_template,template_name,created_at&order=created_at.desc`;
  if (templatesOnly) route += `&is_template=eq.true`;
  const plans = await sbJson(route);
  // Workout reference counts: one lightweight select of plan_id, tallied
  // client-side. Avoids needing a PostgREST aggregate view/RPC.
  const workouts = await sbJson(`/workouts?user_id=eq.${userId}&select=plan_id`);
  const counts = {};
  for (const w of workouts) {
    if (w && w.plan_id) counts[w.plan_id] = (counts[w.plan_id] || 0) + 1;
  }
  return plans.map((p) => ({ ...p, workout_count: counts[p.id] || 0 }));
}

async function getPlan(userId, planId) {
  if (!planId || typeof planId !== 'string') {
    return { __error: 'plan_id is required' };
  }
  const rows = await sbJson(
    `/plans?user_id=eq.${userId}&id=eq.${planId}&select=id,title,week,is_active,is_template,template_name,data&limit=1`
  );
  if (!rows.length) return { __error: `No plan with id ${planId} belongs to this client.` };
  return rows[0];
}

// ---- write handlers ----
// Each validates, performs the PostgREST write scoped to userId, pushes a
// structured entry onto ctx.actions (for the frontend confirmation card +
// refresh), and returns { ok, content }. None touches workouts/sets.

async function doUpdatePlan(userId, args, ctx) {
  const planId = args.plan_id;
  const blob = args.plan;
  if (!planId || typeof planId !== 'string') return err('plan_id is required.');
  if (!blob || typeof blob !== 'object') return err('plan (the full plan blob) is required.');
  const rows = await sbJson(`/plans?user_id=eq.${userId}&id=eq.${planId}&select=id,is_template,is_active&limit=1`);
  if (!rows.length) return err(`No plan with id ${planId} belongs to this client.`);
  const isTemplate = !!rows[0].is_template;
  const lib = await getLib(userId, ctx);
  const vErr = validatePlanStrict(blob, lib);
  if (vErr) return err('Plan validation failed: ' + vErr);
  expandSetRepeatsInPlan(blob);
  if (isTemplate) { delete blob.start_date; delete blob.week; }
  const patch = { data: blob, title: blob.title || null };
  if (!isTemplate) patch.week = blob.week || null;
  await sbWrite('PATCH', `/plans?id=eq.${planId}&user_id=eq.${userId}`, patch);
  ctx.actions.push({
    type: 'update_plan', plan_id: planId, title: blob.title || null,
    is_template: isTemplate, is_active: !!rows[0].is_active, summary: args.summary || null,
  });
  return ok(`Updated ${isTemplate ? 'template' : 'plan'} "${blob.title || planId}".`);
}

async function doSetActivePlan(userId, args, ctx) {
  const blob = args.plan;
  if (!blob || typeof blob !== 'object') return err('plan (the full plan blob) is required.');
  const lib = await getLib(userId, ctx);
  const vErr = validatePlanStrict(blob, lib);
  if (vErr) return err('Plan validation failed: ' + vErr);
  expandSetRepeatsInPlan(blob);
  const startDate = (typeof args.start_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args.start_date))
    ? args.start_date : todayYmd();
  blob.start_date = startDate;
  blob.week = sundayWeekLabel(startDate);
  await sbWrite('PATCH', `/plans?user_id=eq.${userId}&is_active=eq.true`, { is_active: false });
  const inserted = await sbWrite('POST', '/plans', {
    user_id: userId, title: blob.title || null, week: blob.week || null, data: blob, is_active: true,
  });
  const newId = Array.isArray(inserted) && inserted[0] ? inserted[0].id : null;
  ctx.actions.push({ type: 'set_active_plan', plan_id: newId, title: blob.title || null, start_date: startDate });
  return ok(`Activated new plan "${blob.title || 'Untitled'}" starting ${startDate}.`);
}

async function doActivatePlan(userId, args, ctx) {
  const planId = args.plan_id;
  if (!planId || typeof planId !== 'string') return err('plan_id is required.');
  const rows = await sbJson(`/plans?user_id=eq.${userId}&id=eq.${planId}&select=id,title,is_template&limit=1`);
  if (!rows.length) return err(`No plan with id ${planId} belongs to this client.`);
  if (rows[0].is_template) {
    return err('That id is a template, not a plan. Start it with set_active_plan (pass the template contents), not activate_plan.');
  }
  await sbWrite('PATCH', `/plans?user_id=eq.${userId}&is_active=eq.true`, { is_active: false });
  await sbWrite('PATCH', `/plans?id=eq.${planId}&user_id=eq.${userId}`, { is_active: true });
  ctx.actions.push({ type: 'activate_plan', plan_id: planId, title: rows[0].title || null });
  return ok(`Made plan "${rows[0].title || planId}" active again.`);
}

async function doEndActivePlan(userId, args, ctx) {
  const active = await sbJson(`/plans?user_id=eq.${userId}&is_active=eq.true&select=id,title&limit=1`);
  if (!active.length) return err('There is no active plan to end.');
  await sbWrite('PATCH', `/plans?user_id=eq.${userId}&is_active=eq.true`, { is_active: false });
  ctx.actions.push({ type: 'end_active_plan', plan_id: active[0].id, title: active[0].title || null });
  return ok(`Ended the active plan "${active[0].title || ''}". The client is now in a no-plan state.`);
}

async function doSaveTemplate(userId, args, ctx) {
  const src = args.plan;
  const name = typeof args.template_name === 'string' ? args.template_name.trim() : '';
  if (!src || typeof src !== 'object') return err('plan (the full plan blob) is required.');
  if (!name) return err('template_name is required.');
  const blob = JSON.parse(JSON.stringify(src));
  const lib = await getLib(userId, ctx);
  const vErr = validatePlanStrict(blob, lib);
  if (vErr) return err('Template validation failed: ' + vErr);
  expandSetRepeatsInPlan(blob);
  delete blob.start_date;
  delete blob.week;
  const inserted = await sbWrite('POST', '/plans', {
    user_id: userId, title: blob.title || name, week: null, data: blob,
    is_active: false, is_template: true, template_name: name,
  });
  const newId = Array.isArray(inserted) && inserted[0] ? inserted[0].id : null;
  ctx.actions.push({ type: 'save_template', plan_id: newId, template_name: name });
  return ok(`Saved template "${name}".`);
}

async function doDeletePlan(userId, args, ctx) {
  const planId = args.plan_id;
  const force = !!args.force;
  if (!planId || typeof planId !== 'string') return err('plan_id is required.');
  const rows = await sbJson(`/plans?user_id=eq.${userId}&id=eq.${planId}&select=id,title,is_template,is_active&limit=1`);
  if (!rows.length) return err(`No plan with id ${planId} belongs to this client.`);
  const refs = await sbJson(`/workouts?user_id=eq.${userId}&plan_id=eq.${planId}&select=id`);
  const count = Array.isArray(refs) ? refs.length : 0;
  if (count > 0 && !force) {
    return err(`"${rows[0].title || planId}" has ${count} logged workout${count === 1 ? '' : 's'} referencing it. Deletion is blocked to protect the training log. If the client is sure, confirm again with force (the workouts are preserved — only their plan_id link is cleared).`);
  }
  await sbWrite('DELETE', `/plans?id=eq.${planId}&user_id=eq.${userId}`, null);
  ctx.actions.push({ type: 'delete_plan', plan_id: planId, title: rows[0].title || null, is_template: !!rows[0].is_template, is_active: !!rows[0].is_active, forced: count > 0 });
  return ok(`Deleted ${rows[0].is_template ? 'template' : 'plan'} "${rows[0].title || planId}".`);
}

async function doUpdateCoachingProfile(userId, args, ctx) {
  const patch = args.patch;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return err('patch (an object of profile fields) is required.');
  const keys = Object.keys(patch);
  if (!keys.length) return err('patch is empty — nothing to update.');
  const bad = keys.filter((k) => !PROFILE_WRITABLE.has(k));
  if (bad.length) return err(`These profile fields can't be updated here: ${bad.join(', ')}.`);
  const rows = await sbJson(`/coaching_profile?user_id=eq.${userId}&select=data&limit=1`);
  const current = (rows[0] && rows[0].data) || {};
  const next = Object.assign({}, current, patch);  // shallow merge
  await sbWrite(
    'POST',
    '/coaching_profile?on_conflict=user_id',
    { user_id: userId, data: next, updated_at: new Date().toISOString() },
    'resolution=merge-duplicates'
  );
  ctx.actions.push({ type: 'update_coaching_profile', fields: keys });
  return ok(`Updated coaching profile: ${keys.join(', ')}.`);
}

// ---- live-session handlers (v3.9.0) ----
// These resolve + validate only; the frontend applies the emitted action
// through its own live-log write paths. No workouts/sets write happens here.

function hasSupersetEntry(exercises) {
  return Array.isArray(exercises) && exercises.some((e) => e && e.superset === true);
}

// Validate a list of exercise blobs by wrapping them in a throwaway one-day
// plan and running the strict validator (exact library names, reps/duration/
// weight rules). Expands `repeat` in place. Returns { error } or { exercises }.
function validateAndExpandExercises(exercises, lib, label) {
  if (!Array.isArray(exercises) || !exercises.length) {
    return { error: `${label}: at least one exercise is required.` };
  }
  if (hasSupersetEntry(exercises)) {
    return { error: 'Supersets can\'t be built from chat yet — list the members as separate exercises.' };
  }
  const pseudo = { title: 'Session', days: [{ name: 'Session', exercises: JSON.parse(JSON.stringify(exercises)) }] };
  const vErr = validatePlanStrict(pseudo, lib);
  if (vErr) return { error: `${label}: ${vErr}` };
  expandSetRepeatsInPlan(pseudo);
  return { exercises: pseudo.days[0].exercises };
}

async function doBuildSession(userId, args, ctx) {
  const lib = await getLib(userId, ctx);
  const res = validateAndExpandExercises(args.exercises, lib, 'build_session');
  if (res.error) return err(res.error);
  const title = (typeof args.title === 'string' && args.title.trim()) ? args.title.trim() : null;
  ctx.actions.push({ type: 'build_session', title: title, exercises: res.exercises });
  const n = res.exercises.length;
  return ok(`Ready to build a ${n}-exercise session${title ? ` "${title}"` : ''} for today. The app will create it and the client can start logging.`);
}

function isNum(v) { return typeof v === 'number' && Number.isFinite(v); }

// Validate the per-set fields allowed on add_set (all optional — an added set
// is something to log into, like the +Add Set button). Returns an error string
// or null.
function validateAddSetFields(op, label) {
  if (op.weight != null && !isNum(op.weight)) return `${label}: weight must be a number.`;
  if (op.reps_target != null && !Number.isInteger(op.reps_target)) return `${label}: reps_target must be an integer.`;
  if (op.reps_range != null && typeof op.reps_range !== 'string') return `${label}: reps_range must be a string like "8-10".`;
  if (op.duration_seconds != null && !Number.isInteger(op.duration_seconds)) return `${label}: duration_seconds must be an integer.`;
  return null;
}

async function doModifySession(userId, args, ctx) {
  const ops = args.ops;
  if (!Array.isArray(ops) || !ops.length) return err('modify_session needs a non-empty ops array.');
  const lib = await getLib(userId, ctx);
  const normalized = [];
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i] || {};
    const label = `op ${i + 1} (${op.op || 'unknown'})`;
    switch (op.op) {
      case 'add_exercise': {
        const res = validateAndExpandExercises([{ name: op.name, note: op.note, sets: op.sets }], lib, label);
        if (res.error) return err(res.error);
        const ex = res.exercises[0];
        normalized.push({ op: 'add_exercise', name: ex.name, note: ex.note || null, sets: ex.sets });
        break;
      }
      case 'add_set': {
        if (!Number.isInteger(op.exercise_order) || op.exercise_order < 0) return err(`${label}: exercise_order (a non-negative integer) is required.`);
        const vErr = validateAddSetFields(op, label);
        if (vErr) return err(vErr);
        normalized.push({
          op: 'add_set', exercise_order: op.exercise_order,
          weight: op.weight != null ? op.weight : null,
          reps_target: op.reps_target != null ? op.reps_target : null,
          reps_range: op.reps_range != null ? op.reps_range : null,
          duration_seconds: op.duration_seconds != null ? op.duration_seconds : null,
        });
        break;
      }
      case 'edit_set': {
        if (!Number.isInteger(op.exercise_order) || op.exercise_order < 0) return err(`${label}: exercise_order (a non-negative integer) is required.`);
        if (!Number.isInteger(op.set_index) || op.set_index < 0) return err(`${label}: set_index (a non-negative integer) is required.`);
        if (op.weight != null && !isNum(op.weight)) return err(`${label}: weight must be a number.`);
        if (op.reps != null && !Number.isInteger(op.reps)) return err(`${label}: reps must be an integer.`);
        if (op.rpe != null && (!Number.isInteger(op.rpe) || op.rpe < 1 || op.rpe > 10)) return err(`${label}: rpe must be an integer 1–10.`);
        if (op.weight == null && op.reps == null && op.rpe == null) return err(`${label}: nothing to change — provide weight, reps, and/or rpe.`);
        const e = { op: 'edit_set', exercise_order: op.exercise_order, set_index: op.set_index };
        if (op.weight != null) e.weight = op.weight;
        if (op.reps != null) e.reps = op.reps;
        if (op.rpe != null) e.rpe = op.rpe;
        normalized.push(e);
        break;
      }
      case 'set_done': {
        if (!Number.isInteger(op.exercise_order) || op.exercise_order < 0) return err(`${label}: exercise_order (a non-negative integer) is required.`);
        if (!Number.isInteger(op.set_index) || op.set_index < 0) return err(`${label}: set_index (a non-negative integer) is required.`);
        if (typeof op.done !== 'boolean') return err(`${label}: done must be true or false.`);
        normalized.push({ op: 'set_done', exercise_order: op.exercise_order, set_index: op.set_index, done: op.done });
        break;
      }
      default:
        return err(`${label}: unknown op "${op.op}". Allowed: add_exercise, add_set, edit_set, set_done.`);
    }
  }
  ctx.actions.push({ type: 'modify_session', ops: normalized });
  return ok(`Ready to apply ${normalized.length} change${normalized.length === 1 ? '' : 's'} to the current session.`);
}

// ---- exercise library tools (v3.10.0) ----

async function searchExercises(userId, args, ctx) {
  const tokens = normName(args.query).split(/\s+/).filter(Boolean);
  if (!tokens.length) return err('query is required.');
  const rows = await getLibRows(userId, ctx);
  const out = [];
  for (const r of rows) {
    const n = normName(r.name);
    if (!tokens.every((t) => n.includes(t))) continue;
    out.push({
      name: r.name, equipment: r.equipment || null, muscle_group: r.muscle_group || null,
      secondary_muscles: r.secondary_muscles || [], movement_pattern: r.movement_pattern || null,
      weight_mode: r.weight_mode || 'total', custom: r.user_id != null,
    });
    if (out.length >= 15) break;
  }
  return ok(JSON.stringify(out));
}

async function doCreateExercise(userId, args, ctx) {
  const vErr = validateExerciseFields(args);
  if (vErr) return err(vErr);
  const rows = await getLibRows(userId, ctx);
  const c = classifyNewExerciseName(args.name, rows, makeNameResolver(rows));
  if (c.kind === 'exact') {
    return err(`"${args.name}" already exists as "${c.row.name}" — use that name instead of creating a new exercise.`);
  }
  if (c.kind === 'similar' && args.allow_similar !== true) {
    return err(`"${args.name}" is similar to "${c.row.name}", which already exists. Offer the client that exercise; set allow_similar only if they confirmed they want a separate one.`);
  }
  const taxonomy = {
    equipment: args.equipment,
    muscle_group: args.muscle_group,
    secondary_muscles: Array.isArray(args.secondary_muscles) ? args.secondary_muscles : [],
    movement_pattern: args.movement_pattern,
    weight_mode: args.weight_mode,
  };
  let written;
  if (c.kind === 'bare') {
    written = await sbWrite('PATCH', `/exercises?id=eq.${c.row.id}&user_id=eq.${userId}`, taxonomy);
  } else {
    written = await sbWrite('POST', '/exercises', Object.assign({
      user_id: userId, name: normName(args.name), is_custom: true,
    }, taxonomy));
  }
  const row = Array.isArray(written) ? written[0] : written;
  if (!row || !row.id) return err('Saving the exercise failed — nothing was returned.');
  invalidateLib(ctx);
  ctx.actions.push({ type: 'create_exercise', exercise: row, completed: c.kind === 'bare' });
  return ok(c.kind === 'bare'
    ? `Filled in the details for "${row.name}" in the library.`
    : `Added "${row.name}" to the library. It can be used by that exact name right away.`);
}

// ---- executor ----
// Returns { ok: boolean, content: string }. `content` is what goes in the
// Anthropic tool_result block (a string); object results are JSON-encoded here
// so the caller stays agnostic. ctx = { userId, actions, confirm }.
//
// Confirm gate: a write tool may run ONLY when ctx.confirm === true (the
// frontend sets confirm:true on a turn after the client taps Confirm). Without
// it, the tool is refused with an instruction to propose + ask first. This is
// the mechanical half of the confirmation rule; the system prompt is the other.
export async function executeCoachTool(name, input, ctx) {
  const userId = ctx && ctx.userId;
  if (!userId) return err('Internal error: no authenticated user.');
  if (!ctx.actions) ctx.actions = [];
  const args = input && typeof input === 'object' ? input : {};

  if (WRITE_TOOLS.has(name) && ctx.confirm !== true) {
    return err('REFUSED: write actions require explicit client confirmation. Do NOT call this tool yet. First reply with a <proposal>…</proposal> block describing exactly what will change (plan/day/exercise, sets, loads, what it replaces) and ask the client to confirm. The app re-sends the conversation with confirmation after they tap Confirm, and the tool will then succeed.');
  }

  try {
    switch (name) {
      // read-only
      case 'get_training_history':
        return ok(await getTrainingHistory(userId, args.weeks));
      case 'get_exercise_history':
        return await getExerciseHistory(userId, args, ctx);
      case 'get_active_plan':
        return ok(JSON.stringify(await getActivePlan(userId)));
      case 'list_plans':
        return ok(JSON.stringify(await listPlans(userId, !!args.templates_only)));
      case 'search_exercises':
        return await searchExercises(userId, args, ctx);
      case 'get_plan': {
        const v = await getPlan(userId, args.plan_id);
        if (v && v.__error) return err(v.__error);
        return ok(JSON.stringify(v));
      }
      // writes (confirm-gated above)
      case 'update_plan':             return await doUpdatePlan(userId, args, ctx);
      case 'set_active_plan':         return await doSetActivePlan(userId, args, ctx);
      case 'activate_plan':           return await doActivatePlan(userId, args, ctx);
      case 'end_active_plan':         return await doEndActivePlan(userId, args, ctx);
      case 'save_template':           return await doSaveTemplate(userId, args, ctx);
      case 'delete_plan':             return await doDeletePlan(userId, args, ctx);
      case 'update_coaching_profile': return await doUpdateCoachingProfile(userId, args, ctx);
      case 'build_session':           return await doBuildSession(userId, args, ctx);
      case 'modify_session':          return await doModifySession(userId, args, ctx);
      case 'create_exercise':         return await doCreateExercise(userId, args, ctx);
      default:
        return err(`Unknown tool: ${name}`);
    }
  } catch (e) {
    return err((e && e.message) || 'Tool execution failed.');
  }
}

// Exported for tests.
export { WRITE_TOOLS };
