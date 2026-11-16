-- 2026-11-17: outcome release e-mail, e-mail-originated evaluations, revision return,
-- post-approval documents (Action Sheet + Work Plan) and the RPDU-internal revision history.
-- Additive only; safe to re-run.

-- 1. E-mail-originated evaluations: RPDU records an evaluation an evaluator sent by e-mail.
alter table public.technical_review_submissions
  add column if not exists source text not null default 'PORTAL' check (source in ('PORTAL', 'EMAIL')),
  add column if not exists email_message text check (email_message is null or length(email_message) <= 20000),
  add column if not exists email_received_at timestamptz,
  add column if not exists recorded_by uuid references public.users(id);

-- 2. Outcome release: what the Head chose to include in the outgoing e-mail, and how delivery went.
alter table public.round_summaries
  add column if not exists include_evaluator_messages boolean not null default false,
  add column if not exists include_review_attachments boolean not null default false,
  add column if not exists email_status text check (email_status in ('SENT', 'FAILED', 'NOT_CONFIGURED')),
  add column if not exists emailed_at timestamptz,
  add column if not exists email_error text check (email_error is null or length(email_error) <= 500);

-- 3. Revision return: RPDU sends a submitted revision back for correction.
alter table public.proposal_revisions
  add column if not exists returned_by uuid references public.users(id),
  add column if not exists returned_at timestamptz,
  add column if not exists return_note text check (return_note is null or length(return_note) <= 2000),
  add column if not exists return_items text[] not null default '{}'
    check (return_items <@ array['MANUSCRIPT', 'ACTION_SHEET', 'REVISION_HISTORY']::text[]),
  add column if not exists corrected_at timestamptz;

-- 4. Post-approval documents: one row per upload; the highest version per kind is the current one.
create table if not exists public.post_approval_documents (
  id uuid primary key default gen_random_uuid(),
  detailed_proposal_id uuid not null references public.detailed_proposals(id) on delete cascade,
  kind text not null check (kind in ('ACTION_SHEET', 'WORK_PLAN')),
  version integer not null check (version >= 1),
  file_url text not null,
  uploaded_by uuid not null references public.users(id),
  uploaded_at timestamptz not null default now(),
  status text not null default 'SUBMITTED' check (status in ('SUBMITTED', 'CHECKED', 'RETURNED')),
  checked_by uuid references public.users(id),
  checked_at timestamptz,
  check_note text check (check_note is null or length(check_note) <= 2000),
  unique (detailed_proposal_id, kind, version)
);
alter table public.post_approval_documents enable row level security;

-- 5. RPDU-internal revision history (never sent to the proponent or the evaluators).
-- ref_key ties RPDU remarks to a system event ('submission', 'revision:<uuid>', 'post-approval:<uuid>'); null = a manual entry.
create table if not exists public.revision_history_entries (
  id uuid primary key default gen_random_uuid(),
  detailed_proposal_id uuid not null references public.detailed_proposals(id) on delete cascade,
  ref_key text check (ref_key is null or length(ref_key) <= 80),
  version_label text check (version_label is null or length(version_label) <= 40),
  entry_date date,
  remarks text not null default '' check (length(remarks) <= 2000),
  created_by uuid not null references public.users(id),
  created_at timestamptz not null default now(),
  updated_by uuid references public.users(id),
  updated_at timestamptz not null default now()
);
create unique index if not exists revision_history_entries_ref_key on public.revision_history_entries (detailed_proposal_id, ref_key) where ref_key is not null;
create index if not exists revision_history_entries_proposal on public.revision_history_entries (detailed_proposal_id);
alter table public.revision_history_entries enable row level security;
