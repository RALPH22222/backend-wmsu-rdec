-- Apply before the updated backend. Additive history keeps prior sends and proxy decisions.
begin;
alter table public.aihr_invitations
  add column if not exists round_number integer not null default 1 check (round_number > 0),
  add column if not exists confirmed_at timestamptz,
  add column if not exists declined_at timestamptz,
  add column if not exists batch_required boolean not null default false,
  add column if not exists history jsonb not null default '[]'::jsonb check (jsonb_typeof(history) = 'array');
alter table public.aihr_proxy_requests
  add column if not exists invitation_round integer not null default 1 check (invitation_round > 0);
drop index if exists public.aihr_proxy_one_active;
create unique index if not exists aihr_proxy_one_active_round
  on public.aihr_proxy_requests(concept_proposal_id, invitation_round) where status in ('PENDING','APPROVED');

create or replace function public.rpdu_aihr_reply_deadline(recipients jsonb) returns timestamptz
language sql stable security invoker set search_path = '' as $$
  select max(nullif(r->>'sentAt', '')::timestamptz) + interval '48 hours'
  from jsonb_array_elements(recipients) r
  having count(*) > 0 and bool_and(coalesce(r->>'status' = 'sent', false) and coalesce(length(r->>'messageId'),0) > 0 and coalesce(length(r->>'sentAt'),0) > 0);
$$;

create or replace function public.rpdu_aihr_call_ready(concept_id uuid) returns boolean
language sql stable security invoker set search_path = '' as $$
  select exists (select 1 from public.concept_proposals c join public.preliminary_screenings s on s.proposal_id = c.id where c.id = concept_id and s.decision = 'PASS')
    and not exists (
      select 1 from public.concept_proposals c join public.preliminary_screenings s on s.proposal_id = c.id
      where c.call_id = (select call_id from public.concept_proposals where id = concept_id) and s.decision = 'PASS'
        and not exists (select 1 from public.detailed_proposals d where d.concept_proposal_id = c.id and public.rpdu_has_manuscript(d.detailed_file_url))
    );
$$;

CREATE OR REPLACE FUNCTION public.rpdu_guard_aihr_invitation() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE recipient jsonb; old_recipient jsonb;
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.concept_proposal_id <> OLD.concept_proposal_id OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at) THEN
    RAISE EXCEPTION 'Invitation ownership cannot change.' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.preliminary_screenings WHERE proposal_id = NEW.concept_proposal_id AND decision = 'PASS')
    OR NOT EXISTS (SELECT 1 FROM public.detailed_proposals WHERE concept_proposal_id = NEW.concept_proposal_id AND public.rpdu_has_manuscript(detailed_file_url)) THEN
    RAISE EXCEPTION 'Screening PASS and a detailed manuscript are required before inviting participants.' USING ERRCODE = '23514';
  END IF;
  IF jsonb_typeof(NEW.recipients) <> 'array' OR jsonb_array_length(NEW.recipients) NOT BETWEEN 1 AND 50 THEN
    RAISE EXCEPTION 'The invitation requires between 1 and 50 recipients.' USING ERRCODE = '23514';
  END IF;
  IF (SELECT count(DISTINCT lower(r->>'email')) FROM jsonb_array_elements(NEW.recipients) r) <> jsonb_array_length(NEW.recipients) THEN
    RAISE EXCEPTION 'Invitation recipients must have distinct email addresses.' USING ERRCODE = '23514';
  END IF;
  FOR recipient IN SELECT * FROM jsonb_array_elements(NEW.recipients) LOOP
    IF COALESCE(length(btrim(recipient->>'name')), 0) NOT BETWEEN 1 AND 200
      OR COALESCE(length(btrim(recipient->>'email')), 0) NOT BETWEEN 3 AND 254
      OR COALESCE(recipient->>'status', '') NOT IN ('not_sent', 'sending', 'sent', 'failed', 'uncertain') THEN
      RAISE EXCEPTION 'Invalid invitation recipient.' USING ERRCODE = '23514';
    END IF;
    IF recipient->>'status' = 'sent' AND (COALESCE(length(recipient->>'messageId'), 0) = 0 OR COALESCE(length(recipient->>'sentAt'), 0) = 0) THEN
      RAISE EXCEPTION 'Sent invitations require mail acceptance evidence.' USING ERRCODE = '23514';
    END IF;
  END LOOP;
  IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND (NEW.round_number <> OLD.round_number OR
    (NEW.recipients IS DISTINCT FROM OLD.recipients AND EXISTS (SELECT 1 FROM jsonb_array_elements(NEW.recipients) r WHERE r->>'status' = 'sending')))) THEN
    IF NEW.batch_required AND NOT public.rpdu_aihr_call_ready(NEW.concept_proposal_id) THEN
      RAISE EXCEPTION 'Every screening passer in this call must submit the detailed proposal before invitations.' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.round_number <> 1 OR NEW.confirmed_at IS NOT NULL OR NEW.declined_at IS NOT NULL OR NEW.history <> '[]'::jsonb THEN
      RAISE EXCEPTION 'New invitations start at round one without responses or history.' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(NEW.recipients) r WHERE r->>'status' <> 'not_sent') THEN
      RAISE EXCEPTION 'Save an unsent invitation before dispatch.' USING ERRCODE = '23514';
    END IF;
  ELSE
    IF NEW.round_number <> OLD.round_number THEN
      IF NEW.round_number <> OLD.round_number + 1 OR OLD.proponent_id IS NULL OR OLD.confirmed_at IS NOT NULL OR OLD.declined_at IS NOT NULL
        OR public.rpdu_aihr_reply_deadline(OLD.recipients) IS NULL
        OR public.rpdu_aihr_reply_deadline(OLD.recipients) > statement_timestamp()
        OR NEW.confirmed_at IS NOT NULL OR NEW.declined_at IS NOT NULL OR NEW.proponent_id IS DISTINCT FROM OLD.proponent_id
        OR NEW.history IS DISTINCT FROM (OLD.history || jsonb_build_array(to_jsonb(OLD) - 'history'))
        OR NEW.version = OLD.version
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(NEW.recipients) r WHERE r->>'status' <> 'not_sent')
        OR EXISTS (SELECT 1 FROM public.aihr_results WHERE concept_proposal_id = NEW.concept_proposal_id)
        OR EXISTS (SELECT 1 FROM public.detailed_proposals d WHERE d.concept_proposal_id = NEW.concept_proposal_id
          AND (d.technical_started_at IS NOT NULL OR d.status::text <> 'PENDING_ASSIGNMENT' OR EXISTS (SELECT 1 FROM public.technical_reviews t WHERE t.detailed_proposal_id = d.id)))
        OR NOT EXISTS (SELECT 1 FROM public.users WHERE id = NEW.updated_by AND role IN ('RPDU','ADMIN')) THEN
        RAISE EXCEPTION 'Only expired unanswered or proxy invitations may start another round; preserve the prior invitation.' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.history IS DISTINCT FROM OLD.history THEN
      RAISE EXCEPTION 'Invitation history cannot change.' USING ERRCODE = '23514';
    END IF;
    IF NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at OR NEW.declined_at IS DISTINCT FROM OLD.declined_at THEN
      IF OLD.confirmed_at IS NOT NULL OR OLD.declined_at IS NOT NULL OR (NEW.confirmed_at IS NULL AND NEW.declined_at IS NULL) OR (NEW.confirmed_at IS NOT NULL AND NEW.declined_at IS NOT NULL) OR NEW.updated_by IS DISTINCT FROM OLD.proponent_id
        OR NEW.version = OLD.version OR public.rpdu_aihr_reply_deadline(OLD.recipients) IS NULL
        OR public.rpdu_aihr_reply_deadline(OLD.recipients) <= statement_timestamp()
        OR EXISTS (SELECT 1 FROM public.aihr_proxy_requests p WHERE p.concept_proposal_id = NEW.concept_proposal_id AND p.invitation_round = NEW.round_number AND p.status IN ('PENDING','APPROVED')) THEN
        RAISE EXCEPTION 'Attendance confirmation requires an unanswered invitation within its reply window.' USING ERRCODE = '23514';
      END IF;
      IF NEW.confirmed_at IS NOT NULL THEN NEW.confirmed_at := statement_timestamp(); ELSE NEW.declined_at := statement_timestamp(); END IF;
    END IF;
    -- No row lock on the concept here: verdict guards already lock it before reading this row.
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(OLD.recipients) r WHERE r->>'status' IN ('sending','sent','uncertain')) THEN
      IF NEW.title <> OLD.title OR NEW.event_date <> OLD.event_date OR NEW.event_time <> OLD.event_time OR NEW.venue <> OLD.venue OR NEW.batch_required IS DISTINCT FROM OLD.batch_required
        OR jsonb_array_length(NEW.recipients) <> jsonb_array_length(OLD.recipients) THEN
        RAISE EXCEPTION 'Sent invitation details are locked.' USING ERRCODE = '23514';
      END IF;
      FOR old_recipient IN SELECT * FROM jsonb_array_elements(OLD.recipients) LOOP
        SELECT r INTO recipient FROM jsonb_array_elements(NEW.recipients) r WHERE r->>'email' = old_recipient->>'email';
        IF recipient IS NULL OR recipient->>'name' IS DISTINCT FROM old_recipient->>'name'
          OR (old_recipient->>'status' IN ('sent','uncertain') AND recipient IS DISTINCT FROM old_recipient) THEN
          RAISE EXCEPTION 'Sent or uncertain recipient evidence cannot be replaced.' USING ERRCODE = '23514';
        END IF;
      END LOOP;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.rpdu_guard_aihr_invitee() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE owner_id uuid; owner_email text;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.round_number = OLD.round_number AND EXISTS (SELECT 1 FROM jsonb_array_elements(OLD.recipients) r WHERE r->>'status' IN ('sending','sent','uncertain')) THEN
    IF NEW.proponent_id IS DISTINCT FROM OLD.proponent_id THEN
      RAISE EXCEPTION 'The invited proponent cannot change after dispatch starts.' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  SELECT c.proponent_id, lower(btrim(u.email)) INTO owner_id, owner_email
    FROM public.concept_proposals c JOIN public.users u ON u.id = c.proponent_id WHERE c.id = NEW.concept_proposal_id;
  IF NEW.proponent_id IS DISTINCT FROM owner_id OR NEW.proponent_id IS NULL
    OR jsonb_array_length(NEW.recipients) <> 1 OR NEW.recipients->0->>'email' IS DISTINCT FROM owner_email THEN
    RAISE EXCEPTION 'The invitation recipient must be the registered proponent.' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM public.aihr_results WHERE concept_proposal_id = NEW.concept_proposal_id) THEN
    RAISE EXCEPTION 'The AIHR result is already recorded.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.rpdu_guard_aihr_proxy() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE owner_id uuid; invitation public.aihr_invitations%ROWTYPE;
BEGIN
  SELECT proponent_id INTO owner_id FROM public.concept_proposals WHERE id = NEW.concept_proposal_id FOR UPDATE;
  SELECT * INTO invitation FROM public.aihr_invitations WHERE concept_proposal_id = NEW.concept_proposal_id FOR SHARE;
  IF invitation.proponent_id IS DISTINCT FROM NEW.requested_by OR owner_id IS DISTINCT FROM NEW.requested_by
    OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(invitation.recipients) r WHERE r->>'status' = 'sent'
      AND COALESCE(length(r->>'sentAt'),0) > 0 AND COALESCE(length(r->>'messageId'),0) > 0) THEN
    RAISE EXCEPTION 'A sent invitation to the requesting proponent is required.' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM public.aihr_results WHERE concept_proposal_id = NEW.concept_proposal_id) THEN
    RAISE EXCEPTION 'Proxy requests close when the AIHR result is recorded.' USING ERRCODE = '23514';
  END IF;
  IF NEW.invitation_round <> invitation.round_number THEN
    RAISE EXCEPTION 'This request belongs to an earlier invitation round.' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF invitation.confirmed_at IS NOT NULL OR invitation.declined_at IS NOT NULL OR public.rpdu_aihr_reply_deadline(invitation.recipients) IS NULL
      OR public.rpdu_aihr_reply_deadline(invitation.recipients) <= statement_timestamp() THEN
      RAISE EXCEPTION 'The two-day reply window has closed or attendance is confirmed.' USING ERRCODE = '23514';
    END IF;
    IF NEW.status <> 'PENDING' OR NEW.decided_by IS NOT NULL OR NEW.decided_at IS NOT NULL THEN
      RAISE EXCEPTION 'Proxy requests must start pending RPDU approval.' USING ERRCODE = '23514';
    END IF;
  ELSE
    IF NEW.invitation_round <> OLD.invitation_round OR OLD.status <> 'PENDING' OR NEW.status NOT IN ('APPROVED','REJECTED')
      OR NEW.id <> OLD.id OR NEW.concept_proposal_id <> OLD.concept_proposal_id OR NEW.requested_by <> OLD.requested_by
      OR NEW.proxy_name <> OLD.proxy_name OR NEW.proxy_position <> OLD.proxy_position OR NEW.requested_at <> OLD.requested_at THEN
      RAISE EXCEPTION 'Only a pending proxy request can be decided; its details cannot change.' USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = NEW.decided_by AND role IN ('RPDU','ADMIN')) THEN
      RAISE EXCEPTION 'RPDU or ADMIN must decide the proxy request.' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- Both actions lock the concept before the invitation, matching proxy/verdict lock order.
create or replace function public.rpdu_reply_aihr_invitation(p_concept_id uuid, p_user_id uuid, p_version uuid, p_response text)
returns void language plpgsql security invoker set search_path = '' as $$
declare owner_id uuid; invitation public.aihr_invitations%rowtype;
begin
  select proponent_id into owner_id from public.concept_proposals where id = p_concept_id for update;
  if owner_id is distinct from p_user_id or p_user_id is null or p_response is null or p_response not in ('CONFIRMED','DECLINED') then
    raise exception 'Invitation not found.' using errcode = '23514';
  end if;
  select * into invitation from public.aihr_invitations where concept_proposal_id = p_concept_id for update;
  if not found or invitation.version is distinct from p_version or invitation.proponent_id is distinct from p_user_id
    or exists (select 1 from public.aihr_results where concept_proposal_id = p_concept_id)
    or exists (select 1 from public.detailed_proposals d where d.concept_proposal_id = p_concept_id and
      (d.technical_started_at is not null or d.status::text <> 'PENDING_ASSIGNMENT' or exists (select 1 from public.technical_reviews t where t.detailed_proposal_id = d.id))) then
    raise exception 'The invitation changed or responses are closed.' using errcode = '23514';
  end if;
  update public.aihr_invitations set confirmed_at = case when p_response = 'CONFIRMED' then statement_timestamp() end, declined_at = case when p_response = 'DECLINED' then statement_timestamp() end, version = gen_random_uuid(), updated_by = p_user_id, updated_at = statement_timestamp()
    where concept_proposal_id = p_concept_id;
end;
$$;

create or replace function public.rpdu_restart_aihr_invitation(p_concept_id uuid, p_actor_id uuid, p_version uuid, p_event_date date, p_event_time time, p_venue text, p_all_passers boolean)
returns public.aihr_invitations language plpgsql security invoker set search_path = '' as $$
declare invitation public.aihr_invitations%rowtype; result public.aihr_invitations%rowtype; owner_email text; owner_name text;
begin
  perform 1 from public.concept_proposals where id = p_concept_id for update;
  select * into invitation from public.aihr_invitations where concept_proposal_id = p_concept_id for update;
  if not found or invitation.version is distinct from p_version or p_event_date < (statement_timestamp() at time zone 'Asia/Manila')::date
    or p_event_date is null or p_event_time is null or length(btrim(p_venue)) not between 1 and 500
    or not exists (select 1 from public.users where id = p_actor_id and role in ('RPDU','ADMIN')) then
    raise exception 'The invitation changed or event details are invalid.' using errcode = '23514';
  end if;
  select lower(btrim(email)), concat_ws(' ', first_name, middle_name, last_name, suffix) into owner_email, owner_name from public.users where id = invitation.proponent_id;
  update public.aihr_invitations set
    round_number = invitation.round_number + 1, confirmed_at = null, declined_at = null, batch_required = coalesce(p_all_passers, false),
    history = invitation.history || jsonb_build_array(to_jsonb(invitation) - 'history'),
    recipients = jsonb_build_array(jsonb_build_object('name', owner_name, 'email', owner_email, 'status', 'not_sent', 'sentAt', null, 'messageId', null)),
    event_date = p_event_date, event_time = p_event_time, venue = btrim(p_venue),
    version = gen_random_uuid(), updated_by = p_actor_id, updated_at = statement_timestamp()
    where concept_proposal_id = p_concept_id returning * into result;
  return result;
end;
$$;

comment on column public.aihr_invitations.history is 'Immutable prior invitation rounds, including event details, delivery evidence and attendance confirmation. Proxy requests retain their invitation_round.';
revoke all on function public.rpdu_aihr_reply_deadline(jsonb), public.rpdu_aihr_call_ready(uuid), public.rpdu_reply_aihr_invitation(uuid,uuid,uuid,text), public.rpdu_restart_aihr_invitation(uuid,uuid,uuid,date,time,text,boolean) from public, anon, authenticated;
grant execute on function public.rpdu_aihr_reply_deadline(jsonb), public.rpdu_aihr_call_ready(uuid), public.rpdu_reply_aihr_invitation(uuid,uuid,uuid,text), public.rpdu_restart_aihr_invitation(uuid,uuid,uuid,date,time,text,boolean) to service_role;
notify pgrst, 'reload schema';
commit;
-- Roll back application code while retaining added columns, history and guards.
-- Do not drop round/history data or restore concept-wide proxy uniqueness after round two exists.
