-- Community leaderboard. Run once in Supabase: SQL Editor > New query > paste > Run.
-- One row per caller per prospect, holding their best score.
-- Only the server (service role key) writes rows; signed-in users can read them.

create table if not exists public.leaderboard_entries (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  username text not null,
  persona_key text not null,
  persona_name text not null,
  scenario text,
  outcome text,
  overall_score int not null check (overall_score between 0 and 100),
  opener_score int,
  objection_handling_score int,
  closing_score int,
  strengths jsonb not null default '[]'::jsonb,
  key_moment text,
  created_at timestamptz not null default now(),
  unique (user_id, persona_key)
);

create index if not exists leaderboard_entries_rank_idx
  on public.leaderboard_entries (persona_key, overall_score desc, created_at);

alter table public.leaderboard_entries enable row level security;

drop policy if exists "Signed-in users can read the leaderboard" on public.leaderboard_entries;
create policy "Signed-in users can read the leaderboard"
  on public.leaderboard_entries for select
  to authenticated
  using (true);

-- No insert/update/delete policies on purpose: users can't post their own scores.
