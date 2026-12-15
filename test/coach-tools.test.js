// test/coach-tools.test.js — plain-node tests (no framework) for the coach
// write/validate layer. Run: `npm test` (or `node test/coach-tools.test.js`).
//
// Exercises the strict plan validator + the tool handlers against a MOCKED
// Supabase fetch — no live DB, no network. Asserts the guarantees the feature
// depends on: unknown-name/superset-rest rejection, repeat expansion, the
// confirm gate on every write tool, delete refusing referenced plans, and the
// happy-path writes (PATCH/POST + repeat expansion + action records).

import assert from 'node:assert';
import { validatePlanStrict, makeLib, expandSetRepeatsInPlan } from '../api/_plan-validate.js';

process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://mock.local';
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'mock-key';

// Import AFTER env is set (the module reads process.env at call time anyway).
const { executeCoachTool, COACH_TOOLS, WRITE_TOOLS } = await import('../api/_coach-tools.js');

// ---- tiny harness ----
let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ✓', name);
  } catch (err) {
    failed++;
    console.log('  ✗', name);
    console.log('      ' + (err && err.message));
  }
}
function section(title) { console.log('\n' + title); }

// ---- shared fixtures ----
const LIB_ROWS = [
  { name: 'Dumbbell Bench Press', muscle_group: 'chest', movement_pattern: 'horizontal press', weight_mode: 'per_side', secondary_muscles: ['triceps', 'shoulders'] },
  { name: 'Lateral Raise', muscle_group: 'shoulders', movement_pattern: 'isolation', weight_mode: 'per_side', secondary_muscles: [] },
  { name: 'Face Pull', muscle_group: 'shoulders', movement_pattern: 'isolation', weight_mode: 'total', secondary_muscles: ['traps'] },
  { name: 'Plank', muscle_group: 'core', movement_pattern: 'isometric', weight_mode: 'none', secondary_muscles: [] },
];
const LIB = makeLib(LIB_ROWS);

const GOOD_PLAN = {
  title: 'Upper', days: [{
    name: 'Day 1', exercises: [
      { name: 'Dumbbell Bench Press', rest: 120, sets: [{ weight: 70, reps_target: 10, reps_range: '8-10', repeat: 3 }] },
      { superset: true, rest: 60, exercises: [
        { name: 'Lateral Raise', sets: [{ weight: 20, reps_target: 12 }] },
        { name: 'Face Pull', sets: [{ weight: 40, reps_target: 15 }] },
      ] },
      { name: 'Plank', rest: 60, sets: [{ duration_seconds: 45, repeat: 3 }] },
    ],
  }],
};
const clone = (o) => JSON.parse(JSON.stringify(o));

// Mocked PostgREST. Returns a fetch fn + a `writes` log. `state` seeds reads.
// Routing uses tokens specific enough not to collide (e.g. "&id=eq." vs the
// "user_id=eq." that every URL carries).
function mockSupabase(state) {
  state = state || {};
  const writes = [];
  const today = new Date().toISOString().slice(0, 10);
  const fetchFn = async (url, init) => {
    const u = String(url);
    const method = (init && init.method) || 'GET';
    if (method !== 'GET') {
      const body = init && init.body ? JSON.parse(init.body) : null;
      writes.push({ method, url: u, body });
      // Exercise writes echo a representation and persist into state so a
      // later read in the same turn sees the new/completed row.
      if (u.includes('/exercises')) {
        state.exerciseRows = state.exerciseRows || LIB_ROWS.slice();
        let row;
        if (method === 'POST') { row = Object.assign({ id: 'NEW_EX' }, body); state.exerciseRows = state.exerciseRows.concat([row]); }
        else { const id = (u.match(/id=eq\.([^&]+)/) || [])[1]; row = state.exerciseRows.find((r) => r.id === id); Object.assign(row, body); }
        return { ok: true, status: 200, text: async () => JSON.stringify([row]) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify([{ id: 'NEW_ID' }]) };
    }
    let data = [];
    if (state.urls) state.urls.push(u);
    if (u.includes('/exercises?')) data = state.exerciseRows || LIB_ROWS;
    else if (u.includes('/workouts?') && u.includes('sets!inner(id)')) {
      const ex = (u.match(/sets\.exercise_id=eq\.([^&]+)/) || [])[1];
      const d = ex ? (state.lastTrainedByEx || {})[ex] : state.lastTrained;
      data = d ? [{ performed_on: d, sets: [{ id: 's' }] }] : [];
    }
    else if (u.includes('/workouts?') && u.includes('sets.exercise_id=eq.')) data = state.exerciseWorkouts || [];
    else if (u.includes('/plans?') && u.includes('is_active=eq.true')) data = state.activePlan || [];
    else if (u.includes('/plans?') && u.includes('&id=eq.')) data = state.planById || [];
    else if (u.includes('/plans?')) data = state.planList || [];
    else if (u.includes('/workouts?') && u.includes('select=plan_id')) data = state.workoutsByPlan || [];
    else if (u.includes('/workouts?') && u.includes('plan_id=eq.')) data = state.planRefs || [];
    else if (u.includes('/workouts?')) data = state.workouts || [];
    else if (u.includes('/coaching_profile?')) data = state.profile || [];
    else data = [];
    return { ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) };
  };
  return { fetchFn, writes, today };
}
function withFetch(mock, fn) {
  globalThis.fetch = mock.fetchFn;
  return fn();
}

// ============================= tests =============================
section('validatePlanStrict');
await test('rejects an unknown exercise name', () => {
  const p = { title: 'P', days: [{ name: 'D', exercises: [{ name: 'Bogus Machine', sets: [{ weight: 50, reps_target: 10 }] }] }] };
  assert.match(validatePlanStrict(p, LIB) || '', /not in the exercise library/);
});
await test('rejects a superset member carrying its own rest', () => {
  const p = { title: 'P', days: [{ name: 'D', exercises: [{ superset: true, rest: 60, exercises: [
    { name: 'Dumbbell Bench Press', sets: [{ weight: 70, reps_target: 10 }] },
    { name: 'Face Pull', rest: 30, sets: [{ weight: 40, reps_target: 12 }] },
  ] }] }] };
  assert.match(validatePlanStrict(p, LIB) || '', /may not carry their own rest/);
});
await test('rejects a timed exercise set without duration_seconds', () => {
  const p = { title: 'P', days: [{ name: 'D', exercises: [{ name: 'Plank', sets: [{ reps_target: 10 }] }] }] };
  assert.match(validatePlanStrict(p, LIB) || '', /duration_seconds/);
});
await test('rejects nonzero weight on a weight_mode=none exercise', () => {
  const p = { title: 'P', days: [{ name: 'D', exercises: [{ name: 'Plank', sets: [{ duration_seconds: 45, weight: 25 }] }] }] };
  assert.match(validatePlanStrict(p, LIB) || '', /no-load/);
});
await test('rejects a non-integer rest on a regular exercise', () => {
  const p = { title: 'P', days: [{ name: 'D', exercises: [{ name: 'Lateral Raise', rest: '90s', sets: [{ weight: 20, reps_target: 12 }] }] }] };
  assert.match(validatePlanStrict(p, LIB) || '', /rest must be an integer/);
});
await test('accepts a valid plan', () => {
  assert.strictEqual(validatePlanStrict(clone(GOOD_PLAN), LIB), null);
});

section('expandSetRepeatsInPlan');
await test('expands repeat:3 into 3 sets and strips repeat', () => {
  const p = clone(GOOD_PLAN);
  expandSetRepeatsInPlan(p);
  assert.strictEqual(p.days[0].exercises[0].sets.length, 3);
  assert.ok(!('repeat' in p.days[0].exercises[0].sets[0]));
});
await test('expands timed repeat and leaves superset members intact', () => {
  const p = clone(GOOD_PLAN);
  expandSetRepeatsInPlan(p);
  assert.strictEqual(p.days[0].exercises[2].sets.length, 3);        // Plank repeat:3
  assert.strictEqual(p.days[0].exercises[1].exercises[0].sets.length, 1); // Lateral Raise, no repeat
});

section('confirm gate');
for (const name of [...WRITE_TOOLS]) {
  await test(`${name} is refused without confirm`, async () => {
    await withFetch(mockSupabase({}), async () => {
      const r = await executeCoachTool(name, {}, { userId: 'u1', actions: [], confirm: false });
      assert.strictEqual(r.ok, false);
      assert.match(r.content, /REFUSED/);
    });
  });
}
await test('COACH_TOOLS exposes all 6 read + 10 write tools', () => {
  assert.strictEqual(COACH_TOOLS.length, 16);
  assert.ok(!WRITE_TOOLS.has('get_exercise_history'));
  assert.ok(WRITE_TOOLS.has('create_exercise'));
  assert.ok(!WRITE_TOOLS.has('search_exercises'));
});

section('read tools');
await test('get_active_plan returns {id,title,week,start_date,data}', async () => {
  const m = mockSupabase({ activePlan: [{ id: 'act1', title: 'Upper/Lower', week: 'W5', data: { start_date: '2026-10-05', days: [] } }] });
  await withFetch(m, async () => {
    const r = await executeCoachTool('get_active_plan', {}, { userId: 'u1', actions: [] });
    const v = JSON.parse(r.content);
    assert.strictEqual(v.id, 'act1');
    assert.strictEqual(v.start_date, '2026-10-05');
  });
});
await test('list_plans tallies workout_count per plan', async () => {
  const m = mockSupabase({
    planList: [{ id: 'act1', title: 'A', is_active: true, is_template: false }, { id: 'p2', title: 'B', is_active: false, is_template: true }],
    workoutsByPlan: [{ plan_id: 'act1' }, { plan_id: 'act1' }, { plan_id: 'p2' }, { plan_id: null }],
  });
  await withFetch(m, async () => {
    const r = await executeCoachTool('list_plans', {}, { userId: 'u1', actions: [] });
    const v = JSON.parse(r.content);
    assert.strictEqual(v.find((p) => p.id === 'act1').workout_count, 2);
    assert.strictEqual(v.find((p) => p.id === 'p2').workout_count, 1);
  });
});
await test('get_plan with no id errors cleanly', async () => {
  await withFetch(mockSupabase({}), async () => {
    const r = await executeCoachTool('get_plan', {}, { userId: 'u1', actions: [] });
    assert.strictEqual(r.ok, false);
    assert.match(r.content, /plan_id is required/);
  });
});

section('update_plan');
await test('writes PATCH + expands repeat + records action (on confirm)', async () => {
  const m = mockSupabase({ planById: [{ id: 'p1', is_template: false, is_active: true }] });
  await withFetch(m, async () => {
    const actions = [];
    const r = await executeCoachTool('update_plan', { plan_id: 'p1', plan: clone(GOOD_PLAN), summary: 'bumped bench' }, { userId: 'u1', actions, confirm: true });
    assert.strictEqual(r.ok, true);
    const patch = m.writes.find((w) => w.method === 'PATCH' && w.url.includes('id=eq.p1'));
    assert.ok(patch, 'expected a PATCH to the plan row');
    assert.strictEqual(patch.body.data.days[0].exercises[0].sets.length, 3); // repeat expanded before write
    assert.strictEqual(actions[0].type, 'update_plan');
    assert.strictEqual(actions[0].summary, 'bumped bench');
  });
});
await test('rejects an unknown name even with confirm, and writes nothing', async () => {
  const m = mockSupabase({ planById: [{ id: 'p1', is_template: false, is_active: true }] });
  await withFetch(m, async () => {
    const bad = { title: 'X', days: [{ name: 'D', exercises: [{ name: 'Nope', sets: [{ reps_target: 5 }] }] }] };
    const r = await executeCoachTool('update_plan', { plan_id: 'p1', plan: bad }, { userId: 'u1', actions: [], confirm: true });
    assert.strictEqual(r.ok, false);
    assert.match(r.content, /not in the exercise library/);
    assert.strictEqual(m.writes.length, 0);
  });
});
await test('strips start_date/week when the target is a template', async () => {
  const m = mockSupabase({ planById: [{ id: 't1', is_template: true, is_active: false }] });
  await withFetch(m, async () => {
    const blob = clone(GOOD_PLAN); blob.start_date = '2026-10-05'; blob.week = 'W5';
    const r = await executeCoachTool('update_plan', { plan_id: 't1', plan: blob }, { userId: 'u1', actions: [], confirm: true });
    assert.strictEqual(r.ok, true);
    const patch = m.writes.find((w) => w.method === 'PATCH');
    assert.ok(!('start_date' in patch.body.data), 'start_date should be stripped for a template');
    assert.ok(!('week' in patch.body.data), 'week should be stripped for a template');
  });
});

section('delete_plan');
await test('refuses a referenced plan without force (no write)', async () => {
  const m = mockSupabase({ planById: [{ id: 'p1', title: 'Old', is_template: false, is_active: false }], planRefs: [{ id: 'w1' }, { id: 'w2' }] });
  await withFetch(m, async () => {
    const r = await executeCoachTool('delete_plan', { plan_id: 'p1' }, { userId: 'u1', actions: [], confirm: true });
    assert.strictEqual(r.ok, false);
    assert.match(r.content, /2 logged workouts/);
    assert.strictEqual(m.writes.length, 0);
  });
});
await test('deletes a referenced plan WITH force (log preserved by FK)', async () => {
  const m = mockSupabase({ planById: [{ id: 'p1', title: 'Old', is_template: false, is_active: false }], planRefs: [{ id: 'w1' }] });
  await withFetch(m, async () => {
    const r = await executeCoachTool('delete_plan', { plan_id: 'p1', force: true }, { userId: 'u1', actions: [], confirm: true });
    assert.strictEqual(r.ok, true);
    assert.ok(m.writes.some((w) => w.method === 'DELETE'));
  });
});
await test('deletes an unreferenced template directly', async () => {
  const m = mockSupabase({ planById: [{ id: 't1', title: 'Tmpl', is_template: true, is_active: false }], planRefs: [] });
  await withFetch(m, async () => {
    const actions = [];
    const r = await executeCoachTool('delete_plan', { plan_id: 't1' }, { userId: 'u1', actions, confirm: true });
    assert.strictEqual(r.ok, true);
    assert.ok(m.writes.some((w) => w.method === 'DELETE'));
    assert.strictEqual(actions[0].type, 'delete_plan');
  });
});

section('set_active_plan');
await test('flips previous active (PATCH) + inserts new (POST) + stamps start_date/week', async () => {
  const m = mockSupabase({});
  await withFetch(m, async () => {
    const r = await executeCoachTool('set_active_plan', { plan: clone(GOOD_PLAN), start_date: '2026-10-11' }, { userId: 'u1', actions: [], confirm: true });
    assert.strictEqual(r.ok, true);
    assert.ok(m.writes.some((w) => w.method === 'PATCH'));
    const post = m.writes.find((w) => w.method === 'POST');
    assert.ok(post, 'expected an insert');
    assert.strictEqual(post.body.data.start_date, '2026-10-11');
    assert.match(post.body.week, /–/); // en-dash week label
  });
});

section('update_coaching_profile');
await test('shallow-merges the patch over existing data', async () => {
  const m = mockSupabase({ profile: [{ data: { phase: 'accumulation', weight_lbs: 170 } }] });
  await withFetch(m, async () => {
    const r = await executeCoachTool('update_coaching_profile', { patch: { phase: 'cut', coaching_rules: 'be meaner' } }, { userId: 'u1', actions: [], confirm: true });
    assert.strictEqual(r.ok, true);
    const up = m.writes.find((w) => w.method === 'POST');
    assert.strictEqual(up.body.data.phase, 'cut');
    assert.strictEqual(up.body.data.weight_lbs, 170);        // preserved
    assert.strictEqual(up.body.data.coaching_rules, 'be meaner');
  });
});
await test('rejects a disallowed profile field', async () => {
  await withFetch(mockSupabase({}), async () => {
    const r = await executeCoachTool('update_coaching_profile', { patch: { bogus: 1 } }, { userId: 'u1', actions: [], confirm: true });
    assert.strictEqual(r.ok, false);
    assert.match(r.content, /bogus/);
  });
});

section('build_session');
await test('emits a build_session action with expanded sets (no DB write)', async () => {
  const m = mockSupabase({});
  await withFetch(m, async () => {
    const actions = [];
    const r = await executeCoachTool('build_session', {
      title: 'Push (coach)',
      exercises: [
        { name: 'Dumbbell Bench Press', sets: [{ weight: 70, reps_target: 10, repeat: 3 }] },
        { name: 'Plank', sets: [{ duration_seconds: 45 }] },
      ],
    }, { userId: 'u1', actions, confirm: true });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(actions[0].type, 'build_session');
    assert.strictEqual(actions[0].title, 'Push (coach)');
    assert.strictEqual(actions[0].exercises[0].sets.length, 3);      // repeat expanded
    assert.ok(!m.writes.some((w) => /\/(sets|workouts)\b/.test(w.url)), 'must not write sets/workouts');
  });
});
await test('rejects an unknown exercise name', async () => {
  await withFetch(mockSupabase({}), async () => {
    const r = await executeCoachTool('build_session', { exercises: [{ name: 'Bogus', sets: [{ reps_target: 5 }] }] }, { userId: 'u1', actions: [], confirm: true });
    assert.strictEqual(r.ok, false);
    assert.match(r.content, /not in the exercise library/);
  });
});
await test('rejects a superset block', async () => {
  await withFetch(mockSupabase({}), async () => {
    const r = await executeCoachTool('build_session', { exercises: [{ superset: true, rest: 60, exercises: [] }] }, { userId: 'u1', actions: [], confirm: true });
    assert.strictEqual(r.ok, false);
    assert.match(r.content, /Supersets/);
  });
});
await test('rejects an empty exercises list', async () => {
  await withFetch(mockSupabase({}), async () => {
    const r = await executeCoachTool('build_session', { exercises: [] }, { userId: 'u1', actions: [], confirm: true });
    assert.strictEqual(r.ok, false);
  });
});

section('modify_session');
await test('normalizes a mix of ops and emits a modify_session action', async () => {
  const m = mockSupabase({});
  await withFetch(m, async () => {
    const actions = [];
    const r = await executeCoachTool('modify_session', {
      ops: [
        { op: 'add_exercise', name: 'Lateral Raise', sets: [{ weight: 20, reps_target: 12, repeat: 2 }] },
        { op: 'add_set', exercise_order: 0 },
        { op: 'edit_set', exercise_order: 1, set_index: 2, weight: 185 },
        { op: 'set_done', exercise_order: 1, set_index: 0, done: true },
      ],
    }, { userId: 'u1', actions, confirm: true });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(actions[0].type, 'modify_session');
    assert.strictEqual(actions[0].ops.length, 4);
    assert.strictEqual(actions[0].ops[0].sets.length, 2);           // add_exercise repeat expanded
    assert.strictEqual(actions[0].ops[2].weight, 185);
    assert.strictEqual(actions[0].ops[3].done, true);
    assert.ok(!m.writes.some((w) => /\/(sets|workouts)\b/.test(w.url)), 'must not write sets/workouts');
  });
});
await test('edit_set with no fields is rejected', async () => {
  await withFetch(mockSupabase({}), async () => {
    const r = await executeCoachTool('modify_session', { ops: [{ op: 'edit_set', exercise_order: 0, set_index: 0 }] }, { userId: 'u1', actions: [], confirm: true });
    assert.strictEqual(r.ok, false);
    assert.match(r.content, /nothing to change/);
  });
});
await test('set_done requires a boolean done', async () => {
  await withFetch(mockSupabase({}), async () => {
    const r = await executeCoachTool('modify_session', { ops: [{ op: 'set_done', exercise_order: 0, set_index: 0 }] }, { userId: 'u1', actions: [], confirm: true });
    assert.strictEqual(r.ok, false);
    assert.match(r.content, /done must be true or false/);
  });
});
await test('rpe out of range is rejected', async () => {
  await withFetch(mockSupabase({}), async () => {
    const r = await executeCoachTool('modify_session', { ops: [{ op: 'edit_set', exercise_order: 0, set_index: 0, rpe: 12 }] }, { userId: 'u1', actions: [], confirm: true });
    assert.strictEqual(r.ok, false);
    assert.match(r.content, /rpe must be an integer/);
  });
});
await test('an unknown op is rejected', async () => {
  await withFetch(mockSupabase({}), async () => {
    const r = await executeCoachTool('modify_session', { ops: [{ op: 'delete_everything' }] }, { userId: 'u1', actions: [], confirm: true });
    assert.strictEqual(r.ok, false);
    assert.match(r.content, /unknown op/);
  });
});

section('create_exercise');
const NEW_EX = {
  name: 'Landmine Press', equipment: 'barbell', muscle_group: 'shoulders',
  secondary_muscles: ['triceps', 'chest'], movement_pattern: 'vertical press', weight_mode: 'total',
};
const confirmCtx = () => ({ userId: 'u1', actions: [], confirm: true });
await test('invalid muscle_group → error listing allowed values, no writes', async () => {
  const m = mockSupabase({});
  await withFetch(m, async () => {
    const r = await executeCoachTool('create_exercise', { ...NEW_EX, muscle_group: 'delts' }, confirmCtx());
    assert.strictEqual(r.ok, false);
    assert.match(r.content, /muscle_group must be one of: chest/);
    assert.strictEqual(m.writes.length, 0);
  });
});
await test('secondary includes primary → error, no writes', async () => {
  const m = mockSupabase({});
  await withFetch(m, async () => {
    const r = await executeCoachTool('create_exercise', { ...NEW_EX, secondary_muscles: ['shoulders'] }, confirmCtx());
    assert.strictEqual(r.ok, false);
    assert.match(r.content, /secondary/);
    assert.strictEqual(m.writes.length, 0);
  });
});
await test('exact existing name → already exists, no writes', async () => {
  const m = mockSupabase({});
  await withFetch(m, async () => {
    const r = await executeCoachTool('create_exercise', { ...NEW_EX, name: 'Face Pull', muscle_group: 'shoulders', secondary_muscles: [] }, confirmCtx());
    assert.strictEqual(r.ok, false);
    assert.match(r.content, /already exists as "Face Pull"/);
    assert.strictEqual(m.writes.length, 0);
  });
});
await test('similar name → refused unless allow_similar', async () => {
  const m = mockSupabase({});
  await withFetch(m, async () => {
    const args = { ...NEW_EX, name: 'face pulls', secondary_muscles: [] };
    const r = await executeCoachTool('create_exercise', args, confirmCtx());
    assert.strictEqual(r.ok, false);
    assert.match(r.content, /similar to "Face Pull"/);
    assert.strictEqual(m.writes.length, 0);
    const r2 = await executeCoachTool('create_exercise', { ...args, allow_similar: true }, confirmCtx());
    assert.strictEqual(r2.ok, true, r2.content);
    assert.strictEqual(m.writes.filter((w) => w.method === 'POST').length, 1);
  });
});
await test('new name → POST normalized custom row + create_exercise action', async () => {
  const m = mockSupabase({});
  await withFetch(m, async () => {
    const ctx = confirmCtx();
    const r = await executeCoachTool('create_exercise', NEW_EX, ctx);
    assert.strictEqual(r.ok, true, r.content);
    const post = m.writes.find((w) => w.method === 'POST' && w.url.includes('/exercises'));
    assert.ok(post, 'expected a POST to /exercises');
    assert.strictEqual(post.body.name, 'landmine press');
    assert.strictEqual(post.body.user_id, 'u1');
    assert.strictEqual(post.body.is_custom, true);
    assert.deepStrictEqual(post.body.secondary_muscles, ['triceps', 'chest']);
    assert.strictEqual(ctx.actions[0].type, 'create_exercise');
    assert.strictEqual(ctx.actions[0].exercise.name, 'landmine press');
    assert.strictEqual(ctx.actions[0].completed, false);
  });
});
await test('bare custom row with the same name → PATCH completes it, no POST', async () => {
  const bare = { id: 'B1', user_id: 'u1', name: 'sissy squat', equipment: null, muscle_group: null, movement_pattern: null, weight_mode: 'total', secondary_muscles: [] };
  const m = mockSupabase({ exerciseRows: LIB_ROWS.concat([bare]) });
  await withFetch(m, async () => {
    const ctx = confirmCtx();
    const r = await executeCoachTool('create_exercise', { name: 'Sissy Squat', equipment: 'bodyweight', muscle_group: 'quads', movement_pattern: 'squat', weight_mode: 'bodyweight' }, ctx);
    assert.strictEqual(r.ok, true, r.content);
    assert.ok(m.writes.some((w) => w.method === 'PATCH' && w.url.includes('id=eq.B1') && w.url.includes('user_id=eq.u1')));
    assert.ok(!m.writes.some((w) => w.method === 'POST'));
    assert.strictEqual(ctx.actions[0].completed, true);
  });
});
await test('create then build_session with it in the same confirmed turn resolves', async () => {
  const m = mockSupabase({});
  await withFetch(m, async () => {
    const ctx = confirmCtx();
    const pre = await executeCoachTool('build_session', { exercises: [{ name: 'Face Pull', sets: [{ reps_target: 12 }] }] }, ctx); // warms ctx._lib
    assert.strictEqual(pre.ok, true, pre.content);
    const c = await executeCoachTool('create_exercise', NEW_EX, ctx);
    assert.strictEqual(c.ok, true, c.content);
    const b = await executeCoachTool('build_session', { exercises: [{ name: 'landmine press', sets: [{ reps_target: 8 }] }] }, ctx);
    assert.strictEqual(b.ok, true, b.content);
  });
});

section('search_exercises');
await test('returns token matches with taxonomy, capped at 15', async () => {
  await withFetch(mockSupabase({}), async () => {
    const r = await executeCoachTool('search_exercises', { query: 'press' }, { userId: 'u1', actions: [] });
    assert.strictEqual(r.ok, true);
    const v = JSON.parse(r.content);
    assert.ok(Array.isArray(v) && v.length >= 1 && v.length <= 15);
    const hit = v.find((x) => x.name === 'Dumbbell Bench Press');
    assert.ok(hit);
    assert.strictEqual(hit.muscle_group, 'chest');
    assert.strictEqual(hit.custom, false);
  });
});
await test('multi-token query requires every token', async () => {
  await withFetch(mockSupabase({}), async () => {
    const v = JSON.parse((await executeCoachTool('search_exercises', { query: 'bench dumbbell' }, { userId: 'u1', actions: [] })).content);
    assert.deepStrictEqual(v.map((x) => x.name), ['Dumbbell Bench Press']);
    const none = JSON.parse((await executeCoachTool('search_exercises', { query: 'bench cable' }, { userId: 'u1', actions: [] })).content);
    assert.strictEqual(none.length, 0);
  });
});
await test('empty query → error', async () => {
  await withFetch(mockSupabase({}), async () => {
    const r = await executeCoachTool('search_exercises', { query: '  ' }, { userId: 'u1', actions: [] });
    assert.strictEqual(r.ok, false);
  });
});

// ======================= history anchoring =======================
const { historyWindow } = await import('../api/_history.js');
section('historyWindow (last-trained anchoring)');
await test('regular training: window = usual today-anchored window, no gap', () => {
  // 2026-12-15 is a Tuesday → this Sunday 12-13; 6 weeks back = 11-01.
  const w = historyWindow(6, '2026-12-14', '2026-12-15');
  assert.strictEqual(w.startYmd, '2026-11-01');
  assert.strictEqual(w.gap, false);
  assert.strictEqual(w.daysSinceLast, 1);
});
await test('after a 10-week break: window reaches 6 weeks before the last workout', () => {
  // last trained Thu 2026-10-01 → its Sunday 09-27; 6 weeks back = 08-16.
  const w = historyWindow(6, '2026-10-01', '2026-12-15');
  assert.strictEqual(w.startYmd, '2026-08-16');
  assert.strictEqual(w.gap, true);
  assert.strictEqual(w.daysSinceLast, 75);
});
await test('no workouts at all → today-anchored window, no last date', () => {
  const w = historyWindow(6, null, '2026-12-15');
  assert.strictEqual(w.lastYmd, null);
  assert.strictEqual(w.startYmd, '2026-11-01');
});

section('get_training_history');
await test('after a break: fetches back from the last trained day and says so', async () => {
  const state = {
    urls: [], lastTrained: '2026-09-10',
    workouts: [{ performed_on: '2026-09-10', plan_id: null, title: 'Push', sets: [
      { exercise_order: 0, set_order: 0, weight: 70, reps: 10, done: true, exercises: { name: 'Dumbbell Bench Press', weight_mode: 'per_side', muscle_group: 'chest', secondary_muscles: [] } },
    ] }],
  };
  await withFetch(mockSupabase(state), async () => {
    const r = await executeCoachTool('get_training_history', { weeks: 6 }, { userId: 'u1', actions: [] });
    assert.strictEqual(r.ok, true);
    assert.match(r.content, /No completed workouts in the last 6 weeks\. Last trained 2026-09-10/);
    // The Sep 10 session is the most recent real training → shown verbatim.
    assert.match(r.content, /RECENT PERFORMANCE[\s\S]*Dumbbell Bench Press \(per_side\): 70×10/);
    const wq = state.urls.find((u) => u.includes('performed_on=gte.'));
    const start = wq.match(/performed_on=gte\.([0-9-]+)/)[1];
    assert.ok(start <= '2026-07-30', 'window must reach 6 weeks before 2026-09-10, got ' + start);
  });
});
await test('no completed workouts ever → plain message', async () => {
  await withFetch(mockSupabase({}), async () => {
    const r = await executeCoachTool('get_training_history', {}, { userId: 'u1', actions: [] });
    assert.match(r.content, /No completed workouts on record/);
  });
});

section('get_exercise_history');
const EX_ROWS = LIB_ROWS.map((r, i) => Object.assign({ id: 'E' + i }, r));
await test('window ends on the last day the exercise was done, resolves aliases', async () => {
  const state = {
    urls: [], exerciseRows: EX_ROWS, lastTrainedByEx: { E0: '2026-08-20' },
    exerciseWorkouts: [{ performed_on: '2026-08-20', plan_id: 'P1', sets: [
      { exercise_order: 2, set_order: 1, weight: 75, reps: 8, rpe: 9, done: true, prescribed_weight: 75, prescribed_reps: 8 },
      { exercise_order: 2, set_order: 0, weight: 75, reps: 9, rpe: 8, done: true, prescribed_weight: 75, prescribed_reps: 8 },
      { exercise_order: 2, set_order: 2, weight: 75, reps: null, done: false },
    ] }],
  };
  await withFetch(mockSupabase(state), async () => {
    const r = await executeCoachTool('get_exercise_history', { exercise: 'dumbbell bench press' }, { userId: 'u1', actions: [] });
    assert.strictEqual(r.ok, true, r.content);
    assert.match(r.content, /last done 2026-08-20/);
    assert.match(r.content, /2026-08-20: 75×9, 75×8, 75×\? \(not completed\) \| RPE 8\.5 \| Prescribed: 75×8/);
    const q = state.urls.find((u) => u.includes('sets.exercise_id=eq.E0') && u.includes('performed_on=lte.'));
    assert.ok(q.includes('performed_on=lte.2026-08-20') && q.includes('performed_on=gte.2026-07-09'), q);
  });
});
await test('unknown exercise → error; never-done → plain message', async () => {
  await withFetch(mockSupabase({ exerciseRows: EX_ROWS }), async () => {
    const bad = await executeCoachTool('get_exercise_history', { exercise: 'Zercher Squat' }, { userId: 'u1', actions: [] });
    assert.strictEqual(bad.ok, false);
    const none = await executeCoachTool('get_exercise_history', { exercise: 'Face Pull' }, { userId: 'u1', actions: [] });
    assert.match(none.content, /No completed sets of "Face Pull"/);
  });
});

// ============================= summary =============================
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
