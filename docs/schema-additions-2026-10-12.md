# Schema additions, 2026-10-12

Additions made on 2026-10-12 for the technical evaluation pipeline. Applied as tracked Supabase migrations. Nothing existing was altered except two new columns on `detailed_proposals`, one new enum value, and three constraints/indexes listed below.

## 1. `pipeline_status_and_history` (tracked as `20261012075445_pipeline_status_and_history`)

```sql
create type public.detailed_proposal_status as enum ('PENDING_ASSIGNMENT','UNDER_REVIEW','REVISION_REQUESTED','APPROVED','REJECTED');

alter table public.detailed_proposals
  add column status public.detailed_proposal_status not null default 'PENDING_ASSIGNMENT',
  add column current_round integer not null default 1 check (current_round >= 1);

create table public.detailed_proposal_status_history (
  id uuid primary key default gen_random_uuid(),
  detailed_proposal_id uuid not null references public.detailed_proposals(id) on delete cascade,
  status public.detailed_proposal_status not null,
  round integer not null check (round >= 1),
  note text,
  changed_by uuid references public.users(id),
  changed_at timestamptz not null default now()
);
create index detailed_proposal_status_history_proposal_idx on public.detailed_proposal_status_history (detailed_proposal_id, changed_at);
alter table public.detailed_proposal_status_history enable row level security;

insert into public.detailed_proposal_status_history (detailed_proposal_id, status, round, note)
select id, 'PENDING_ASSIGNMENT', 1, 'Backfilled on migration' from public.detailed_proposals;
```

**Why.** The pipeline status of a detailed proposal (awaiting evaluators, under review, revision requested, approved or rejected) had no column of its own; the existing proposal-tracking code guesses the stage from row counts. The `detailed_proposal_status` enum and the `status` and `current_round` columns give it a home. `detailed_proposal_status_history` is the audit trail of every transition, with the actor and the review round. The two existing `detailed_proposals` rows were backfilled: they received the default status (`PENDING_ASSIGNMENT`), round 1, and one history row each with the note "Backfilled on migration".

## 2. `pipeline_review_submissions` (tracked as `20261012075447_pipeline_review_submissions`)

```sql
create type public.review_recommendation as enum ('APPROVE','REVISE','REJECT');

create table public.technical_review_submissions (
  id uuid primary key default gen_random_uuid(),
  technical_review_id uuid not null references public.technical_reviews(id) on delete cascade,
  round integer not null check (round >= 1),
  scores jsonb not null check (jsonb_typeof(scores) = 'object'),
  total_score numeric(5,1) not null check (total_score >= 0 and total_score <= 100),
  remarks text not null check (length(btrim(remarks)) >= 20),
  recommendation public.review_recommendation not null,
  assessment_file_url text not null,
  action_sheet_url text not null,
  submitted_at timestamptz not null default now(),
  unique (technical_review_id, round)
);
alter table public.technical_review_submissions enable row level security;
```

**Why.** Each evaluator submits one evaluation per review round: criterion scores, a total, remarks, a recommendation, and links to the assessment file and the action sheet. `technical_review_submissions` stores one row per evaluator per round (enforced by the unique key), and the `review_recommendation` enum holds the recommendation. The parent `technical_reviews` row keeps only the latest status and file links, which is what the Letter Desk and the certificate trigger already read, so neither needed to change.

## 3. `review_status_add_rejected` (tracked as `20261012075452_review_status_add_rejected`)

```sql
alter type public.review_status add value if not exists 'REJECTED';
```

**Why.** Evaluators can now recommend rejection, so `review_status` needs a `REJECTED` value. This was applied as its own migration because a new enum value cannot be used in the same transaction that adds it. The certificate trigger `record_technical_certificate()` already accepts only `APPROVED` and `REVISION_REQUESTED`, so rejected reviews never produce a certificate.

## 4. `technical_reviews_unique_evaluator_per_proposal` (tracked as `20261012080632_technical_reviews_unique_evaluator_per_proposal`)

```sql
create unique index if not exists technical_reviews_proposal_evaluator_key on public.technical_reviews (detailed_proposal_id, evaluator_id);
```

**Why.** A `technical_reviews` row is one evaluator's seat on a detailed proposal's panel. The server checks for an existing seat before assigning, but two concurrent requests can both pass that check. With this index the second insert fails with a unique violation (code 23505), which the server maps to a 409, so the same evaluator can never hold two seats on one proposal, even under concurrent requests.

## 5. `technical_review_submissions_restrict_review_delete` (tracked as `20261012081217_technical_review_submissions_restrict_review_delete`)

```sql
alter table public.technical_review_submissions drop constraint technical_review_submissions_technical_review_id_fkey, add constraint technical_review_submissions_technical_review_id_fkey foreign key (technical_review_id) references public.technical_reviews(id) on delete restrict;
```

**Why.** Section 2 created this foreign key with `on delete cascade`, so deleting a `technical_reviews` row (removing an evaluator from the panel) would also have deleted that evaluator's submissions. Removing an evaluator must never silently delete an evaluation they already submitted. The server refuses to remove an evaluator who has submitted, but an evaluation can arrive between that check and the delete; with `on delete restrict` the database refuses the delete (code 23503) and the API returns 409.

## 6. `proposal_revisions_unique_number_per_proposal` (tracked as `20261012081944_proposal_revisions_unique_number_per_proposal`)

```sql
create unique index if not exists proposal_revisions_proposal_number_key on public.proposal_revisions (detailed_proposal_id, revision_number);
```

**Why.** The server numbers a new revision as the highest existing `revision_number` plus one. Two simultaneous revision uploads would compute the same number, so without this index both could become "Revision N". With it, the second insert fails with a unique violation (code 23505); the API returns 409 and asks the proponent to refresh.

## Not changed

- `technical_reviews` columns
- `proposal_revisions` columns
- `aihr_evaluations`
- the `record_technical_certificate()` trigger
- storage buckets and policies

## 7. Assessment checklist replaces scores (2026-10-13; tracked as `review_recommendation_rename_and_checklist` and `review_recommendation_add_minor_modifications`)

```sql
alter type public.review_recommendation rename value 'APPROVE' to 'APPROVAL';
alter type public.review_recommendation rename value 'REVISE' to 'MAJOR_MODIFICATIONS';
alter type public.review_recommendation rename value 'REJECT' to 'DISAPPROVAL';
alter table public.technical_review_submissions rename column scores to checklist;
alter table public.technical_review_submissions drop column total_score;
update public.technical_review_submissions set checklist = '{}'::jsonb;
-- second migration (a new enum value cannot be used in the transaction that adds it)
alter type public.review_recommendation add value if not exists 'MINOR_MODIFICATIONS' before 'MAJOR_MODIFICATIONS';
```

**Why.** The official Proposal Assessment Form (WMSU-RPDU-FR-005.00 institutional, FR-006.00 outsourced) is a checklist, not a score sheet: nineteen assessment points each marked YES or N/A with a page reference and a comment, then a Recommended Action of Approval, Minor Modifications, Major Modifications or Disapproval. The six weighted criteria stored in `scores` and the three-value enum were placeholders written before the form was available. `checklist` holds `{ "<point id>": { "present": "YES"|"NA", "pageRef": "...", "comment": "..." } }` keyed by the point ids defined in `src/services/pipelineRules.js`; the existing `jsonb_typeof = 'object'` check still applies. `total_score` has no counterpart on the form and was dropped. The six pre-existing demo submissions were reset to an empty checklist because their numeric scores never matched the form; the UI shows "No checklist recorded for this evaluation." for them. Seat status mapping: Approval → `APPROVED`, both Modifications → `REVISION_REQUESTED`, Disapproval → `REJECTED`. `technical_reviews`, `proposal_revisions`, the Letter Desk and the `record_technical_certificate()` trigger are unchanged; the evaluator still uploads an action sheet because that trigger requires one per seat.
