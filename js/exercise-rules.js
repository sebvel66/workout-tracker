// exercise-rules.js — pure rules for user-created (custom) exercises.
//
// Classic script (globals). No DOM, no Supabase. Depends on normName from
// resolver.js (loaded earlier). MIRRORED server-side in api/_exercise-rules.js
// (helper-mirror convention: client is classic scripts, server is ESM);
// test/exercise-rules.test.js runs both and asserts they agree. Change both.
//
// Value lists mirror the DB CHECK constraints on `exercises`
// (20260416000000_expand_exercises_library.sql + 20260509000000_secondary_muscles.sql).
// NOT the trimmed picker-chip lists EQUIPMENT_OPTIONS / MUSCLE_OPTIONS in ui.js.

var EXERCISE_EQUIPMENT = [
  'barbell', 'dumbbell', 'cable', 'machine', 'smith machine',
  'bodyweight', 'band', 'other',
];
var EXERCISE_MUSCLES = [
  'chest', 'back', 'shoulders', 'biceps', 'triceps',
  'quads', 'hamstrings', 'glutes', 'calves', 'core',
  'traps', 'forearms', 'lower back', 'full body',
  'cardio', 'mobility',
];
var EXERCISE_PATTERNS = [
  'horizontal press', 'vertical press',
  'horizontal pull', 'vertical pull',
  'squat', 'hip hinge', 'hip extension',
  'isolation', 'isometric', 'olympic', 'compound',
  'carry', 'plyometric', 'cardio', 'mobility',
];
var EXERCISE_WEIGHT_MODES = ['total', 'per_side', 'bodyweight', 'none'];

// Returns the first problem as a message, or null when valid. Required:
// name, equipment, muscle_group, movement_pattern, weight_mode.
// secondary_muscles optional; must be valid, unique, and exclude the primary.
function validateExerciseFields(f) {
  f = f || {};
  if (!f.name || !String(f.name).trim()) return 'name is required.';
  if (EXERCISE_EQUIPMENT.indexOf(f.equipment) === -1) {
    return 'equipment must be one of: ' + EXERCISE_EQUIPMENT.join(', ') + '.';
  }
  if (EXERCISE_MUSCLES.indexOf(f.muscle_group) === -1) {
    return 'muscle_group must be one of: ' + EXERCISE_MUSCLES.join(', ') + '.';
  }
  if (EXERCISE_PATTERNS.indexOf(f.movement_pattern) === -1) {
    return 'movement_pattern must be one of: ' + EXERCISE_PATTERNS.join(', ') + '.';
  }
  if (EXERCISE_WEIGHT_MODES.indexOf(f.weight_mode) === -1) {
    return 'weight_mode must be one of: ' + EXERCISE_WEIGHT_MODES.join(', ') + '.';
  }
  var sec = f.secondary_muscles == null ? [] : f.secondary_muscles;
  if (!Array.isArray(sec)) return 'secondary_muscles must be a list.';
  var seen = {};
  for (var i = 0; i < sec.length; i++) {
    if (EXERCISE_MUSCLES.indexOf(sec[i]) === -1) {
      return 'secondary_muscles values must be from: ' + EXERCISE_MUSCLES.join(', ') + '.';
    }
    if (sec[i] === f.muscle_group) return 'secondary_muscles must not include the primary muscle_group.';
    if (seen[sec[i]]) return 'secondary_muscles must not repeat a muscle.';
    seen[sec[i]] = true;
  }
  return null;
}

// A custom row auto-created by ensureExerciseId from an unresolved plan name:
// user-owned with no taxonomy.
function isBareCustomRow(row) {
  return !!row && row.user_id != null && !row.equipment && !row.muscle_group && !row.movement_pattern;
}

// Classify a proposed new name against the library.
//   exact   — an existing row has the same normalized name (not bare)
//   bare    — same, but that row is a bare custom row (complete it instead)
//   similar — the fuzzy resolver maps it to a different existing row
//   new     — nothing matches
// excludeId skips one row (the row being renamed).
function classifyNewExerciseName(name, rows, resolveFn, excludeId) {
  var key = normName(name);
  rows = rows || [];
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    if (!r || (excludeId != null && r.id === excludeId)) continue;
    if (normName(r.name) === key) {
      return { kind: isBareCustomRow(r) ? 'bare' : 'exact', row: r };
    }
  }
  var hit = resolveFn ? resolveFn(name) : null;
  if (hit && !(excludeId != null && hit.id === excludeId)) return { kind: 'similar', row: hit };
  return { kind: 'new', row: null };
}

// Rename every plan entry (incl. superset members) whose name matchesFn
// accepts. Mutates planData in place; returns how many entries changed.
function rewritePlanExerciseNames(planData, matchesFn, newName) {
  var n = 0;
  if (!planData || !Array.isArray(planData.days)) return 0;
  function visit(list) {
    if (!Array.isArray(list)) return;
    for (var i = 0; i < list.length; i++) {
      var e = list[i];
      if (!e) continue;
      if (e.superset === true && Array.isArray(e.exercises)) { visit(e.exercises); continue; }
      if (typeof e.name === 'string' && matchesFn(e.name)) {
        if (e.name !== newName) n++;
        e.name = newName;
      }
    }
  }
  for (var d = 0; d < planData.days.length; d++) {
    if (planData.days[d]) visit(planData.days[d].exercises);
  }
  return n;
}
