-- Evaluation summary (2026-11-08). The RPDU Head compiles one summary per round;
-- results reach the proponent only after it is published.
-- Idempotent: safe to re-run.
--
-- Run as TWO separate requests: (1) the enum statement below, (2) everything after it.

-- (1) Must be the first statement and must NOT sit inside a transaction or a
-- do $$ block: a new enum value cannot be used in the transaction that adds it,
-- and must be committed before anything references it.
alter type public.detailed_proposal_status add value if not exists 'AWAITING_SUMMARY';

-- (2)
create table if not exists public.round_summaries (
  id uuid primary key default gen_random_uuid(),
  detailed_proposal_id uuid not null references public.detailed_proposals(id) on delete cascade,
  round integer not null check (round >= 1),
  outcome public.detailed_proposal_status,                                   -- set on publish: REVISION_REQUESTED | APPROVED | REJECTED
  points jsonb not null default '{}'::jsonb check (jsonb_typeof(points) = 'object'),
  remarks text not null default '' check (length(remarks) <= 5000),
  cover_note text not null default '' check (length(cover_note) <= 2000),
  file_url text,                                                             -- report .docx, set on publish
  -- Declared inline so Postgres names the FKs round_summaries_prepared_by_fkey and
  -- round_summaries_published_by_fkey; the backend's GRAPH_SELECT embeds the latter.
  prepared_by uuid not null references public.users(id),
  updated_at timestamptz not null default now(),
  published_by uuid references public.users(id),
  published_at timestamptz,
  unique (detailed_proposal_id, round),
  constraint round_summaries_published_complete check (
    (published_at is null and published_by is null and outcome is null and file_url is null)
    or (published_at is not null and published_by is not null and outcome is not null and file_url is not null and length(btrim(cover_note)) > 0)
  )
);

alter table public.round_summaries enable row level security;  -- no policies: service role only
