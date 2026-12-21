-- Dial-In community leaderboards. Safe to run more than once.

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
  hidden boolean not null default false,
  created_at timestamptz not null default now(),
  unique (user_id, persona_key)
);

alter table public.leaderboard_entries add column if not exists hidden boolean not null default false;
alter table public.profiles add column if not exists hide_from_leaderboard boolean not null default false;

create index if not exists leaderboard_entries_rank_idx
  on public.leaderboard_entries (persona_key, overall_score desc, created_at);

alter table public.leaderboard_entries enable row level security;

drop policy if exists "Signed-in users can read the leaderboard" on public.leaderboard_entries;
create policy "Signed-in users can read the leaderboard"
  on public.leaderboard_entries for select
  to authenticated
  using (hidden = false or user_id = auth.uid());
