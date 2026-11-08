-- Apply before releasing the notification API. No workflow records are changed.
BEGIN;
CREATE TABLE public.notification_reads (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  notification_id text NOT NULL CHECK (notification_id ~ '^[a-f0-9]{64}$'),
  read_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, notification_id)
);
ALTER TABLE public.notification_reads ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.notification_reads FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.notification_reads TO service_role;
COMMENT ON TABLE public.notification_reads IS 'Per-user receipts for server-generated workflow notifications. Backend validates ownership and current notification IDs; clients have no direct access.';
COMMIT;
-- Rollback: roll back the API/UI first, then DROP TABLE public.notification_reads;
-- Dropping this table discards read state only; keep it for an application rollback.
