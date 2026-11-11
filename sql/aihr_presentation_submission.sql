-- Apply before the updated backend. Additive presentation columns preserve invitation history and existing rounds.
begin;

alter table public.aihr_invitations
  add column if not exists presentation_file_url text check (presentation_file_url is null or length(btrim(presentation_file_url)) > 0),
  add column if not exists presentation_file_name text check (presentation_file_name is null or length(btrim(presentation_file_name)) between 1 and 255),
  add column if not exists presentation_file_size integer check (presentation_file_size is null or (presentation_file_size > 0 and presentation_file_size <= 15728640)),
  add column if not exists presentation_submitted_at timestamptz;

alter table public.aihr_invitations
  drop constraint if exists aihr_invitations_presentation_complete;

alter table public.aihr_invitations
  add constraint aihr_invitations_presentation_complete check (
    (presentation_file_url is null and presentation_file_name is null and presentation_file_size is null and presentation_submitted_at is null)
    or (presentation_file_url is not null and presentation_file_name is not null and presentation_file_size is not null and presentation_submitted_at is not null)
  );

update storage.buckets
set public = false,
    allowed_mime_types = array[
      'application/pdf', 'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.ms-powerpoint',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'image/jpeg', 'image/png', 'image/webp', 'image/gif'
    ]
where id = 'proposals';

create or replace function public.rpdu_guard_aihr_invitation() returns trigger
language plpgsql security invoker set search_path = '' as $$
declare recipient jsonb; old_recipient jsonb;
begin
  if tg_op = 'UPDATE' and (new.concept_proposal_id <> old.concept_proposal_id or new.created_by <> old.created_by or new.created_at <> old.created_at) then
    raise exception 'Invitation ownership cannot change.' using errcode = '23514';
  end if;
  if not exists (select 1 from public.preliminary_screenings where proposal_id = new.concept_proposal_id and decision = 'PASS')
    or not exists (select 1 from public.detailed_proposals where concept_proposal_id = new.concept_proposal_id and public.rpdu_has_manuscript(detailed_file_url)) then
    raise exception 'Screening PASS and a detailed manuscript are required before inviting participants.' using errcode = '23514';
  end if;
  if jsonb_typeof(new.recipients) <> 'array' or jsonb_array_length(new.recipients) not between 1 and 50 then
    raise exception 'The invitation requires between 1 and 50 recipients.' using errcode = '23514';
  end if;
  if (select count(distinct lower(r->>'email')) from jsonb_array_elements(new.recipients) r) <> jsonb_array_length(new.recipients) then
    raise exception 'Invitation recipients must have distinct email addresses.' using errcode = '23514';
  end if;
  for recipient in select * from jsonb_array_elements(new.recipients) loop
    if coalesce(length(btrim(recipient->>'name')), 0) not between 1 and 200
      or coalesce(length(btrim(recipient->>'email')), 0) not between 3 and 254
      or coalesce(recipient->>'status', '') not in ('not_sent', 'sending', 'sent', 'failed', 'uncertain') then
      raise exception 'Invalid invitation recipient.' using errcode = '23514';
    end if;
    if recipient->>'status' = 'sent' and (coalesce(length(recipient->>'messageId'), 0) = 0 or coalesce(length(recipient->>'sentAt'), 0) = 0) then
      raise exception 'Sent invitations require mail acceptance evidence.' using errcode = '23514';
    end if;
  end loop;
  if tg_op = 'INSERT' or (tg_op = 'UPDATE' and (new.round_number <> old.round_number or
    (new.recipients is distinct from old.recipients and exists (select 1 from jsonb_array_elements(new.recipients) r where r->>'status' = 'sending')))) then
    if new.batch_required and not public.rpdu_aihr_call_ready(new.concept_proposal_id) then
      raise exception 'Every screening passer in this call must submit the detailed proposal before invitations.' using errcode = '23514';
    end if;
  end if;
  if tg_op = 'INSERT' then
    if new.round_number <> 1 or new.confirmed_at is not null or new.declined_at is not null or new.history <> '[]'::jsonb
      or new.presentation_file_url is not null or new.presentation_file_name is not null or new.presentation_file_size is not null or new.presentation_submitted_at is not null then
      raise exception 'New invitations start at round one without responses or history.' using errcode = '23514';
    end if;
    if exists (select 1 from jsonb_array_elements(new.recipients) r where r->>'status' <> 'not_sent') then
      raise exception 'Save an unsent invitation before dispatch.' using errcode = '23514';
    end if;
  else
    if new.round_number <> old.round_number then
      if new.round_number <> old.round_number + 1 or old.proponent_id is null or old.confirmed_at is not null or old.declined_at is not null
        or public.rpdu_aihr_reply_deadline(old.recipients) is null
        or public.rpdu_aihr_reply_deadline(old.recipients) > statement_timestamp()
        or new.confirmed_at is not null or new.declined_at is not null or new.proponent_id is distinct from old.proponent_id
        or new.presentation_file_url is distinct from old.presentation_file_url
        or new.presentation_file_name is distinct from old.presentation_file_name
        or new.presentation_file_size is distinct from old.presentation_file_size
        or new.presentation_submitted_at is distinct from old.presentation_submitted_at
        or new.history is distinct from (old.history || jsonb_build_array(to_jsonb(old) - 'history'))
        or new.version = old.version
        or exists (select 1 from jsonb_array_elements(new.recipients) r where r->>'status' <> 'not_sent')
        or exists (select 1 from public.aihr_results where concept_proposal_id = new.concept_proposal_id)
        or exists (select 1 from public.detailed_proposals d where d.concept_proposal_id = new.concept_proposal_id
          and (d.technical_started_at is not null or d.status::text <> 'PENDING_ASSIGNMENT' or exists (select 1 from public.technical_reviews t where t.detailed_proposal_id = d.id)))
        or not exists (select 1 from public.users where id = new.updated_by and role in ('RPDU','ADMIN')) then
        raise exception 'Only expired unanswered or proxy invitations may start another round; preserve the prior invitation.' using errcode = '23514';
      end if;
      return new;
    end if;
    if new.history is distinct from old.history then
      raise exception 'Invitation history cannot change.' using errcode = '23514';
    end if;
    if new.confirmed_at is distinct from old.confirmed_at or new.declined_at is distinct from old.declined_at then
      if old.confirmed_at is not null or old.declined_at is not null or (new.confirmed_at is null and new.declined_at is null) or (new.confirmed_at is not null and new.declined_at is not null) or new.updated_by is distinct from old.proponent_id
        or new.version = old.version or public.rpdu_aihr_reply_deadline(old.recipients) is null
        or public.rpdu_aihr_reply_deadline(old.recipients) <= statement_timestamp()
        or exists (select 1 from public.aihr_proxy_requests p where p.concept_proposal_id = new.concept_proposal_id and p.invitation_round = new.round_number and p.status in ('PENDING','APPROVED')) then
        raise exception 'Attendance confirmation requires an unanswered invitation within its reply window.' using errcode = '23514';
      end if;
      if new.confirmed_at is not null then new.confirmed_at := statement_timestamp(); else new.declined_at := statement_timestamp(); end if;
    end if;
    if new.presentation_file_url is distinct from old.presentation_file_url
      or new.presentation_file_name is distinct from old.presentation_file_name
      or new.presentation_file_size is distinct from old.presentation_file_size
      or new.presentation_submitted_at is distinct from old.presentation_submitted_at then
      if old.proponent_id is null or new.updated_by is distinct from old.proponent_id
        or new.version = old.version or public.rpdu_aihr_reply_deadline(old.recipients) is null
        or old.declined_at is not null
        or (public.rpdu_aihr_reply_deadline(old.recipients) <= statement_timestamp()
          and old.confirmed_at is null
          and not exists (select 1 from public.aihr_proxy_requests p where p.concept_proposal_id = new.concept_proposal_id and p.invitation_round = new.round_number and p.status = 'APPROVED'))
        or new.confirmed_at is distinct from old.confirmed_at or new.declined_at is distinct from old.declined_at
        or not public.rpdu_has_manuscript(new.presentation_file_url)
        or coalesce(length(btrim(new.presentation_file_name)), 0) not between 1 and 255
        or coalesce(new.presentation_file_size, 0) not between 1 and 15728640
        or exists (select 1 from public.aihr_results where concept_proposal_id = new.concept_proposal_id)
        or exists (select 1 from public.detailed_proposals d where d.concept_proposal_id = new.concept_proposal_id
          and (d.technical_started_at is not null or d.status::text <> 'PENDING_ASSIGNMENT' or exists (select 1 from public.technical_reviews t where t.detailed_proposal_id = d.id))) then
        raise exception 'Presentation submission requires an active or confirmed invitation before the AIHR verdict is recorded.' using errcode = '23514';
      end if;
      new.presentation_submitted_at := statement_timestamp();
    end if;
    -- No row lock on the concept here: verdict guards already lock it before reading this row.
    if exists (select 1 from jsonb_array_elements(old.recipients) r where r->>'status' in ('sending','sent','uncertain')) then
      if new.title <> old.title or new.event_date <> old.event_date or new.event_time <> old.event_time or new.venue <> old.venue or new.batch_required is distinct from old.batch_required
        or jsonb_array_length(new.recipients) <> jsonb_array_length(old.recipients) then
        raise exception 'Sent invitation details are locked.' using errcode = '23514';
      end if;
      for old_recipient in select * from jsonb_array_elements(old.recipients) loop
        select r into recipient from jsonb_array_elements(new.recipients) r where r->>'email' = old_recipient->>'email';
        if recipient is null or recipient->>'name' is distinct from old_recipient->>'name'
          or (old_recipient->>'status' in ('sent','uncertain') and recipient is distinct from old_recipient) then
          raise exception 'Sent or uncertain recipient evidence cannot be replaced.' using errcode = '23514';
        end if;
      end loop;
    end if;
  end if;
  return new;
end;
$$;

notify pgrst, 'reload schema';
commit;

