-- Absolute hand-made puzzles: solve times, for the designer only.
-- The page (Puzzles/Absolute/src/site.ts, finishHandmade) adds one row per solve. Players
-- never see times in this mode, so the table is insert-only for them: no select policy.
-- Read it in the Supabase dashboard (the service role bypasses RLS).
--
-- seed matches the puzzle's seed in Puzzles/Absolute/hand-made/thermo-library.json.
-- replay = the player had already solved this puzzle on this browser before.

create table if not exists public.thermo_handmade_times (
  id         bigint generated always as identity primary key,
  seed       text not null check (char_length(seed) between 1 and 64),
  time_ms    int not null check (time_ms > 0 and time_ms < 86400000),
  hints      int not null default 0 check (hints >= 0),
  replay     boolean not null default false,
  device_id  text not null check (char_length(device_id) <= 64),
  user_id    uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists thermo_handmade_times_by_seed on public.thermo_handmade_times (seed, time_ms);
alter table public.thermo_handmade_times enable row level security;

-- A signed-in row must belong to the poster.
drop policy if exists thermo_handmade_times_insert on public.thermo_handmade_times;
create policy thermo_handmade_times_insert on public.thermo_handmade_times
  for insert to anon, authenticated
  with check (user_id is null or user_id = auth.uid());

grant insert on public.thermo_handmade_times to anon, authenticated;

-- Handy views of the data (run in the SQL editor):
--   select seed, count(*) solves, percentile_cont(0.5) within group (order by time_ms) / 1000 as median_s,
--          avg(hints) avg_hints
--   from public.thermo_handmade_times where not replay group by seed order by median_s;
