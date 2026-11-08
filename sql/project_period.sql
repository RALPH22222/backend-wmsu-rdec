-- Project period (2026-11-08): RPDU decides the implementation start and duration after the
-- technical review. Idempotent; no backfill (existing proposals have no period).
--
-- duration_set_by is declared inline with `references`, so Postgres names the FK
-- detailed_proposals_duration_set_by_fkey, which GRAPH_SELECT embeds
-- (duration_setter:users!detailed_proposals_duration_set_by_fkey(...)). Do not split it out.
alter table public.detailed_proposals
  add column if not exists implementation_start date,
  add column if not exists duration_months integer check (duration_months between 1 and 60),
  add column if not exists implementation_end date,
  add column if not exists duration_set_by uuid references public.users(id),
  add column if not exists duration_set_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'detailed_proposals_project_period_complete') then
    alter table public.detailed_proposals add constraint detailed_proposals_project_period_complete check (
      (implementation_start is null and duration_months is null and implementation_end is null and duration_set_by is null and duration_set_at is null)
      or (implementation_start is not null and duration_months is not null and implementation_end is not null and duration_set_by is not null and duration_set_at is not null and implementation_end > implementation_start)
    );
  end if;
end $$;
