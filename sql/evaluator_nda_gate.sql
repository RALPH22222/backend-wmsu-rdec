-- Evaluator NDA gate (2026-11-08). One NDA per technical_reviews seat.
-- Idempotent: safe to re-run.
begin;

do $$
begin
  if not exists (select 1 from pg_type where typname = 'nda_check_outcome') then
    create type public.nda_check_outcome as enum ('VERIFIED', 'REJECTED');
  end if;
end $$;

alter table public.technical_reviews
  add column if not exists nda_file_url text,
  add column if not exists nda_uploaded_at timestamptz,
  add column if not exists nda_checked_at timestamptz,
  -- Declared inline so Postgres names the FK technical_reviews_nda_checked_by_fkey;
  -- the backend's GRAPH_SELECT embeds that exact name.
  add column if not exists nda_checked_by uuid references public.users(id),
  add column if not exists nda_check_outcome public.nda_check_outcome,
  add column if not exists nda_check_note text not null default '' check (length(nda_check_note) <= 2000);

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'technical_reviews_nda_check_consistent') then
    alter table public.technical_reviews
      add constraint technical_reviews_nda_check_consistent check (
        (nda_checked_at is null and nda_checked_by is null and nda_check_outcome is null)
        or (nda_checked_at is not null and nda_checked_by is not null and nda_check_outcome is not null and nda_file_url is not null)
      );
  end if;
end $$;

-- backfill: seats that accepted before the gate existed keep working
update public.technical_reviews
   set nda_check_outcome = 'VERIFIED', nda_checked_at = now(), nda_checked_by = assigned_by,
       nda_file_url = coalesce(nda_file_url, 'waived:predates-nda-gate'), nda_uploaded_at = coalesce(nda_uploaded_at, accepted_at),
       nda_check_note = 'Waived: seat accepted before the NDA gate existed (2026-11-08)'
 where accepted_at is not null and nda_check_outcome is null;

commit;
