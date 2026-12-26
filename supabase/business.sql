-- "Built for your business": each Pro member's questionnaire answers, and
-- private prospects made from them. Safe to run more than once. Only adds.

create table if not exists public.business_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  answers jsonb not null default '{}'::jsonb,
  build_day date,
  build_count int not null default 0,
  updated_at timestamptz not null default now()
);
alter table public.business_profiles enable row level security;

alter table public.personas
  add column if not exists is_private boolean not null default false;

do $$ begin
  -- People can read their own answers. Only the server writes them.
  if not exists (select 1 from pg_policies where schemaname = 'public'
      and tablename = 'business_profiles' and policyname = 'Read own business profile') then
    create policy "Read own business profile" on public.business_profiles
      for select to authenticated using (user_id = auth.uid());
  end if;
  -- On top of the existing rules: a private prospect is only visible to its owner.
  if not exists (select 1 from pg_policies where schemaname = 'public'
      and tablename = 'personas' and policyname = 'Private prospects are owner only') then
    create policy "Private prospects are owner only" on public.personas
      as restrictive for select using (not is_private or owner_id = auth.uid());
  end if;
end $$;
