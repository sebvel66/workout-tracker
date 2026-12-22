-- Pause for in-progress sessions (v3.11.0).
-- paused_at is set while a session is paused and cleared on resume, when the
-- gap (now - paused_at) is rolled into the existing paused_ms. Distinct from
-- ended_at, which means "completed" to History, the coach and the day dots.
alter table public.workouts
  add column if not exists paused_at timestamptz;
