-- Apply before deploying the API/frontend. Existing single-agenda records stay unchanged.
-- Nullable lists preserve old clients; the application falls back to their legacy agenda fields.
begin;
alter table public.concept_proposals
  add column if not exists research_agendas text[];

do $$
begin
if not exists (select 1 from pg_constraint where conrelid = 'public.concept_proposals'::regclass and conname = 'concept_proposals_research_agendas_check') then
alter table public.concept_proposals
  add constraint concept_proposals_research_agendas_check check (
    research_agendas is null or (
      cardinality(research_agendas) > 0
      and array_ndims(research_agendas) = 1
      and array_position(research_agendas, null) is null
      and array_position(research_agendas, '') is null
    )
  );
end if;
end $$;

comment on column public.concept_proposals.research_agendas is
  'Selected research agenda names. NULL uses the legacy single-agenda fields; new submissions store a nonempty list. Legacy fields retain the first selection for compatibility.';
notify pgrst, 'reload schema';
commit;

-- Application rollback: restore the older application and retain this additive column/data.
-- Schema-only rollback BEFORE any list-valued submissions are saved:
-- alter table public.concept_proposals drop column research_agendas;
