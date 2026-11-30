// api/_exercise-rules.js — server mirror of js/exercise-rules.js plus a mirror
// of the client name resolver (js/resolver.js resolveLibraryRow +
// EXERCISE_ALIASES). Client is classic scripts, server is ESM, so this is a
// copy by convention; test/exercise-rules.test.js asserts the two agree.
// Change both together.

export function normName(s) { return String(s == null ? '' : s).trim().toLowerCase(); }

export const EXERCISE_EQUIPMENT = [
  'barbell', 'dumbbell', 'cable', 'machine', 'smith machine',
  'bodyweight', 'band', 'other',
];
export const EXERCISE_MUSCLES = [
  'chest', 'back', 'shoulders', 'biceps', 'triceps',
  'quads', 'hamstrings', 'glutes', 'calves', 'core',
  'traps', 'forearms', 'lower back', 'full body',
  'cardio', 'mobility',
];
export const EXERCISE_PATTERNS = [
  'horizontal press', 'vertical press',
  'horizontal pull', 'vertical pull',
  'squat', 'hip hinge', 'hip extension',
  'isolation', 'isometric', 'olympic', 'compound',
  'carry', 'plyometric', 'cardio', 'mobility',
];
export const EXERCISE_WEIGHT_MODES = ['total', 'per_side', 'bodyweight', 'none'];

// Copy of js/resolver.js EXERCISE_ALIASES.
export const EXERCISE_ALIASES = {
  'barbell hip thrust':                      'hip thrust',
  'cable chest fly':                         'cable fly',
  'cable face pull':                         'face pull',
  'cable rope overhead triceps extension':   'overhead tricep extension (cable)',
  'cable tricep pushdown':                   'tricep pushdown',
  'cable wood chop':                         'woodchop',
  'cable woodchop':                          'woodchop',
  'db bench press':                          'dumbbell bench press',
  'db flat bench press':                     'dumbbell bench press',
  'db incline bench press':                  'incline dumbbell bench press',
  'db lateral raise':                        'lateral raise',
  'db romanian deadlift':                    'dumbbell romanian deadlift',
  'db shoulder press':                       'dumbbell overhead press',
  'dumbbell bulgarian split squat':          'bulgarian split squat',
  'dumbbell rear delt raise':                'rear delt fly',
  'incline db curl':                         'incline dumbbell curl',
  'lying hamstrings curl':                   'lying leg curl',
  'seated hamstrings curl':                  'seated leg curl',
  'single leg db calf raise':                'single leg calf raise',
  'weighted ab rollout':                     'ab wheel rollout',
};

// Build a resolver equivalent to the client's resolveLibraryRow over `rows`
// (index keyed like loadExerciseLibrary: normalized + dehyphenated secondary).
export function makeNameResolver(rows) {
  const byName = new Map();
  for (const r of rows || []) {
    if (!r || !r.name) continue;
    const k = normName(r.name);
    byName.set(k, r);
  }
  for (const r of rows || []) {
    if (!r || !r.name) continue;
    const k = normName(r.name);
    const dh = k.replace(/-/g, ' ');
    if (dh !== k && !byName.has(dh)) byName.set(dh, r);
  }
  return function resolve(name) {
    const seen = new Set();
    const candidates = [];
    const add = (s) => {
      if (!s) return;
      s = s.trim();
      if (s && !seen.has(s)) { seen.add(s); candidates.push(s); }
    };
    add(normName(name));
    candidates.slice().forEach((c) => add(c.replace(/\s*\([^)]*\)\s*$/, '')));
    candidates.slice().forEach((c) => { if (c.indexOf('-') >= 0) add(c.replace(/-/g, ' ')); });
    candidates.slice().forEach((c) => {
      if (/es$/.test(c)) add(c.slice(0, -2));
      if (/s$/.test(c)) add(c.slice(0, -1));
    });
    candidates.slice().forEach((c) => { if (EXERCISE_ALIASES[c]) add(EXERCISE_ALIASES[c]); });
    for (const c of candidates) {
      if (byName.has(c)) return byName.get(c);
    }
    return null;
  };
}

export function validateExerciseFields(f) {
  f = f || {};
  if (!f.name || !String(f.name).trim()) return 'name is required.';
  if (!EXERCISE_EQUIPMENT.includes(f.equipment)) {
    return 'equipment must be one of: ' + EXERCISE_EQUIPMENT.join(', ') + '.';
  }
  if (!EXERCISE_MUSCLES.includes(f.muscle_group)) {
    return 'muscle_group must be one of: ' + EXERCISE_MUSCLES.join(', ') + '.';
  }
  if (!EXERCISE_PATTERNS.includes(f.movement_pattern)) {
    return 'movement_pattern must be one of: ' + EXERCISE_PATTERNS.join(', ') + '.';
  }
  if (!EXERCISE_WEIGHT_MODES.includes(f.weight_mode)) {
    return 'weight_mode must be one of: ' + EXERCISE_WEIGHT_MODES.join(', ') + '.';
  }
  const sec = f.secondary_muscles == null ? [] : f.secondary_muscles;
  if (!Array.isArray(sec)) return 'secondary_muscles must be a list.';
  const seen = new Set();
  for (const m of sec) {
    if (!EXERCISE_MUSCLES.includes(m)) {
      return 'secondary_muscles values must be from: ' + EXERCISE_MUSCLES.join(', ') + '.';
    }
    if (m === f.muscle_group) return 'secondary_muscles must not include the primary muscle_group.';
    if (seen.has(m)) return 'secondary_muscles must not repeat a muscle.';
    seen.add(m);
  }
  return null;
}

export function isBareCustomRow(row) {
  return !!row && row.user_id != null && !row.equipment && !row.muscle_group && !row.movement_pattern;
}

export function classifyNewExerciseName(name, rows, resolveFn, excludeId) {
  const key = normName(name);
  for (const r of rows || []) {
    if (!r || (excludeId != null && r.id === excludeId)) continue;
    if (normName(r.name) === key) return { kind: isBareCustomRow(r) ? 'bare' : 'exact', row: r };
  }
  const hit = resolveFn ? resolveFn(name) : null;
  if (hit && !(excludeId != null && hit.id === excludeId)) return { kind: 'similar', row: hit };
  return { kind: 'new', row: null };
}

export function rewritePlanExerciseNames(planData, matchesFn, newName) {
  let n = 0;
  if (!planData || !Array.isArray(planData.days)) return 0;
  const visit = (list) => {
    if (!Array.isArray(list)) return;
    for (const e of list) {
      if (!e) continue;
      if (e.superset === true && Array.isArray(e.exercises)) { visit(e.exercises); continue; }
      if (typeof e.name === 'string' && matchesFn(e.name)) {
        if (e.name !== newName) n++;
        e.name = newName;
      }
    }
  };
  for (const d of planData.days) if (d) visit(d.exercises);
  return n;
}
