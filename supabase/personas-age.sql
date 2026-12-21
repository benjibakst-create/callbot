-- Adds an optional age setting to custom prospects (used for their avatar and
-- how they come across on calls). Safe to run more than once; changes no data.
alter table public.personas
  add column if not exists age_range text
  check (age_range in ('young', 'middle', 'older'));
