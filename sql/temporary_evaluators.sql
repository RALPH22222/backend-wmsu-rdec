-- Temporary evaluator accounts created by the RPDU Head (or ADMIN).
-- Closing timestamp is set 24 hours after all active assigned evaluations are submitted,
-- and cleared when RPDU Head reopens the account and assigns a proposal.
begin;

alter table public.users
  add column if not exists is_temporary_evaluator boolean not null default false,
  add column if not exists evaluator_closes_at timestamptz,
  add column if not exists evaluator_reopened_at timestamptz,
  add column if not exists evaluator_temp_password text;

alter table public.users
  drop constraint if exists users_temporary_evaluator_role_check;

alter table public.users
  add constraint users_temporary_evaluator_role_check
  check (not is_temporary_evaluator or role = 'EVALUATOR'::public.user_role);

revoke update (is_temporary_evaluator, evaluator_closes_at, evaluator_reopened_at, evaluator_temp_password)
  on public.users from public, anon, authenticated;

-- Single-use server-only allowlist so RPDU Head can create temporary evaluator accounts
-- for external email addresses without weakening public @wmsu.edu.ph signup checks.
create table if not exists public.temporary_evaluator_invites (
  email text primary key check (length(btrim(email)) between 3 and 254),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '5 minutes')
);

alter table public.temporary_evaluator_invites enable row level security;
revoke all privileges on table public.temporary_evaluator_invites from public, anon, authenticated;
grant select, insert, delete on table public.temporary_evaluator_invites to service_role;

-- Tokenized email invitations sent by RPDU Head (or ADMIN) so temporary evaluators
-- can enter their own name, specialization, and password.
create table if not exists public.temporary_evaluator_email_invitations (
  id uuid primary key default gen_random_uuid(),
  email text not null check (length(btrim(email)) between 3 and 254),
  token_hash text not null unique,
  invited_by uuid not null references public.users(id),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '7 days'),
  accepted_at timestamptz,
  revoked_at timestamptz,
  accepted_user_id uuid references public.users(id)
);

create index if not exists temporary_evaluator_email_invitations_email_idx
  on public.temporary_evaluator_email_invitations (lower(email))
  where accepted_at is null and revoked_at is null;

alter table public.temporary_evaluator_email_invitations enable row level security;
revoke all privileges on table public.temporary_evaluator_email_invitations from public, anon, authenticated;
grant select, insert, update, delete on table public.temporary_evaluator_email_invitations to service_role;

create or replace function public.enforce_wmsu_signup_email() returns trigger
language plpgsql security definer set search_path = '' as $$
declare allowed_temp boolean := false;
begin
  if new.email is not null then
    delete from public.temporary_evaluator_invites
    where lower(btrim(email)) = lower(btrim(new.email))
      and expires_at > statement_timestamp()
    returning true into allowed_temp;
  end if;
  if coalesce(allowed_temp, false) then
    return new;
  end if;
  if new.email is null or btrim(new.email) !~* '^[^@[:space:]]+@wmsu[.]edu[.]ph$' then
    raise exception 'Only @wmsu.edu.ph email addresses can create an account.';
  end if;
  return new;
end;
$$;

notify pgrst, 'reload schema';
commit;
