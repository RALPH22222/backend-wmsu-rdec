# AIHR invitation and verdict gate

Updated 2026-11-08. The user requires system-sent invitations before RPDU records an offline AIHR result. Verdicts unlock on the scheduled **date** in Asia/Manila, regardless of the event's time of day. No verdict is automatic.

## Staff workflow

1. Pass preliminary screening and collect the detailed manuscript.
2. Open **AIHR Invitations** at `/rpdu/aihr-invitations` (or `/admin/aihr-invitations`). The page automatically uses the current open call and shows its title, every screening passer, detailed submission counts, and the missing-submission list. There is no call selector. If no call is open, it shows an empty state instead of selecting an older call. Invite one qualified proposal immediately, or select multiple/all eligible proposals when every passer in that call has submitted a real manuscript. New invitations require no AIHR result or started technical review.
3. Enter the event date, Manila time and venue, review the selected recipients, then click **Send** once. There is no separate Save/Prepare/Draft step. The backend records the details and claims delivery using the returned version before sending to the registered proponent. Sending multiple invitations records each outcome independently. Eligible expired unanswered/proxy invitations archive the previous round as part of this same action. Uncertain sends still require reconciliation and cannot be selected again.
4. Refresh invitation and verdict status. Every listed recipient needs confirmed mail-service acceptance. On or after the scheduled date, RPDU records `CONDITIONALLY_APPROVED` or `FAIL` and attaches the result summary. A conditional verdict also requires `INSTITUTIONAL` or `OUTSOURCE`. The presentation date is taken from the invitation.

`INSTITUTIONAL` continues to en banc deliberation. `OUTSOURCE` closes internal processing and appears in the RPDU/Admin outsourced-project compilation with documents already received by the system. Historical `PASS` rows remain readable, but new `PASS` verdicts are rejected.

Mail acceptance proves neither inbox receipt nor attendance. Attendance and evaluation remain records of the offline review. AIHR invitations are separate from technical-review invitations.

## Proponent invitations and proxy approval

Proponents open **AIHR Invitations** at `/proponent/aihr-invitations`. Only accepted invitations bound to their user ID and a currently owned proposal appear. Drafts and other proponents' invitations are excluded; recipient email addresses and dispatch evidence are not returned by this endpoint.

Each successful send opens a **48-hour reply window**. The proponent can accept the invitation to confirm attendance or request a proxy; declining is not available. Both the portal invitation and outgoing email ask proponents to follow the official RPDU PowerPoint (PPT) template (`Template-RPDU_AIHR.pptx`, served from `wmsu-rdec/public/Template-RPDU_AIHR.pptx`) for their presentation and upload their presentation file (`.ppt`, `.pptx`, or `.pdf`, up to 15 MB) in the portal under **AIHR Invitations**. Proponents download `Template-RPDU_AIHR.pptx` directly from the **Download PPT template** link on `/proponent/aihr-invitations` (and via the direct portal template URL in the invitation email when `FRONTEND_URL` is configured), and can upload and replace their presentation file while the 48-hour invitation reply window is active or after attendance is confirmed (`CONFIRMED`) / a proxy is approved (`PROXY_APPROVED`), until an AIHR result is recorded or technical review starts. If the 48-hour reply window expires without confirmation (`NO_REPLY` or expired `PROXY_REJECTED`), presentation upload is blocked until RPDU sends a new invitation round or approves a pending proxy. RPDU and ADMIN see the submitted presentation file (with filename, timestamp, and signed download/view link) on both **AIHR Invitations** (`/rpdu/aihr-invitations`, `/admin/aihr-invitations`) and **AIHR Deliberation & Attendance** (`/rpdu/aihr`, `/admin/aihr`). The server rejects late replies. No reply automatically fails or removes a proposal. If unable to attend, the proponent submits the proxy's full name and position. A request starts **PENDING**. RPDU/ADMIN approves or rejects it in the staff page's **Proxy requests** section. The proponent sees that decision after refresh. Pending does not authorize representation. Rejected requests remain in history and permit another nomination; a pending or approved request prevents duplicates in the current invitation round. Decisions retain actor/time and cannot silently change the nominee. Requests and decisions close once an AIHR result is recorded. Proxy approval does not bypass the invitation/date verdict gate or automatically mark attendance. Once the reply window expires, RPDU may send a new invitation for unanswered or proxy cases. The new round may have a new schedule and has its own 48-hour response window after sending; previous schedules, acceptance evidence and responses remain in immutable history. Earlier proxy requests remain readable, but cannot be decided for the new round and their approvals do not carry over. Confirmed invitations and historical declined records are retained and are not eligible for this unanswered/proxy re-invitation action.

## API and safeguards

The portal uses one action, protected by existing RPDU/ADMIN authorization and screening/manuscript/transition checks:

- `POST /api/aihr/concepts/:id/invitation/dispatch`: accept event date, time, venue, `expectedVersion` for existing invitations, `restart: true` for eligible expired rounds, and `allPassers: true` for bulk delivery. Persist the event details and send in the same request. The registered owner supplies the recipient identity; the dispatch uses the freshly persisted version. SMTP errors remain observable and retries retain duplicate-delivery protection.

The existing preparation and saved-send routes remain for compatibility with older clients; the current portal does not expose them as separate steps:

- `PUT /api/aihr/concepts/:id/invitation`: save date, time, venue and, for updates, `expectedVersion`. Bulk operations send `allPassers: true`; eligible expired invitations send `restart: true` to atomically archive the previous round and prepare a new draft. The server derives the sole recipient from proposal ownership.
- `POST /api/aihr/concepts/:id/invitation/send`: send one saved `recipientEmail` using `expectedVersion`; bulk sends also use `allPassers: true`. A draft saved for bulk delivery retains its readiness requirement even when called without that flag.

Additional routes:

- PROPONENT `POST /api/aihr/concepts/:id/invitation/reply`: record `response: CONFIRMED` with `expectedVersion`. The API rejects `DECLINED` and other responses before calling the database. The existing schema and private service-role-only RPC remain compatible; no new SQL migration is required for this API restriction. Historical declined records stay readable. The backend binds the authenticated owner; a database RPC locks ownership and the current invitation, checks deadline/version/proxy conflicts, and timestamps the response.
- PROPONENT `GET /api/aihr/invitations/mine`: return only their accepted invitations, presentation file metadata/refreshed signed URL, and proxy history.
- PROPONENT `POST /api/aihr/concepts/:id/presentation`: upload or replace `presentation_file` (`.ppt`, `.pptx`, or `.pdf`, up to 15 MB, verified against binary magic bytes) on a sent invitation before an AIHR result is recorded or technical review starts.
- PROPONENT `POST /api/aihr/concepts/:id/proxy`: submit `proxyName` and `proxyPosition`, after verifying invitation ownership and qualification.
- RPDU/ADMIN `PUT /api/aihr/proxy-requests/:id`: decide a pending request with `status: APPROVED` or `REJECTED`.

Only the backend records delivery evidence. A version comparison atomically claims each dispatch. Confirmed recipients are skipped on retries; failed dispatches can retry. Unknown SMTP outcomes or a failed status write remain blocked to avoid duplicate email. New invitations contain one proponent recipient per proposal; this is not an evaluator quota.

The UI, API, and database enforce the gate. Browser roles cannot access the invitation table directly. The service role has SELECT, INSERT, UPDATE only. New or edited AIHR results require all listed invitations to have acceptance evidence and the same presentation date as the invitation. Existing result rows are preserved; historical approved results still support their existing downstream workflow.

The routing write uses `rpdu_record_aihr_verdict` so verdict, classification and terminal outsource status change in one database transaction. Outsourced proposals cannot enter en banc or technical review. RPDU/ADMIN read the compilation through `GET /api/pipeline/outsourced-projects` and its `/:id` detail route.

## Delivery and operational limits

- Event details and recipient identities lock after any dispatch is sending, sent, or uncertain. A new schedule can be set only through the explicit expired unanswered/proxy re-invitation action; arbitrary rescheduling/cancellation is not provided.
- An uncertain or stuck dispatch requires administrative reconciliation against mail-provider evidence; there is no reconciliation interface or automatic resend. Never mark delivery accepted without evidence.
- Invitations cannot be sent after the event date to manufacture eligibility for a historical verdict. Send ahead of time or on the event date.
- Existing invitations are not rewritten. Legacy unsent drafts can be saved with the registered proponent; previously sent evaluator invitations retain their evidence and do not become proponent portal invitations. New proponent invitations do not implement evaluator invitations or proxy cancellation/replacement within an active invitation round.
- Render Free blocks the SMTP ports used by the current mailer. Working SMTP hosting or a separately implemented HTTPS mail transport is required before a real consultation demonstration. Credentials and transport were not changed here.

## Release and verification

Applied to `pirqttlfwbdxgudobhzr` on 2026-11-03:

- `supabase/migrations/20261103144045_aihr_invitation_verdict_gate.sql`
- `supabase/migrations/20261103145402_aihr_invitation_service_grants.sql`
- `supabase/migrations/20261103150747_aihr_proponent_invitations_and_proxies.sql`

The second migration removes privileges inherited from Supabase defaults. The third binds new invitations to proponents and adds proxy history, uniqueness, ownership and decision guards. Browser roles have no direct table access; service_role has SELECT, INSERT, UPDATE only. Live columns, constraints, indexes, RLS, trigger registrations, function bodies and role grants were checked. App source has **not** been deployed. Old invitation clients cannot prepare arbitrary-recipient drafts against the updated database. For another environment, apply all three migrations with the matching application release; do not run the shared schema snapshot.

The 2026-11-05 routing change adds `sql/aihr_outsource_routing.sql`. It has not been applied to `pirqttlfwbdxgudobhzr`. Review and apply it before deploying the matching backend/frontend release.

Checks: backend 209 tests passed; frontend 45 tests passed; frontend build and focused lint passed. Isolated PostgreSQL-compatible tests covered the invitation/date guard, registered-recipient enforcement, pending-only proxy submission, owner checks, duplicate prevention, RPDU-only immutable decisions, rejection history and browser-role denial. Desktop/mobile browser checks used real components with mocked authentication/API/mail: selected/all drafts, no email on save, explicit sends, partial failure/retry, own portal invitation, proxy rejection/re-request/approval and no overflow passed. A separate UI review found no material issues; the targeted detector returned no findings. No real emails or proposal/proxy records were created. An authenticated deployed end-to-end rehearsal remains outstanding.

Applied and catalog-verified on 2026-11-08: `sql/aihr_call_readiness_responses.sql`. Adds round/history/reply fields, per-round proxy uniqueness, service-role-only response/restart RPCs, and call-readiness guards for bulk invitations. Existing invitation, proxy, and AIHR-result rows remain intact. Roll back application code without removing round/history data or restoring concept-wide proxy uniqueness. Frontend/backend still require deployment. Focused API tests use mocked SMTP; no live email was sent during verification.

Security verification: all four new functions use invoker security and a fixed empty search path; only service_role has EXECUTE. Both tables retain RLS and their existing private access. The project advisor also reports existing issues outside this change: [mutable search paths](https://supabase.com/docs/guides/database/database-linter?lint=0011_function_search_path_mutable) on check_email_exists and handle_new_user; [anonymous](https://supabase.com/docs/guides/database/database-linter?lint=0028_anon_security_definer_function_executable) and [authenticated](https://supabase.com/docs/guides/database/database-linter?lint=0029_authenticated_security_definer_function_executable) execution of older SECURITY DEFINER functions (check_email_exists, handle_new_user, rls_auto_enable); and [leaked-password protection](https://supabase.com/docs/guides/auth/password-security#password-strength-and-leaked-password-protection) being disabled. These were not changed by this feature.

The portal draft feature was removed at the user?s request. The dispatch endpoint is covered by mocked-mail tests for direct sending, invalid schedules, SMTP-unavailable retry, and duplicate-send protection. No additional database migration is required for this interface change.

The 2026-11-11 AIHR presentation upload slice adds `sql/aihr_presentation_submission.sql`, which adds `presentation_file_url`, `presentation_file_name`, `presentation_file_size`, and `presentation_submitted_at` to `public.aihr_invitations`, enables `.ppt` and `.pptx` MIME types on the private `proposals` Storage bucket, and updates `rpdu_guard_aihr_invitation()`. Apply `sql/aihr_presentation_submission.sql` before deploying the updated backend and frontend.
