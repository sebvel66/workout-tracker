// test/session-persistence-client.test.js — loads the real client scripts
// (resolver.js, exercise-rules.js, data.js) into a node:vm context with a fake
// in-memory Supabase client and checks that exercises/sets ADDED to today's
// session are written to the DB right away (done=false), so they survive the
// app being closed: hydrate() rebuilds today's state from DB rows only.
// Also covers the coach pre-filling suggested weight AND reps.

import assert from 'node:assert';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✓', name); }
  catch (err) { failed++; console.log('  ✗', name); console.log('      ' + (err && err.stack || err)); }
}

function makeFakeSb(db) {
  let nextId = 1;
  function from(table) {
    const q = { table, op: 'select', filters: [], payload: null, single: false };
    const b = {
      select() { return b; },
      insert(p) { q.op = 'insert'; q.payload = p; return b; },
      update(p) { q.op = 'update'; q.payload = p; return b; },
      delete() { q.op = 'delete'; return b; },
      eq(col, val) { q.filters.push([col, val]); return b; },
      in(col, vals) { q.filters.push([col, vals, 'in']); return b; },
      order() { return b; },
      maybeSingle() { q.single = true; return b; },
      single() { q.single = true; return b; },
      then(resolve, reject) { try { resolve(run(q)); } catch (e) { reject(e); } },
    };
    return b;
  }
  const match = (row, filters) => filters.every(([c, v, k]) => (k === 'in' ? v.includes(row[c]) : row[c] === v));
  function run(q) {
    const rows = db[q.table] || (db[q.table] = []);
    if (q.op === 'insert') {
      const r = Object.assign({ id: q.table[0].toUpperCase() + nextId++ }, JSON.parse(JSON.stringify(q.payload)));
      rows.push(r);
      return { data: q.single ? r : [r], error: null };
    }
    const hits = rows.filter((r) => match(r, q.filters));
    if (q.op === 'update') { hits.forEach((r) => Object.assign(r, JSON.parse(JSON.stringify(q.payload)))); return { data: hits, error: null }; }
    if (q.op === 'delete') { db[q.table] = rows.filter((r) => !hits.includes(r)); return { data: null, error: null }; }
    const out = JSON.parse(JSON.stringify(hits));
    return { data: q.single ? out[0] || null : out, error: null };
  }
  return { from, auth: {}, channel() { return { on() { return this; }, subscribe() {} }; } };
}

const LIB = () => ([
  { id: 'S1', user_id: null, name: 'dumbbell bench press', equipment: 'dumbbell', muscle_group: 'chest', movement_pattern: 'horizontal press', weight_mode: 'per_side', secondary_muscles: [] },
  { id: 'S2', user_id: null, name: 'lateral raise', equipment: 'dumbbell', muscle_group: 'shoulders', movement_pattern: 'isolation', weight_mode: 'per_side', secondary_muscles: [] },
  { id: 'S3', user_id: null, name: 'squat', equipment: 'barbell', muscle_group: 'quads', movement_pattern: 'squat', weight_mode: 'total', secondary_muscles: [] },
]);
const PLAN = { title: 'Legs', start_date: '2026-12-13', days: [{ name: 'Day 1', exercises: [{ name: 'Squat', sets: [{ weight: 225, reps_target: 5 }] }] }] };

async function fresh(opts) {
  opts = opts || {};
  const db = { exercises: LIB(), workouts: [], sets: [] };
  const sb = makeFakeSb(db);
  const ctx = {
    console,
    window: { supabase: { createClient: () => sb }, addEventListener() {} },
    document: { addEventListener() {}, getElementById() { return null; } },
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    showToast() {}, buildDay() {}, buildTabs() {}, refreshCoachForNewSession() {},
    stopTimerTick() {}, startTimerTick() {}, invalidateHistoryCache() {},
    promptResumeIfEnded(fn) { fn(); },
    confirmCalls: 0,
    setTimeout, clearTimeout,
  };
  ctx.confirm = () => { ctx.confirmCalls++; return true; };
  vm.createContext(ctx);
  for (const f of ['js/resolver.js', 'js/exercise-rules.js', 'js/data.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, f), 'utf8'), ctx, { filename: f });
  }
  const run = (code) => vm.runInContext(code, ctx);
  run('userId = "u1"; hydratedForUser = "u1"; activePlanId = "P1"; plan = ' + JSON.stringify(PLAN) + '; planCache.P1 = plan; currentDay = 0;');
  run('refreshCoachForNewSession = function() {};');
  await run('loadExerciseLibrary()');
  if (opts.started) {
    await run('ensureWorkout(0)');
  } else {
    run('getOrInitToday(0)');
  }
  return { db, ctx, run };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

// Simulates closing + reopening the app: hydrate() replaces today's state
// with stateFromWorkout(DB row + its sets) — nothing from memory survives.
function reopen(db, run) {
  const w = db.workouts[0];
  const row = Object.assign({}, w, { sets: db.sets.filter((s) => s.workout_id === w.id) });
  run('todayPlanStates = {}; todayPlanStates[0] = stateFromWorkout(' + JSON.stringify(row) + '); todayState = todayPlanStates[0];');
}

console.log('\nadded exercises survive closing the app');
await test('manual add in a started session writes done=false rows and comes back on reopen', async () => {
  const { db, run } = await fresh({ started: true });
  run('addExerciseToSession(exerciseLibraryById.S2)');
  await settle();
  const rows = db.sets.filter((s) => s.exercise_id === 'S2');
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].done, false);
  assert.strictEqual(rows[0].exercise_order, 1);
  reopen(db, run);
  assert.strictEqual(run('todayState.exercises.ex_1.exerciseMeta.name'), 'lateral raise');
  assert.strictEqual(run('todayState.exercises.ex_1.isExtra'), true);
});

await test('adding before the session started creates the workout and saves the sets', async () => {
  const { db, run } = await fresh({ started: false });
  assert.strictEqual(db.workouts.length, 0);
  run('addTemplateExerciseToSession(exerciseLibraryById.S1, { sets: [{ weight: 60 }, { weight: 60 }] })');
  await settle();
  assert.strictEqual(db.workouts.length, 1);
  const rows = db.sets.filter((s) => s.exercise_id === 'S1');
  assert.strictEqual(rows.length, 2);
  assert.ok(rows.every((r) => r.done === false && r.weight === 60 && r.reps === null), 'template picker keeps reps blank');
});

await test('+Add Set in a started session is saved immediately', async () => {
  const { db, run } = await fresh({ started: true });
  run('addExerciseToSession(exerciseLibraryById.S2)');
  await settle();
  run('addExtraSet(1)');
  await settle();
  assert.strictEqual(db.sets.filter((s) => s.exercise_id === 'S2').length, 2);
});

console.log('\ncoach-added exercises: pre-filled weight + reps, persisted');
await test('modify_session add_exercise pre-fills weight AND reps and survives reopen', async () => {
  const { db, run } = await fresh({ started: true });
  const res = await run('applyCoachLiveEdit(' + JSON.stringify({
    type: 'modify_session',
    ops: [{ op: 'add_exercise', name: 'Lateral Raise', sets: [{ weight: 20, reps_target: 12 }, { weight: 20, reps_range: '10-15' }] }],
  }) + ')');
  assert.strictEqual(res.ok, true);
  await settle();
  const rows = db.sets.filter((s) => s.exercise_id === 'S2').sort((a, b) => a.set_order - b.set_order);
  assert.deepStrictEqual(rows.map((r) => [r.weight, r.reps, r.done]), [[20, 12, false], [20, 10, false]]);
  reopen(db, run);
  assert.strictEqual(run('todayState.exercises.ex_1.sets[0].reps'), 12);
  assert.strictEqual(run('todayState.exercises.ex_1.sets[1].weight'), 20);
});

await test('build_session pre-fills reps on every set', async () => {
  const { db, run } = await fresh({ started: false });
  run('todayAdHocs = []; createAdHocSession = async function() { var w = { id: "AH1" }; todayAdHocs.push({ workoutId: "AH1", isAdHoc: true, exercises: {} }); currentDay = "ah_AH1"; todayState = todayAdHocs[0]; };');
  run('viewModeFor = function() { return "editable"; };');
  const res = await run('applyCoachLiveEdit(' + JSON.stringify({
    type: 'build_session', title: 'Push',
    exercises: [{ name: 'Dumbbell Bench Press', sets: [{ weight: 70, reps_target: 8 }, { weight: 70, reps_target: 8 }] }],
  }) + ')');
  assert.strictEqual(res.ok, true);
  await settle();
  const rows = db.sets.filter((s) => s.workout_id === 'AH1');
  assert.deepStrictEqual(rows.map((r) => [r.weight, r.reps]), [[70, 8], [70, 8]]);
});

await test('add_set with reps_target pre-fills and saves', async () => {
  const { db, run } = await fresh({ started: true });
  run('addExerciseToSession(exerciseLibraryById.S2)');
  await settle();
  await run('applyCoachLiveEdit(' + JSON.stringify({ type: 'modify_session', ops: [{ op: 'add_set', exercise_order: 1, weight: 25, reps_target: 10 }] }) + ')');
  await settle();
  const last = db.sets.filter((s) => s.exercise_id === 'S2').sort((a, b) => b.set_order - a.set_order)[0];
  assert.deepStrictEqual([last.weight, last.reps, last.done], [25, 10, false]);
});

console.log('\ndeleting an added set');
await test('deleting an untouched (not done) added set does not ask to confirm', async () => {
  const { db, ctx, run } = await fresh({ started: true });
  run('addExerciseToSession(exerciseLibraryById.S2)');
  await settle();
  await run('deleteSet(0, 1, 0)');
  assert.strictEqual(ctx.confirmCalls, 0);
  assert.strictEqual(db.sets.filter((s) => s.exercise_id === 'S2').length, 0);
});

console.log('\npause / resume / complete');
const at = (iso) => new Date(iso).getTime();
await test('pause stamps paused_at and freezes the timer; session stays in progress', async () => {
  const { db, run } = await fresh({ started: true });
  await run('pauseSession()');
  const w = db.workouts[0];
  assert.ok(w.paused_at, 'paused_at saved');
  assert.strictEqual(w.ended_at == null, true, 'not completed');
  const pausedAt = run('todayState.pausedAt');
  const frozen = run('sessionElapsedMs(todayState, Date.now() + 10 * 60000)');
  assert.strictEqual(frozen, at(pausedAt) - at(run('todayState.startedAt')), 'elapsed stops at the pause');
});
await test('resume rolls the pause gap into paused_ms and clears paused_at', async () => {
  const { db, run } = await fresh({ started: true });
  const pausedAt = new Date(Date.now() - 5 * 60000).toISOString();
  run('todayState.pausedAt = ' + JSON.stringify(pausedAt) + ';');
  await run('unpauseSession()');
  const w = db.workouts[0];
  assert.strictEqual(w.paused_at, null);
  assert.ok(w.paused_ms >= 5 * 60000 - 50 && w.paused_ms < 5 * 60000 + 2000, 'paused_ms ≈ 5 min, got ' + w.paused_ms);
  assert.strictEqual(run('todayState.pausedAt'), null);
});
await test('completing while paused ends the session at the pause moment', async () => {
  const { db, run } = await fresh({ started: true });
  const pausedAt = new Date(Date.now() - 20 * 60000).toISOString();
  run('todayState.pausedAt = ' + JSON.stringify(pausedAt) + ';');
  await run('completeSession()');
  const w = db.workouts[0];
  assert.strictEqual(w.ended_at, pausedAt);
  assert.strictEqual(w.paused_at, null);
  assert.strictEqual(run('todayState.pausedAt'), null);
});
await test('hydrated rows carry paused_at into state', async () => {
  const { run } = await fresh({});
  assert.strictEqual(run('stateFromWorkout({ id: "W9", plan_id: null, started_at: "2026-12-22T10:00:00Z", paused_at: "2026-12-22T10:30:00Z", sets: [] }).pausedAt'), '2026-12-22T10:30:00Z');
});

console.log('\n"Earlier today" — other-plan workouts are listed, not hidden');
await test('lists today\'s workouts from other plans with day + plan labels; skips active plan + ad-hoc', async () => {
  const { db, run } = await fresh({});
  db.plans = [{ id: 'OLD', title: 'Old Split', data: { days: [{ name: 'Push' }, { short: 'D2', name: 'Pull' }] } }];
  await run('setTodayOtherWorkouts(' + JSON.stringify([
    { id: 'A', plan_id: 'P1', day_index: 0 },
    { id: 'B', plan_id: null, day_index: null },
    { id: 'C', plan_id: 'OLD', day_index: 1, ended_at: 'x' },
    { id: 'D', plan_id: 'GONE', day_index: 2 },
  ]) + ')');
  assert.deepStrictEqual(JSON.parse(run('JSON.stringify(todayOtherWorkouts.map(function(o){ return [o.workoutId, o.label]; }))')),
    [['C', 'D2 — Pull · Old Split'], ['D', 'Day 3 · another plan']]);
});

console.log('\ntimed holds: microwave time entry');
await test('digits fill from the right: last two are seconds', async () => {
  const { run } = await fresh({});
  const cases = { '30': 30, '0030': 30, '5': 5, '130': 90, '90': 90, '200': 120, '1:30': 90, '0:45': 45, '': null, 'abc': null };
  for (const [inp, want] of Object.entries(cases)) {
    assert.strictEqual(run('parseHoldInput(' + JSON.stringify(inp) + ')'), want, JSON.stringify(inp));
  }
});
await test('cardio entry unchanged: a bare number is still minutes', async () => {
  const { run } = await fresh({});
  assert.strictEqual(run('parseDurationMSS("20")'), 1200);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
