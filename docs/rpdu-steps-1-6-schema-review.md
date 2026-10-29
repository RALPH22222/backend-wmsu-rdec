# RPDU steps 1–6 schema change review

Prepared October 29, 2026 (Asia/Manila). **Not applied.**

Apply only `sql/rpdu_steps_1_6.sql`, once, in one transaction. The root
`C:/Projects/SE/schema.sql` is a catalog reference, not a runnable migration.
This follows the repository's existing reviewed SQL-script convention; it is not
a Supabase CLI migration-history entry.

## Confirmed external route

The user confirmed: external packets enter technical review after RPDU Head
clearance. ADMIN may act through its existing authority. External funding does
not automatically choose `OUTSOURCE`; staff still select the actual assessment
classification using the existing control before assignment.

## Additions

- `concept_proposals`: separate college memo URL, original filename, and size.
  Existing endorsement URLs remain unchanged; null memo means not separately recorded.
- `aihr_presentations`: one presentation/attendance record per concept, independent
  of an outcome. Roster participants have stable UUIDs, names, roles, affiliations,
  statuses, and notes. Staff API validates each row. The saving actor and timestamps
  are stored. Only the backend service role can access this table; the API restricts
  roster reads/writes to RPDU/ADMIN.
- `external_funding_requests`: title/reference, manuscript metadata, completion
  audit fields, and Head clearance metadata. Legacy two-file packets remain valid
  and visibly incomplete. Clearance requires title and all three documents.
- `detailed_proposals`: either a real institutional concept or a real external
  request, enforced by a one-source constraint. No fabricated calls or approvals.
  A persistent first-assignment timestamp prevents removal of all reviewers from
  reopening the post-AIHR upload route.
- `proposal_manuscript_versions`: append-only original/current version history.
  New real manuscripts are archived transactionally. A legacy current file is
  preserved on its first replacement, using its recorded receipt timestamp (null
  stays unknown). No historical versions or receipt dates are invented.
- `official_letters`: real external request relationship for technical invitations,
  internal `AIHR_PASS_NOTICE` template code, and supersession timestamp. A partial
  unique index allows only one current direct-PASS notice per recipient/proposal.
  Existing official form codes are preserved.

## Transaction guards

Screening writes/deletion and downstream stage starts lock the same concept row.
The guard distinguishes a storage manuscript from a placeholder. Manuscript
replacement and reviewer assignment lock the same detailed-proposal row.
AIHR/en banc changes cannot race into technical review. Outcome changes supersede
direct-PASS portal notices in the same transaction. Attendance writes never issue
letters or alter outcomes.

`rpdu_clear_external` verifies the actor's database role, locks the packet, records
clearance, creates its real detailed-proposal relationship, and records status
history in one transaction. Repeating clearance returns the same proposal.
The cleared packet cannot be overwritten. Manuscript paths come from persisted
uploads and the verified project origin, not a request-supplied URL.

Functions use invoker rights and an empty search path. New tables enable RLS and
grant access only to `service_role`. Functions revoke execution from PUBLIC,
anon, and authenticated. No new storage bucket or public document access is added.

## Compatibility and rollout

No historical rows are bulk rewritten or deleted. Nullable additions preserve
existing data. Constraints on new relationships accept every existing institutional
proposal and letter. Existing inconsistent historical workflows are not repaired
automatically; the guards may reject further mutations until separately corrected.

Schema must be applied and the catalog reference refreshed before dependent
frontend changes. Coordinate backend rollout with the guards: old code lacks the
new attendance, notice, version, and external-entry paths. The SQL script itself
does not deploy the application or send email.

## Verification

Read-only catalog inspection confirmed the existing project
`pirqttlfwbdxgudobhzr` matches the relevant local table columns. The change set has
not been executed. After authorization/application, inspect columns, constraints,
RLS, grants, triggers, and function definitions; run transaction/rollback checks
using authorized test data for screening versus stage start and manuscript versus
assignment. Verify failed writes preserve current files and decisions. Exercise
Head/staff/proponent access through API tests and browser walkthroughs.

Application checks currently cover the independent consolidation and reviewer
authority changes. They do not establish that these pending database functions
have run successfully.
