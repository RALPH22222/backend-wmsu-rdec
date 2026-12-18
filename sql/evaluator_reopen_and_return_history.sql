-- 2026-12-17: reopen evaluators for a new revision round; keep every return of a revision. Additive only; safe to re-run.
begin;

-- True only when the RPDU Head (or ADMIN) deactivated the account, so a new round never reopens it.
-- The automatic 12-hour closure leaves it false.
alter table public.users
  add column if not exists evaluator_manually_deactivated boolean not null default false;
revoke update (evaluator_manually_deactivated) on public.users from public, anon, authenticated;

-- Returns that ended (corrected by the proponent or withdrawn by RPDU), oldest first. RPDU-internal.
-- [{ returnedAt, returnedBy, note, items, outcome: CORRECTED|WITHDRAWN, closedAt, closedBy, files: { ITEM: url } }]
alter table public.proposal_revisions
  add column if not exists return_history jsonb not null default '[]'::jsonb;

notify pgrst, 'reload schema';
commit;
