# AIHR invitation and verdict gate

Updated 2026-11-05. The user requires system-sent invitations before RPDU records an offline AIHR result. Verdicts unlock on the scheduled **date** in Asia/Manila, regardless of the event's time of day. No verdict is automatic.

## Staff workflow

1. Pass preliminary screening and collect the detailed manuscript.
2. Open **AIHR Invitations** at `/rpdu/aihr-invitations` (or `/admin/aihr-invitations`). Select individual qualified proposals or **Select all qualified**. New invitations require no existing AIHR result or started technical review. Prepare the event date, Manila time and venue, then save the selected drafts. The backend automatically addresses each draft to its registered proponent; supplied recipient replacements are ignored.
3. Review each draft and explicitly send the selection. One click processes invitations individually, showing per-proposal results so a failure does not erase successful sends. Saving drafts sends nothing. Confirmed and uncertain sends cannot be selected again. The list reads all pages rather than silently stopping at the Data API's default limit.
4. Refresh invitation and verdict status. Every listed recipient needs confirmed mail-service acceptance. On or after the scheduled date, RPDU records `CONDITIONALLY_APPROVED` or `FAIL` and attaches the result summary. A conditional verdict also requires `INSTITUTIONAL` or `OUTSOURCE`. The presentation date is taken from the invitation.

`INSTITUTIONAL` continues to en banc deliberation. `OUTSOURCE` closes internal processing and appears in the RPDU/Admin outsourced-project compilation with documents already received by the system. Historical `PASS` rows remain readable, but new `PASS` verdicts are rejected.

Mail acceptance proves neither inbox receipt nor attendance. Attendance and evaluation remain records of the offline review. AIHR invitations are separate from technical-review invitations.

## Proponent invitations and proxy approval

Proponents open **AIHR Invitations** at `/proponent/aihr-invitations`. Only accepted invitations bound to their user ID and a currently owned proposal appear. Drafts and other proponents' invitations are excluded; recipient email addresses and dispatch evidence are not returned by this endpoint.

If unable to attend, the proponent submits the proxy's full name and position. A request starts **PENDING**. RPDU/ADMIN approves or rejects it in the staff page's **Proxy requests** section. The proponent sees that decision after refresh. Pending does not authorize representation. Rejected requests remain in history and permit another nomination; a pending or approved request prevents duplicates. Decisions retain actor/time and cannot silently change the nominee. Requests and decisions close once an AIHR result is recorded. Proxy approval does not bypass the invitation/date verdict gate or automatically mark attendance.

## API and safeguards

Both routes require existing RPDU/ADMIN authorization and screening/manuscript/transition checks:

- `PUT /api/aihr/concepts/:id/invitation`: save date, time, venue and, for updates, `expectedVersion`. The server derives the sole recipient from proposal ownership.
- `POST /api/aihr/concepts/:id/invitation/send`: send one saved `recipientEmail` using `expectedVersion`.

Additional routes:

- PROPONENT `GET /api/aihr/invitations/mine`: return only their accepted invitations and proxy history.
- PROPONENT `POST /api/aihr/concepts/:id/proxy`: submit `proxyName` and `proxyPosition`, after verifying invitation ownership and qualification.
- RPDU/ADMIN `PUT /api/aihr/proxy-requests/:id`: decide a pending request with `status: APPROVED` or `REJECTED`.

Only the backend records delivery evidence. A version comparison atomically claims each dispatch. Confirmed recipients are skipped on retries; failed dispatches can retry. Unknown SMTP outcomes or a failed status write remain blocked to avoid duplicate email. New invitations contain one proponent recipient per proposal; this is not an evaluator quota.

The UI, API, and database enforce the gate. Browser roles cannot access the invitation table directly. The service role has SELECT, INSERT, UPDATE only. New or edited AIHR results require all listed invitations to have acceptance evidence and the same presentation date as the invitation. Existing result rows are preserved; historical approved results still support their existing downstream workflow.

The routing write uses `rpdu_record_aihr_verdict` so verdict, classification and terminal outsource status change in one database transaction. Outsourced proposals cannot enter en banc or technical review. RPDU/ADMIN read the compilation through `GET /api/pipeline/outsourced-projects` and its `/:id` detail route.

## Delivery and operational limits

- Event details and recipient identities lock after any dispatch is sending, sent, or uncertain. There is no rescheduling/cancellation interface in this change.
- An uncertain or stuck dispatch requires administrative reconciliation against mail-provider evidence; there is no reconciliation interface or automatic resend. Never mark delivery accepted without evidence.
- Invitations cannot be sent after the event date to manufacture eligibility for a historical verdict. Send ahead of time or on the event date.
- Existing invitations are not rewritten. Legacy unsent drafts can be saved with the registered proponent; previously sent evaluator invitations retain their evidence and do not become proponent portal invitations. New proponent invitations do not implement evaluator invitations or proxy cancellation/replacement after approval.
- Render Free blocks the SMTP ports used by the current mailer. Working SMTP hosting or a separately implemented HTTPS mail transport is required before a real consultation demonstration. Credentials and transport were not changed here.

## Release and verification

Applied to `pirqttlfwbdxgudobhzr` on 2026-11-03:

- `supabase/migrations/20261103144045_aihr_invitation_verdict_gate.sql`
- `supabase/migrations/20261103145402_aihr_invitation_service_grants.sql`
- `supabase/migrations/20261103150747_aihr_proponent_invitations_and_proxies.sql`

The second migration removes privileges inherited from Supabase defaults. The third binds new invitations to proponents and adds proxy history, uniqueness, ownership and decision guards. Browser roles have no direct table access; service_role has SELECT, INSERT, UPDATE only. Live columns, constraints, indexes, RLS, trigger registrations, function bodies and role grants were checked. App source has **not** been deployed. Old invitation clients cannot prepare arbitrary-recipient drafts against the updated database. For another environment, apply all three migrations with the matching application release; do not run the shared schema snapshot.

The 2026-11-05 routing change adds `sql/aihr_outsource_routing.sql`. It has not been applied to `pirqttlfwbdxgudobhzr`. Review and apply it before deploying the matching backend/frontend release.

Checks: backend 209 tests passed; frontend 45 tests passed; frontend build and focused lint passed. Isolated PostgreSQL-compatible tests covered the invitation/date guard, registered-recipient enforcement, pending-only proxy submission, owner checks, duplicate prevention, RPDU-only immutable decisions, rejection history and browser-role denial. Desktop/mobile browser checks used real components with mocked authentication/API/mail: selected/all drafts, no email on save, explicit sends, partial failure/retry, own portal invitation, proxy rejection/re-request/approval and no overflow passed. A separate UI review found no material issues; the targeted detector returned no findings. No real emails or proposal/proxy records were created. An authenticated deployed end-to-end rehearsal remains outstanding.
