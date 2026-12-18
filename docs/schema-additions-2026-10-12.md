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
- `proposal_revisions` columns (until section 8)
- `aihr_evaluations` (superseded by section 8, left in place)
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

## 8. AIHR results, en banc decisions, revision cross-checks, forwarded status (2026-10-13; tracked as `aihr_results_en_banc_decisions_revision_checks` and `detailed_proposal_status_add_forwarded_to_reo`)

```sql
create type public.aihr_verdict as enum ('PASS', 'CONDITIONALLY_APPROVED', 'FAIL');
create table public.aihr_results (
  id uuid primary key default gen_random_uuid(),
  concept_proposal_id uuid not null unique references public.concept_proposals(id) on delete cascade,
  verdict public.aihr_verdict not null,
  score numeric(5,2) check (score is null or (score >= 0 and score <= 100)),
  presented_on date,
  remarks text not null default '' check (length(remarks) <= 5000),
  scoresheet_file_url text not null check (length(btrim(scoresheet_file_url)) > 0),
  logged_by uuid not null references public.users(id),
  logged_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create type public.en_banc_outcome as enum ('APPROVED_FOR_IMPLEMENTATION', 'NOT_APPROVED');
create table public.en_banc_decisions (
  id uuid primary key default gen_random_uuid(),
  concept_proposal_id uuid not null unique references public.concept_proposals(id) on delete cascade,
  outcome public.en_banc_outcome not null,
  note text not null default '' check (length(note) <= 5000),
  deliberated_on date,
  decided_by uuid not null references public.users(id),
  decided_at timestamptz not null default now()
);
alter table public.aihr_results enable row level security;      -- no policies: service role only
alter table public.en_banc_decisions enable row level security;
alter table public.proposal_revisions
  add column action_sheet_file_url text,
  add column checked_by uuid references public.users(id),
  add column checked_at timestamptz,
  add column check_note text check (check_note is null or length(check_note) <= 2000);
-- second migration (a new enum value cannot be used in the transaction that adds it)
alter type public.detailed_proposal_status add value if not exists 'FORWARDED_TO_REO';
```

**Why.** The process flow has two stages between preliminary screening and the technical review that the system did not record: the offline Agency In-House Review (flow 4.0, scored against WMSU-RPDU-GU-001.00, summarised on FR-003.00) and the en banc deliberation of conditionally approved proposals (flow 5.0/5.1). `aihr_results` holds RPDU's logged verdict (PASS, CONDITIONALLY_APPROVED, FAIL), optional score and date, and the uploaded result summary; `en_banc_decisions` holds the deliberation outcome for conditionally approved proposals. Both are one row per concept proposal, derived into a stage by `src/services/aihrRules.js`; `concept_proposals.status` is still never written and the teammates' per-evaluator `aihr_evaluations` table is superseded by `aihr_results` (left in place, unused). A concept can enter the detailed-proposal pipeline only when its stage is cleared (verdict PASS, or CONDITIONALLY_APPROVED with APPROVED_FOR_IMPLEMENTATION).

On `proposal_revisions`, `action_sheet_file_url` separates the proponent's accomplished Proposal Action Sheet (WMSU-RPDU-FR-007.00) from the Revision History (FR-009.01, still `revision_history_file_url`); older rows keep it null. `checked_by/checked_at/check_note` record RPDU's cross-check of the revision against the action sheet (flow 7.6). `FORWARDED_TO_REO` is a new terminal status reached from `APPROVED` through the technical review gateway (flow 7.8) once three Approval recommendations, every seat's files, every revision's cross-check, and the Certificate of Technical Review (`technical_clearances`) are present. The `record_technical_certificate()` trigger is unchanged.

## 9. `users_is_rpdu_head` (2026-10-14)

```sql
alter table public.users add column is_rpdu_head boolean not null default false;
```

**Why.** The RPDU Procedures Manual names the RPDU Head, not RPDU Staff, as the responsible person for step 7.1 (assignment of technical reviewers by area of specialization) and step 7.6 (check of the revised detailed research proposal). The flag is a boolean on `users` rather than a new `user_role` value, so every existing `role = 'RPDU'` check across the codebase keeps working for both Head and Staff. `actsAsRpduHead()` in `src/services/pipelineRules.js` treats ADMIN, and RPDU with `is_rpdu_head = true`, as the Head; `requireRpduHead` guards the assign, remove, and cross-check routes. Set it in the Supabase dashboard or with `update public.users set is_rpdu_head = true where email = '…';`.

## 10. `users_drop_is_rpdu_head` (2026-10-15)

```sql
alter table public.users drop column is_rpdu_head;
```

**Why.** RPDU is one office with shared authority, per the manager's ruling on 2026-10-15. The Head-only guards on steps 7.1 and 7.6 were removed, so the flag has no reader. Applied on 2026-10-15 as migration `users_drop_is_rpdu_head`.

## 11. Invitation response, declines, action sheets, clarifications, en banc notice code (2026-10-16; tracked as `coi_gate_action_sheets_clarifications_en_banc_notice`)

```sql
-- 7.1 invitation response
alter table public.technical_reviews add column accepted_at timestamptz;
update public.technical_reviews set accepted_at = created_at where accepted_at is null;  -- backfill: seats assigned before the gate existed
create type public.review_decline_reason as enum ('CONFLICT_OF_INTEREST', 'UNAVAILABLE', 'OUTSIDE_EXPERTISE', 'OTHER');
create table public.technical_review_declines (
  id uuid primary key default gen_random_uuid(),
  detailed_proposal_id uuid not null references public.detailed_proposals(id) on delete cascade,
  evaluator_id uuid not null references public.users(id),
  reason public.review_decline_reason not null,
  note text not null default '' check (length(note) <= 2000),
  declined_at timestamptz not null default now(),
  unique (detailed_proposal_id, evaluator_id)
);
alter table public.technical_review_declines enable row level security;   -- no policies: service role only
-- 7.3 consolidated Proposal Action Sheet (WMSU-RPDU-FR-007.00), one per round
create table public.proposal_action_sheets (
  id uuid primary key default gen_random_uuid(),
  detailed_proposal_id uuid not null references public.detailed_proposals(id) on delete cascade,
  round integer not null check (round >= 1),
  points jsonb not null check (jsonb_typeof(points) = 'object'),           -- { "<assessment point id>": "<consolidated comment>" }
  other_comments text not null default '' check (length(other_comments) <= 5000),
  file_url text not null check (length(btrim(file_url)) > 0),            -- generated .docx in the `proposals` bucket (signed URL)
  prepared_by uuid not null references public.users(id),
  prepared_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (detailed_proposal_id, round)
);
alter table public.proposal_action_sheets enable row level security;
-- 7.4-7.5 proponent <-> RPDU clarification thread, per round
create table public.revision_clarifications (
  id uuid primary key default gen_random_uuid(),
  detailed_proposal_id uuid not null references public.detailed_proposals(id) on delete cascade,
  round integer not null check (round >= 1),
  author_id uuid not null references public.users(id),
  body text not null check (length(btrim(body)) between 1 and 2000),
  created_at timestamptz not null default now()
);
create index revision_clarifications_proposal_round_idx on public.revision_clarifications (detailed_proposal_id, round, created_at);
alter table public.revision_clarifications enable row level security;
-- 5.1 system-issued en banc notice letter
alter table public.official_letters drop constraint official_letters_template_code_check;
alter table public.official_letters add constraint official_letters_template_code_check
  check (template_code = any (array['WMSU-RPDU-LET-001.01', 'WMSU-RPDU-LET-003.00', 'WMSU-RPDU-CERT-001.00', 'EN_BANC_NOTICE']));
```

**Why.** Flow 7.1 asks each invited technical reviewer to accept or decline (the Letter for Reviewer, WMSU-RPDU-LET-003.00, binds them to the double-blind protocol): `accepted_at` records acceptance and gates evaluation (`canSubmitReview`); a decline deletes the seat (so the panel count, blind labels, round resolution and the certificate trigger keep counting live seats only) and leaves a `technical_review_declines` row so RPDU sees who declined and why and the same evaluator cannot be re-assigned to that proposal (`canAssignEvaluator`). Flow 7.3's Proposal Action Sheet is now built by RPDU in the portal from the three evaluations and generated as a Word file (`proposal_action_sheets`, one per round; `points` holds RPDU's edited consolidation keyed by the assessment point ids in `src/services/pipelineRules.js`). Flow 7.4-7.5's clarifications before the revision upload are `revision_clarifications`, readable by the proponent and RPDU only and open while the proposal is `REVISION_REQUESTED` on that round. Flow 5.1's notice that a conditionally approved proposal qualified for implementation is issued automatically as an `official_letters` row with the internal template code `EN_BANC_NOTICE` (the QMSO masterlist has no code for the "Conditional Approval Letter"; replace the constant in `src/services/letterTemplates.js` and this check when the manager supplies one). Applied on 2026-10-16.

## 12. `users.is_rpdu_head` re-added (2026-10-26, `sql/rpdu_head.sql`; confirmed 2026-10-29)

```sql
alter table public.users add column if not exists is_rpdu_head boolean not null default false;
alter table public.users add constraint users_rpdu_head_role_check check (not is_rpdu_head or role = 'RPDU'::public.user_role);
revoke update (is_rpdu_head) on public.users from public, anon, authenticated;
```

**Why.** The manager's ruling as relayed on 2026-10-29: only the RPDU Head or an ADMIN may record the step 7.6 revision cross-check. This supersedes section 10. `requireRole.js` reads the flag into `req.isRpduHead`, `requireRpduHead` guards `PUT /pipeline/proposals/:id/revisions/:revisionId/check`, and `canCheckRevision` in the RPDU proposal payload drives the button. Superseded by the steps 1-6 decision: final reviewer assignment and removal require RPDU Head or ADMIN. Flag the Head with `update public.users set is_rpdu_head = true where email = '…';` (service role only; client updates are revoked).

## 13. Manuscript anonymity gate (2026-10-29; applied live the same day)

```sql
-- Proponent attestation on each manuscript upload (the submission form and the revision form both require the checkbox).
alter table public.detailed_proposals add column if not exists anonymity_attested_at timestamptz;
alter table public.proposal_revisions add column if not exists anonymity_attested_at timestamptz;
-- RPDU's check of the file itself (reversible); the constraint name must stay detailed_proposals_anonymity_checked_by_fkey (GRAPH_SELECT embeds it).
alter table public.detailed_proposals add column if not exists anonymity_checked_by uuid references public.users(id);
alter table public.detailed_proposals add column if not exists anonymity_checked_at timestamptz;
alter table public.detailed_proposals add constraint detailed_proposals_anonymity_check_pair
  check ((anonymity_checked_by is null) = (anonymity_checked_at is null));
```

**Why.** The double-blind review was enforced only on the metadata (`toBlindReview`): the manuscript PDF the evaluators download is the proponent's own upload, and the official detailed-proposal template carries the Project Leader and College in its header (process audit, 2026-10-27). Two records close that gap. (1) The proponent attests on every upload that the file names no one (`anonymity_attested_at` on the proposal for the original manuscript and on each `proposal_revisions` row; the backend answers 400 without the `anonymity_attested = 'true'` field). (2) RPDU confirms it on the file (`anonymity_checked_by` / `anonymity_checked_at`, `PUT /api/pipeline/proposals/:id/anonymity` with `{ checked }`, reversible like the step 7.6 cross-check) and `canAssignEvaluator` in `src/services/pipelineRules.js` refuses the third seat, the one that moves the proposal to `UNDER_REVIEW`, until it is set. The first two seats stay open so RPDU can line up the panel while the file is checked. Rows uploaded before this change keep null attestations; the RPDU card shows them as "No attestation on file". Until these statements run, every `/api/pipeline` read fails (the graph select names the new columns), so apply them before restarting the backend.

## 14. `record_technical_certificate()` aligned with the REO gateway (2026-10-29; `sql/record_technical_certificate_round1.sql`)

Replaces the trigger body a teammate created in the dashboard (never tracked in a repo). Two rules changed: a `proposal_revisions` row is now optional (a proposal approved in round 1 has none), but when one exists it must still carry both files and match the preview snapshot; and only seats with `status = 'APPROVED'` count toward the three, instead of APPROVED or REVISION_REQUESTED. Everything else (issuer role, head confirmation, coordinator signatory, passed screening, snapshot match on the seats, the `technical_clearances` insert) is unchanged.

**Why.** `canForwardToReo()` requires three Approval recommendations in the final round plus the certificate; with the old trigger a round-1 approval could never be certified ("The latest revised proposal and revision history must match the preview"), so it could never be forwarded, and a certificate could be issued while a seat still said Revision Requested. Apply by running the file in the Supabase SQL editor.

## 15. RPDU steps 1-6 and merge guards (2026-10-29; applied)

See `rpdu-steps-1-6-schema-review.md`, `sql/rpdu_steps_1_6.sql`, and `sql/rpdu_merge_guards.sql`. Both scripts were applied with explicit user approval. The third-seat anonymity check now runs under the same database row lock as assignment. Post-AIHR replacement requires a fresh attestation and clears the old manuscript check. Root `schema.sql` includes the catalog-verified merged columns and certificate definition.

## 16. Evaluator NDA gate (2026-11-08; `sql/evaluator_nda_gate.sql`)

Status: applied 2026-11-08 by the user in the Supabase SQL editor (project `pirqttlfwbdxgudobhzr`); verified through the service-role client the same day (19 seats, all VERIFIED with the waived sentinel, FK `technical_reviews_nda_checked_by_fkey` resolves).

```sql
create type public.nda_check_outcome as enum ('VERIFIED', 'REJECTED');

alter table public.technical_reviews
  add column nda_file_url text,
  add column nda_uploaded_at timestamptz,
  add column nda_checked_at timestamptz,
  add column nda_checked_by uuid references public.users(id),
  add column nda_check_outcome public.nda_check_outcome,
  add column nda_check_note text not null default '' check (length(nda_check_note) <= 2000),
  add constraint technical_reviews_nda_check_consistent check (
    (nda_checked_at is null and nda_checked_by is null and nda_check_outcome is null)
    or (nda_checked_at is not null and nda_checked_by is not null and nda_check_outcome is not null and nda_file_url is not null)
  );

-- backfill: seats that accepted before the gate existed keep working
update public.technical_reviews
   set nda_check_outcome = 'VERIFIED', nda_checked_at = now(), nda_checked_by = assigned_by,
       nda_file_url = coalesce(nda_file_url, 'waived:predates-nda-gate'), nda_uploaded_at = coalesce(nda_uploaded_at, accepted_at),
       nda_check_note = 'Waived: seat accepted before the NDA gate existed (2026-11-08)'
 where accepted_at is not null and nda_check_outcome is null;
```

(The file wraps this in `begin; ... commit;` with `if not exists` guards on the type, columns, and constraint.)

**Why.** Evaluators could open the manuscript before accepting; the manager requires a signed NDA, checked by RPDU first. Seats that already accepted are backfilled as waived so nothing in flight breaks. Until the file runs, every `/api/pipeline` read fails because `GRAPH_SELECT` names the new columns (and the FK `technical_reviews_nda_checked_by_fkey`).

## 17. Evaluation summary (2026-11-08; `sql/evaluation_summary.sql`)

Status: applied 2026-11-08 through the Supabase Management API (project `pirqttlfwbdxgudobhzr`) as two requests (enum value, then the table); verified: enum lists AWAITING_SUMMARY, constraints round_summaries_prepared_by_fkey / round_summaries_published_by_fkey / round_summaries_published_complete present, RLS enabled.

```sql
alter type public.detailed_proposal_status add value if not exists 'AWAITING_SUMMARY';

create table public.round_summaries (
  id uuid primary key default gen_random_uuid(),
  detailed_proposal_id uuid not null references public.detailed_proposals(id) on delete cascade,
  round integer not null check (round >= 1),
  outcome public.detailed_proposal_status,                                   -- set on publish: REVISION_REQUESTED | APPROVED | REJECTED
  points jsonb not null default '{}'::jsonb check (jsonb_typeof(points) = 'object'),
  remarks text not null default '' check (length(remarks) <= 5000),
  cover_note text not null default '' check (length(cover_note) <= 2000),
  file_url text,                                                             -- report .docx, set on publish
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
```

(The file uses `create table if not exists`; the enum statement runs alone, outside any transaction.)

**Why.** The manager requires the Head's compiled evaluation summary before results reach the proponent. When the third evaluator submits, the proposal enters `AWAITING_SUMMARY` and the seats stay `PENDING` until the summary is published, so the Letter Desk certificate trigger and the tracker cannot fire early. No backfill: rounds closed before this change keep their raw feedback. The FKs `round_summaries_published_by_fkey` and `round_summaries_prepared_by_fkey` use the Postgres default names because `GRAPH_SELECT` embeds the former.


## 18. Project period (2026-11-08; `sql/project_period.sql`)

Status: applied 2026-11-08 through the Supabase Management API (project `pirqttlfwbdxgudobhzr`); columns, `detailed_proposals_project_period_complete` and `detailed_proposals_duration_set_by_fkey` verified.

```sql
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
```

`duration_set_by` is declared inline, so the FK is named `detailed_proposals_duration_set_by_fkey`, which `GRAPH_SELECT` embeds.

**Why.** RPDU decides the project period (start date and duration in months) after the technical review. Until now the Professional Service Contract took its dates from the LIB at render time, so they drifted on every read; the stored period makes them stable. All five columns are set together or not at all (the check constraint). No backfill: existing proposals have no period, and the contract gate applies to them too.


## 19. Outcome release, e-mail-originated evaluations, revision return, post-approval documents, internal revision history (2026-11-17; `sql/review_outcome_post_approval_revision_log.sql`)

Status: applied 2026-11-17 through the Supabase MCP (migration `review_outcome_post_approval_revision_log`, project `pirqttlfwbdxgudobhzr`). Additive only; the file is safe to re-run.

- `technical_review_submissions`: `source` (`PORTAL` | `EMAIL`, default `PORTAL`), `email_message`, `email_received_at`, `recorded_by` (FK `technical_review_submissions_recorded_by_fkey`). An `EMAIL` row is an evaluation RPDU recorded from an evaluator's e-mail; its `checklist` is `{}`.
- `round_summaries`: `include_evaluator_messages`, `include_review_attachments` (the Head's choice for e-mail-originated reviews), `email_status` (`SENT` | `FAILED` | `NOT_CONFIGURED`), `emailed_at`, `email_error`.
- `proposal_revisions`: `returned_by` (FK `proposal_revisions_returned_by_fkey`), `returned_at`, `return_note`, `return_items text[]` (subset of `MANUSCRIPT`, `ACTION_SHEET`, `REVISION_HISTORY`), `corrected_at`.
- New table `post_approval_documents` (one row per upload of the post-approval Action Sheet or Work Plan; highest `version` per `kind` is current; `status` `SUBMITTED` | `CHECKED` | `RETURNED`). RLS on, no policies.
- New table `revision_history_entries` (RPDU-internal remarks and manual entries; `ref_key` ties a row to a system event, unique per proposal when not null). RLS on, no policies.

**Why.** The manager's 2026-11-17 tasks: the Head approves and sends each round's outcome to the proponent (with a choice of including an e-mailed review's original message and attachment), the proponent uploads an Action Sheet and a Work Plan after approval, RPDU checks or returns revisions and those documents, and RPDU keeps an internal revision history that is never sent to the proponent.

## 20. Evaluator reopening for a new round, and the history of returned revisions (2026-12-17; `sql/evaluator_reopen_and_return_history.sql`)

Status: applied 2026-12-17 through the Supabase MCP (migration `evaluator_reopen_and_return_history`). Additive only; the file is safe to re-run.

- `users.evaluator_manually_deactivated` (boolean, default false; no client update grant): true only when the RPDU Head or an ADMIN deactivated the evaluator. `uploadRevision` reopens the panel's accounts that closed themselves 12 hours after their last evaluation (`reopenForNewRound`) and leaves manually deactivated ones closed.
- `proposal_revisions.return_history` (jsonb, default `[]`): every ended return of the revision, oldest first: `{ returnedAt, returnedBy, note, items, outcome: CORRECTED | WITHDRAWN, closedAt, closedBy, files }`. `files` links the files a correction replaced, which now stay in storage. RPDU-internal: only `services/revisionLog.js` shows it.

**Why.** Evaluators were locked out before round 2, and correcting a returned revision erased the return, its reason and the replaced files. Returns corrected before this date cannot be recovered.
