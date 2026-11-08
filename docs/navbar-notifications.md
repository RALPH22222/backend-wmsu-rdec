# Navbar notifications through AIHR

The authenticated navbar uses `GET /api/notifications` for `{ items, unreadCount }` and `POST /api/notifications/read` with `{ ids: string[] }` for read receipts. Both endpoints reuse portal authentication and database-backed roles. The server supplies the user identity; it validates every submitted ID against that user's current feed. Each write accepts 1–200 IDs and ignores existing receipts without overwriting their original read timestamp.

Proponents receive their own submission receipts, screening decisions, detailed-manuscript tasks/receipts, accepted AIHR invitations, current-round proxy decisions, and AIHR results. RPDU/ADMIN receive outstanding screening, detailed-manuscript and invitation tasks, attendance confirmations, expired reply windows, pending proxy decisions, and AIHR outcomes ready for recording. Staff links retain `/rpdu` or `/admin`; proponent links stay in `/proponent`. Evaluators currently receive an empty feed because technical review is outside this slice; proposal identities are not queried for them.

Call notifications use the eligible proponent's current submission call; staff see open calls. Deadline reminders appear during the final 24 hours before the call's Manila calendar-day close or an unanswered AIHR invitation's existing 48-hour reply deadline. No detailed-manuscript deadline is invented. The AIHR reply, delivery, round and verdict gates reuse the existing rules. A notification never sends an email, changes a decision, or grants workflow access.

This is a current-state feed, not a permanent event archive. Resolved tasks and expired reminders disappear. Stable SHA-256 IDs include their source and semantic version; marking an invitation read does not mark its reply reminder or a later invitation round read. Updated results and changed call deadlines receive new IDs. The immutable workflow history remains in its existing tables. Read receipts persist per user across devices.

The shared bell replaces the placeholder in the four authenticated layouts. It refreshes on mount, navigation, opening, focus and every 60 seconds while visible. It shows 20 rows initially with Show more, counts the whole feed, supports individual/all read actions, and marks followed links read. Mark all uses the loaded snapshot so new arrivals stay unread. Loading, empty, failure/retry, save failure, keyboard dismissal/focus, and narrow-screen scrolling are supported. Read state updates after successful writes; server failures do not decrement counts.

## Release and validation

Apply `sql/navbar_notification_reads.sql` before deploying the backend, then deploy the frontend. The migration adds only a read-receipt table with RLS enabled and server-only SELECT/INSERT grants. It changes no workflow data. Keep the table for an application rollback; dropping it discards read state.

On 2026-11-09, the connected project's source columns, relationship constraints and RLS flags were verified through read-only catalog queries. The receipt table is absent and the migration has **not been applied**. End-to-end receipt persistence against Supabase still requires migration/deployment verification. Do not append this proposed table to the verified schema snapshot before deployment.

Run `node --test tests/notifications.test.js` for ownership, receipt persistence/idempotency, pagination, delivery/round/proxy gates, and Manila deadline boundaries. The frontend uses the existing build/test/lint checks. A local browser check with mock notification data covers desktop/mobile layout, long content, keyboard dismissal, unread counts, single/all read actions, error/retry and navigation. It does not verify live authentication or Supabase persistence.

The feed currently reads the permitted proposal set and the user's receipts in pages. If volume makes polling expensive, move feed computation into an indexed database query before adding shorter refresh intervals.
