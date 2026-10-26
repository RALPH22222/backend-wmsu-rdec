-- RPDU Head performs the Step 7.6 revision check; ADMIN retains its override.
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS is_rpdu_head boolean NOT NULL DEFAULT false;

ALTER TABLE public.users
  ADD CONSTRAINT users_rpdu_head_role_check CHECK (NOT is_rpdu_head OR role = 'RPDU'::public.user_role);

-- Keep the flag server-managed, like role. Profile updates retain their current grants.
REVOKE UPDATE (is_rpdu_head) ON public.users FROM PUBLIC, anon, authenticated;
