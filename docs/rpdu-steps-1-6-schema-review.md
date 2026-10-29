> Update ? October 30, 2026: The user confirmed that the college endorsement memo and WMSU-RDEC-FR-001.00 endorsement form are the same submission document. Require one endorsement PDF containing both Dean and Research Coordinator endorsements, alongside the concept proposal. This supersedes separate-memo upload requirements below. Existing separately uploaded memos remain accessible; no database migration or deletion is required.

# RPDU steps 1–6 schema change review

Prepared October 29, 2026 (Asia/Manila). **Applied with user authorization.**

`sql/rpdu_steps_1_6.sql` was applied to project `pirqttlfwbdxgudobhzr` as migration `rpdu_steps_1_6`. The root
`C:/Projects/SE/schema.sql` is a catalog reference, not a runnable migration.
The reviewed SQL source is tracked in this repository; Supabase recorded the application in migration history.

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

The live catalog confirmed the columns, constraints, RLS, grants, functions and
triggers after application. Root schema.sql was refreshed from those definitions.
New objects deny anon/authenticated access and permit the backend service role.
Read-only application queries succeeded against the live project.

The later team merge included already-applied anonymity columns and a revised
certificate trigger. Their live definitions were inspected and added to schema.sql.
After separate user approval, sql/rpdu_merge_guards.sql was applied as migration
rpdu_merge_guards. It serializes the third-seat anonymity rule and panel cap,
clears stale anonymity checks on manuscript replacement, and checks AIHR notice
remarks/date against the current official outcome. It changes no historical rows.

The exact SQL scripts passed 24 checks in a disposable PostgreSQL 17 database,
including five concurrent stage/check cases. No test workflow was written into
live proposal records. Application verification and limitations are documented
in C:/Projects/SE/rpdu-steps-1-6-implementation.md.
