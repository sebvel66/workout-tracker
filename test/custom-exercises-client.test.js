// test/custom-exercises-client.test.js — loads the real client scripts
// (resolver.js, exercise-rules.js, data.js) into a node:vm context with a fake
// in-memory Supabase client, and exercises the custom-exercise data layer:
// create / complete-bare / duplicate tiers / rename-rewrites-plans / delete
// guards / in-memory index upkeep.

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

// ---- fake Supabase (just the builder surface data.js's custom-exercise code uses) ----
function makeFakeSb(db) {
  let nextId = 1;
  function from(table) {
    const q = { table, op: 'select', filters: [], payload: null, head: false, count: false, single: false };
    const b = {
      select(cols, opts) { if (q.op === 'select') q.op = 'select'; q.returning = true; if (opts && opts.head) q.head = true; if (opts && opts.count) q.count = true; return b; },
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
  function match(row, filters) {
    return filters.every(([c, v, k]) => (k === 'in' ? v.includes(row[c]) : row[c] === v));
  }
  function run(q) {
    const rows = db[q.table] || (db[q.table] = []);
    if (db.failUpdateOn && q.op === 'update' && q.table === 'plans' && q.filters.some(([c, v]) => c === 'id' && v === db.failUpdateOn)) {
      return { data: null, error: { message: 'boom' } };
    }
    if (q.op === 'insert') {
      const r = Object.assign({ id: 'X' + nextId++ }, q.payload);
      if (rows.some((x) => x.user_id === r.user_id && x.name === r.name && r.user_id != null)) return { data: null, error: { message: 'duplicate key' } };
      rows.push(r);
      return { data: q.single ? r : [r], error: null };
    }
    const hits = rows.filter((r) => match(r, q.filters));
    if (q.op === 'update') { hits.forEach((r) => Object.assign(r, JSON.parse(JSON.stringify(q.payload)))); return { data: q.single ? hits[0] || null : hits, error: null }; }
    if (q.op === 'delete') { db[q.table] = rows.filter((r) => !hits.includes(r)); return { data: null, error: null }; }
    if (q.head) return { data: null, count: hits.length, error: null };
    const out = JSON.parse(JSON.stringify(hits));
    return { data: q.single ? out[0] || null : out, error: null };
  }
  return { from, auth: {}, channel() { return { on() { return this; }, subscribe() {} }; } };
}

function load(db) {
  const sb = makeFakeSb(db);
  const ctx = {
    console,
    window: { supabase: { createClient: () => sb }, addEventListener() {} },
    document: { addEventListener() {}, getElementById() { return null; } },
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    showToast() {},
    setTimeout, clearTimeout,
  };
  vm.createContext(ctx);
  for (const f of ['js/resolver.js', 'js/exercise-rules.js', 'js/data.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, f), 'utf8'), ctx, { filename: f });
  }
  vm.runInContext('userId = "u1"; hydratedForUser = "u1";', ctx);
  return ctx;
}

const SEED = () => ([
  { id: 'S1', user_id: null, name: 'dumbbell bench press', equipment: 'dumbbell', muscle_group: 'chest', movement_pattern: 'horizontal press', weight_mode: 'per_side', secondary_muscles: [] },
  { id: 'S2', user_id: null, name: 'squat', equipment: 'barbell', muscle_group: 'quads', movement_pattern: 'squat', weight_mode: 'total', secondary_muscles: [] },
  { id: 'C1', user_id: 'u1', name: 'landmine press', equipment: 'barbell', muscle_group: 'shoulders', movement_pattern: 'vertical press', weight_mode: 'total', secondary_muscles: [] },
  { id: 'B1', user_id: 'u1', name: 'sissy squat', equipment: null, muscle_group: null, movement_pattern: null, weight_mode: 'total', secondary_muscles: [] },
]);
const F = (o) => Object.assign({ name: 'Zercher Carry', equipment: 'barbell', muscle_group: 'core', secondary_muscles: ['quads'], movement_pattern: 'carry', weight_mode: 'total' }, o);

async function fresh(extra) {
  const db = Object.assign({ exercises: SEED(), plans: [], sets: [] }, extra || {});
  const ctx = load(db);
  await vm.runInContext('loadExerciseLibrary()', ctx);
  return { db, ctx, run: (code) => vm.runInContext(code, ctx) };
}

console.log('\ncreateCustomExercise');
await test('creates a new normalized row and indexes it in memory', async () => {
  const { db, ctx } = await fresh();
  const r = await ctx.createCustomExercise(F({ name: '  Zercher Carry ' }));
  assert.strictEqual(r.ok, true);
  const row = db.exercises.find((x) => x.name === 'zercher carry');
  assert.ok(row && row.user_id === 'u1' && row.is_custom === true);
  assert.strictEqual(JSON.stringify(row.secondary_muscles), '["quads"]');
  assert.strictEqual(vm.runInContext('exerciseLibraryByName["zercher carry"].id', ctx), row.id);
  assert.strictEqual(vm.runInContext('exerciseIdCache["zercher carry"]', ctx), row.id);
  assert.ok(vm.runInContext('exerciseLibrary.some(function(r){return r.name==="zercher carry"})', ctx));
});
await test('second create of the same name → exact duplicate, no insert', async () => {
  const { db, ctx } = await fresh();
  await ctx.createCustomExercise(F());
  const n = db.exercises.length;
  const r = await ctx.createCustomExercise(F({ name: 'zercher carry' }));
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.duplicate.kind, 'exact');
  assert.strictEqual(db.exercises.length, n);
});
await test('alias name → similar; allowSimilar creates', async () => {
  const { db, ctx } = await fresh();
  const r = await ctx.createCustomExercise(F({ name: 'db bench press', muscle_group: 'chest', movement_pattern: 'horizontal press', secondary_muscles: [] }));
  assert.strictEqual(r.duplicate.kind, 'similar');
  assert.strictEqual(r.duplicate.row.id, 'S1');
  const r2 = await ctx.createCustomExercise(F({ name: 'db bench press', muscle_group: 'chest', movement_pattern: 'horizontal press', secondary_muscles: [] }), { allowSimilar: true });
  assert.strictEqual(r2.ok, true);
  assert.ok(db.exercises.some((x) => x.name === 'db bench press'));
});
await test('bare row name → completes that row (no insert)', async () => {
  const { db, ctx } = await fresh();
  const n = db.exercises.length;
  const r = await ctx.createCustomExercise(F({ name: 'Sissy Squat', muscle_group: 'quads', movement_pattern: 'squat', equipment: 'bodyweight', weight_mode: 'bodyweight', secondary_muscles: [] }));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.completed, true);
  assert.strictEqual(db.exercises.length, n);
  assert.strictEqual(db.exercises.find((x) => x.id === 'B1').muscle_group, 'quads');
  assert.strictEqual(vm.runInContext('exerciseLibraryById.B1.muscle_group', ctx), 'quads');
});
await test('invalid fields → error, no write', async () => {
  const { db, ctx } = await fresh();
  const n = db.exercises.length;
  const r = await ctx.createCustomExercise(F({ muscle_group: 'delts' }));
  assert.match(r.error, /muscle_group/);
  assert.strictEqual(db.exercises.length, n);
});

console.log('\nupdateCustomExercise');
const PLANS = () => ([
  { id: 'P1', user_id: 'u1', title: 'PPL', is_active: true, is_template: false, data: { title: 'PPL', days: [{ name: 'Push', exercises: [{ name: 'Landmine Press (half-kneeling)', sets: [] }, { name: 'Squat', sets: [] }] }] } },
  { id: 'T1', user_id: 'u1', title: 'x', template_name: 'Upper', is_active: false, is_template: true, data: { title: 'Upper', days: [{ name: 'A', exercises: [{ superset: true, exercises: [{ name: 'landmine press', sets: [] }, { name: 'squat', sets: [] }] }] }] } },
  { id: 'P2', user_id: 'u1', title: 'Old', is_active: false, is_template: false, data: { title: 'Old', days: [{ name: 'A', exercises: [{ name: 'Squat', sets: [] }] }] } },
]);
await test('rename rewrites active + template refs, in-memory plan, and keeps old name resolving', async () => {
  const { db, ctx, run } = await fresh({ plans: PLANS() });
  run('activePlanId = "P1"; plan = ' + JSON.stringify(PLANS()[0].data) + ';');
  const refs = await ctx.findExerciseReferences(run('exerciseLibraryById.C1'));
  assert.strictEqual(JSON.stringify(Array.from(refs, (r) => r.plan_id + ':' + r.kind).sort()), JSON.stringify(['P1:active', 'T1:template']));
  const r = await ctx.updateCustomExercise('C1', F({ name: 'Landmine Shoulder Press', muscle_group: 'shoulders', movement_pattern: 'vertical press', secondary_muscles: [] }));
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.rewrote, 2);
  assert.strictEqual(r.activeRewritten, true);
  assert.strictEqual(db.exercises.find((x) => x.id === 'C1').name, 'landmine shoulder press');
  assert.strictEqual(db.plans.find((p) => p.id === 'P1').data.days[0].exercises[0].name, 'landmine shoulder press');
  assert.strictEqual(db.plans.find((p) => p.id === 'P1').data.days[0].exercises[1].name, 'Squat');
  assert.strictEqual(db.plans.find((p) => p.id === 'T1').data.days[0].exercises[0].exercises[0].name, 'landmine shoulder press');
  assert.strictEqual(run('plan.days[0].exercises[0].name'), 'landmine shoulder press');
  // old name still resolves to the same row (in-progress session), new name too
  assert.strictEqual(run('resolveLibraryRow("Landmine Press").id'), 'C1');
  assert.strictEqual(run('resolveLibraryRow("landmine shoulder press").id'), 'C1');
  assert.strictEqual(await run('ensureExerciseId("landmine press")'), 'C1');
  assert.ok(!db.exercises.some((x) => x.name === 'landmine press'), 'no bare row recreated');
});
await test('rename onto an existing name → error, nothing changes', async () => {
  const { db, ctx } = await fresh({ plans: PLANS() });
  const r = await ctx.updateCustomExercise('C1', F({ name: 'Squat', muscle_group: 'shoulders', movement_pattern: 'vertical press', secondary_muscles: [] }));
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /already uses/);
  assert.strictEqual(db.exercises.find((x) => x.id === 'C1').name, 'landmine press');
});
await test('taxonomy-only edit does not touch plans', async () => {
  const { db, ctx } = await fresh({ plans: PLANS() });
  const before = JSON.stringify(db.plans);
  const r = await ctx.updateCustomExercise('C1', F({ name: 'landmine press', muscle_group: 'shoulders', movement_pattern: 'vertical press', secondary_muscles: ['triceps'] }));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.rewrote, 0);
  assert.strictEqual(JSON.stringify(db.plans), before);
  assert.strictEqual(JSON.stringify(db.exercises.find((x) => x.id === 'C1').secondary_muscles), '["triceps"]');
});
await test('seed rows cannot be edited', async () => {
  const { ctx } = await fresh();
  const r = await ctx.updateCustomExercise('S2', F({ name: 'squat' }));
  assert.strictEqual(r.ok, false);
});

await test('retry after a partly-failed rename rewrites the plans that failed', async () => {
  const { db, ctx } = await fresh({ plans: PLANS(), failUpdateOn: 'T1' });
  const fields = F({ name: 'Landmine Shoulder Press', muscle_group: 'shoulders', movement_pattern: 'vertical press', secondary_muscles: [] });
  const r1 = await ctx.updateCustomExercise('C1', fields);
  assert.strictEqual(r1.ok, false);
  assert.match(r1.error, /Upper/);
  assert.strictEqual(db.plans.find((p) => p.id === 'T1').data.days[0].exercises[0].exercises[0].name, 'landmine press');
  db.failUpdateOn = null;
  const r2 = await ctx.updateCustomExercise('C1', fields);
  assert.strictEqual(r2.ok, true, r2.error);
  assert.strictEqual(db.plans.find((p) => p.id === 'T1').data.days[0].exercises[0].exercises[0].name, 'landmine shoulder press');
  assert.strictEqual(db.plans.find((p) => p.id === 'T1').data.days[0].exercises[0].exercises[1].name, 'squat');
});

console.log('\ndeleteCustomExercise');
await test('blocked when it is in today\'s live session (no sets saved yet)', async () => {
  const { db, ctx, run } = await fresh();
  run('todayAdHocs = [{ isAdHoc: true, exercises: { ex_0: { exerciseId: "C1", sets: [] } } }];');
  const r = await ctx.deleteCustomExercise(run('exerciseLibraryById.C1'));
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'in_session');
  assert.ok(db.exercises.some((x) => x.id === 'C1'));
});
await test('blocked when it is an extra on a plan-day session', async () => {
  const { ctx, run } = await fresh();
  run('todayPlanStates = { 0: { exercises: { x_0: { isExtra: true, exerciseId: "C1", sets: [] } } } };');
  const r = await ctx.deleteCustomExercise(run('exerciseLibraryById.C1'));
  assert.strictEqual(r.reason, 'in_session');
});
await test('blocked when it has logged sets', async () => {
  const { db, ctx, run } = await fresh({ sets: [{ id: 'x1', exercise_id: 'C1' }, { id: 'x2', exercise_id: 'C1' }] });
  const r = await ctx.deleteCustomExercise(run('exerciseLibraryById.C1'));
  assert.strictEqual(r.reason, 'has_sets');
  assert.strictEqual(r.count, 2);
  assert.ok(db.exercises.some((x) => x.id === 'C1'));
});
await test('blocked when a plan references it', async () => {
  const { db, ctx, run } = await fresh({ plans: PLANS() });
  const r = await ctx.deleteCustomExercise(run('exerciseLibraryById.C1'));
  assert.strictEqual(r.reason, 'referenced');
  assert.strictEqual(r.refs.length, 2);
  assert.ok(db.exercises.some((x) => x.id === 'C1'));
});
await test('seed → refused', async () => {
  const { ctx, run } = await fresh();
  assert.strictEqual((await ctx.deleteCustomExercise(run('exerciseLibraryById.S1'))).reason, 'seed');
});
await test('unused → deleted from DB and memory', async () => {
  const { db, ctx, run } = await fresh();
  const r = await ctx.deleteCustomExercise(run('exerciseLibraryById.C1'));
  assert.strictEqual(r.ok, true);
  assert.ok(!db.exercises.some((x) => x.id === 'C1'));
  assert.strictEqual(run('exerciseLibraryById.C1'), undefined);
  assert.strictEqual(run('exerciseLibraryByName["landmine press"]'), undefined);
  assert.strictEqual(run('exerciseIdCache["landmine press"]'), undefined);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
