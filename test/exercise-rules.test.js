// test/exercise-rules.test.js — plain-node tests for the shared custom-exercise
// rules. The client file (js/exercise-rules.js, a classic script) is loaded via
// node:vm together with js/resolver.js; the server mirror (api/_exercise-rules.js)
// is imported as ESM. Every behavioral test runs against BOTH implementations,
// and a parity block asserts the two resolvers agree.

import assert from 'node:assert';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as server from '../api/_exercise-rules.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✓', name); }
  catch (err) { failed++; console.log('  ✗', name); console.log('      ' + (err && err.message)); }
}
function section(t) { console.log('\n' + t); }

// ---- fixtures ----
const ROWS = [
  { id: 'S1', user_id: null, name: 'dumbbell bench press', equipment: 'dumbbell', muscle_group: 'chest', movement_pattern: 'horizontal press' },
  { id: 'S2', user_id: null, name: 'squat', equipment: 'barbell', muscle_group: 'quads', movement_pattern: 'squat' },
  { id: 'S3', user_id: null, name: 'pull-up', equipment: 'bodyweight', muscle_group: 'back', movement_pattern: 'vertical pull' },
  { id: 'C1', user_id: 'u1', name: 'landmine press', equipment: 'barbell', muscle_group: 'shoulders', movement_pattern: 'vertical press' },
  { id: 'B1', user_id: 'u1', name: 'sissy squat', equipment: null, muscle_group: null, movement_pattern: null },
];

// ---- client impl via vm ----
function loadClient(rows) {
  const byName = {};
  for (const r of rows) {
    const k = String(r.name).trim().toLowerCase();
    byName[k] = r;
    const dh = k.replace(/-/g, ' ');
    if (dh !== k && !byName[dh]) byName[dh] = r;
  }
  const ctx = { exerciseLibraryByName: byName };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(root, 'js/resolver.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(root, 'js/exercise-rules.js'), 'utf8'), ctx);
  return {
    validateExerciseFields: ctx.validateExerciseFields,
    isBareCustomRow: ctx.isBareCustomRow,
    classifyNewExerciseName: ctx.classifyNewExerciseName,
    rewritePlanExerciseNames: ctx.rewritePlanExerciseNames,
    resolve: ctx.resolveLibraryRow,
    aliases: vm.runInContext('EXERCISE_ALIASES', ctx),
    lists: vm.runInContext('({e: EXERCISE_EQUIPMENT, m: EXERCISE_MUSCLES, p: EXERCISE_PATTERNS, w: EXERCISE_WEIGHT_MODES})', ctx),
  };
}
const client = loadClient(ROWS);
const serverImpl = {
  validateExerciseFields: server.validateExerciseFields,
  isBareCustomRow: server.isBareCustomRow,
  classifyNewExerciseName: server.classifyNewExerciseName,
  rewritePlanExerciseNames: server.rewritePlanExerciseNames,
  resolve: server.makeNameResolver(ROWS),
  aliases: server.EXERCISE_ALIASES,
  lists: { e: server.EXERCISE_EQUIPMENT, m: server.EXERCISE_MUSCLES, p: server.EXERCISE_PATTERNS, w: server.EXERCISE_WEIGHT_MODES },
};

const VALID = {
  name: 'Landmine Press', equipment: 'barbell', muscle_group: 'shoulders',
  secondary_muscles: ['triceps', 'chest'], movement_pattern: 'vertical press', weight_mode: 'total',
};

for (const [label, impl] of [['client', client], ['server', serverImpl]]) {
  section(`${label}: value lists`);
  await test('lists match the DB CHECK constraints (8/16/15/4)', () => {
    assert.strictEqual(impl.lists.e.length, 8);
    assert.ok(impl.lists.e.includes('other'));
    assert.strictEqual(impl.lists.m.length, 16);
    assert.ok(impl.lists.m.includes('lower back'));
    assert.strictEqual(impl.lists.p.length, 15);
    assert.deepStrictEqual(Array.from(impl.lists.w), ['total', 'per_side', 'bodyweight', 'none']);
  });

  section(`${label}: validateExerciseFields`);
  await test('valid full object → null', () => {
    assert.strictEqual(impl.validateExerciseFields(VALID), null);
  });
  await test('unknown muscle_group → error naming muscle_group', () => {
    assert.match(impl.validateExerciseFields({ ...VALID, muscle_group: 'delts' }) || '', /muscle_group/);
  });
  await test('secondary includes primary → error naming secondary', () => {
    assert.match(impl.validateExerciseFields({ ...VALID, secondary_muscles: ['shoulders'] }) || '', /secondary/);
  });
  await test('missing equipment → error naming equipment', () => {
    assert.match(impl.validateExerciseFields({ ...VALID, equipment: null }) || '', /equipment/);
  });
  await test('missing name → error naming name', () => {
    assert.match(impl.validateExerciseFields({ ...VALID, name: '   ' }) || '', /name/);
  });
  await test('empty or absent secondary_muscles → null', () => {
    assert.strictEqual(impl.validateExerciseFields({ ...VALID, secondary_muscles: [] }), null);
    const v = { ...VALID }; delete v.secondary_muscles;
    assert.strictEqual(impl.validateExerciseFields(v), null);
  });
  await test('invalid secondary value → error naming secondary', () => {
    assert.match(impl.validateExerciseFields({ ...VALID, secondary_muscles: ['delts'] }) || '', /secondary/);
  });

  section(`${label}: classifyNewExerciseName`);
  const cls = (n, ex) => impl.classifyNewExerciseName(n, ROWS, impl.resolve, ex);
  await test('messy-cased existing custom name → exact', () => {
    const r = cls('  Landmine Press ');
    assert.strictEqual(r.kind, 'exact');
    assert.strictEqual(r.row.id, 'C1');
  });
  await test('bare custom row name → bare', () => {
    const r = cls('Sissy Squat');
    assert.strictEqual(r.kind, 'bare');
    assert.strictEqual(r.row.id, 'B1');
  });
  await test('alias → similar to the seed', () => {
    const r = cls('db bench press');
    assert.strictEqual(r.kind, 'similar');
    assert.strictEqual(r.row.id, 'S1');
  });
  await test('plural → similar', () => {
    assert.strictEqual(cls('squats').row.id, 'S2');
    assert.strictEqual(cls('squats').kind, 'similar');
  });
  await test('hyphen variant → similar', () => {
    const r = cls('pull up');
    assert.strictEqual(r.kind, 'similar');
    assert.strictEqual(r.row.id, 'S3');
  });
  await test('unknown name → new', () => {
    assert.strictEqual(cls('zercher carry').kind, 'new');
  });
  await test('excludeId skips the row being renamed', () => {
    assert.strictEqual(cls('landmine press', 'C1').kind, 'new');
  });

  section(`${label}: rewritePlanExerciseNames`);
  await test('rewrites plain + superset entries, leaves others', () => {
    const plan = { days: [{ name: 'D', exercises: [
      { name: 'Landmine Press (half-kneeling)', sets: [] },
      { superset: true, exercises: [{ name: 'landmine press', sets: [] }, { name: 'Squat', sets: [] }] },
    ] }] };
    const n = impl.rewritePlanExerciseNames(plan, (nm) => {
      const row = impl.resolve(nm); return !!row && row.id === 'C1';
    }, 'landmine shoulder press');
    assert.strictEqual(n, 2);
    assert.strictEqual(plan.days[0].exercises[0].name, 'landmine shoulder press');
    assert.strictEqual(plan.days[0].exercises[1].exercises[0].name, 'landmine shoulder press');
    assert.strictEqual(plan.days[0].exercises[1].exercises[1].name, 'Squat');
  });
  await test('tolerates missing days/exercises', () => {
    assert.strictEqual(impl.rewritePlanExerciseNames({}, () => true, 'x'), 0);
    assert.strictEqual(impl.rewritePlanExerciseNames(null, () => true, 'x'), 0);
  });
}

section('parity: client vs server resolver');
await test('EXERCISE_ALIASES identical', () => {
  assert.deepStrictEqual(JSON.parse(JSON.stringify(client.aliases)), serverImpl.aliases);
});
for (const n of ['  Landmine Press ', 'Sissy Squat', 'db bench press', 'squats', 'pull up', 'Pull-Ups (BW, full ROM)', 'zercher carry', 'DB Bench Press (30°)']) {
  await test(`same resolution for "${n}"`, () => {
    const a = client.resolve(n); const b = serverImpl.resolve(n);
    assert.strictEqual(a ? a.id : null, b ? b.id : null);
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
