-- Review/application required by C:/Projects/SE/rules.md. Do not run root schema.sql.
-- Existing records keep their documents, decisions, and timestamps. No seed/backfill.
BEGIN;

ALTER TABLE public.concept_proposals
  ADD COLUMN college_memo_file_url text,
  ADD COLUMN college_memo_file_name text,
  ADD COLUMN college_memo_file_size bigint CHECK (college_memo_file_size BETWEEN 1 AND 15728640);

CREATE TABLE public.aihr_presentations (
  concept_proposal_id uuid PRIMARY KEY REFERENCES public.concept_proposals(id),
  presented_on date NOT NULL,
  participants jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(participants) = 'array' AND jsonb_array_length(participants) <= 200),
  updated_by uuid NOT NULL REFERENCES public.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON COLUMN public.aihr_presentations.participants IS
  'Roster objects: stable UUID id, name, role, affiliation, status (PENDING/PRESENT/ABSENT/EXCUSED), note. Validated by staff API; never exposed to proponents/evaluators.';
ALTER TABLE public.aihr_presentations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.aihr_presentations FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.aihr_presentations TO service_role;

ALTER TABLE public.external_funding_requests
  ADD COLUMN title varchar(255),
  ADD COLUMN reference text CHECK (length(reference) <= 255),
  ADD COLUMN manuscript_path text,
  ADD COLUMN manuscript_name text,
  ADD COLUMN manuscript_size bigint CHECK (manuscript_size BETWEEN 1 AND 15728640),
  ADD COLUMN updated_by uuid REFERENCES public.users(id),
  ADD COLUMN updated_at timestamptz,
  ADD COLUMN cleared_by uuid REFERENCES public.users(id),
  ADD COLUMN cleared_at timestamptz,
  ADD COLUMN clearance_note text CHECK (length(clearance_note) <= 2000),
  ADD CONSTRAINT external_clearance_pair CHECK ((cleared_by IS NULL) = (cleared_at IS NULL));

ALTER TABLE public.detailed_proposals
  ALTER COLUMN concept_proposal_id DROP NOT NULL,
  ADD COLUMN external_funding_request_id uuid UNIQUE REFERENCES public.external_funding_requests(id),
  ADD COLUMN technical_started_at timestamptz,
  ADD CONSTRAINT detailed_proposal_source CHECK
    ((concept_proposal_id IS NOT NULL)::integer + (external_funding_request_id IS NOT NULL)::integer = 1);

CREATE TABLE public.proposal_manuscript_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detailed_proposal_id uuid NOT NULL REFERENCES public.detailed_proposals(id),
  version_number integer NOT NULL CHECK (version_number > 0),
  stage text NOT NULL CHECK (stage IN ('INITIAL_AIHR', 'POST_AIHR', 'EXTERNAL_INTAKE', 'LEGACY_CURRENT')),
  file_url text NOT NULL CHECK (length(btrim(file_url)) > 0),
  submitted_at timestamptz,
  submitted_by uuid REFERENCES public.users(id),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (detailed_proposal_id, version_number)
);
COMMENT ON COLUMN public.proposal_manuscript_versions.submitted_at IS
  'Original receipt timestamp when known; NULL remains unknown. recorded_at is when history was captured.';
ALTER TABLE public.proposal_manuscript_versions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.proposal_manuscript_versions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.proposal_manuscript_versions TO service_role;

ALTER TABLE public.official_letters
  ALTER COLUMN concept_proposal_id DROP NOT NULL,
  ADD COLUMN external_funding_request_id uuid REFERENCES public.external_funding_requests(id),
  ADD COLUMN superseded_at timestamptz,
  ADD CONSTRAINT official_letter_source CHECK
    ((concept_proposal_id IS NOT NULL)::integer + (external_funding_request_id IS NOT NULL)::integer = 1),
  DROP CONSTRAINT official_letters_template_code_check,
  ADD CONSTRAINT official_letters_template_code_check CHECK (template_code IN
    ('WMSU-RPDU-LET-001.01', 'WMSU-RPDU-LET-003.00', 'WMSU-RPDU-CERT-001.00', 'EN_BANC_NOTICE', 'AIHR_PASS_NOTICE'));
CREATE UNIQUE INDEX one_active_aihr_pass_notice
  ON public.official_letters (concept_proposal_id, recipient_id)
  WHERE template_code = 'AIHR_PASS_NOTICE' AND superseded_at IS NULL;
CREATE INDEX official_letters_external_request ON public.official_letters(external_funding_request_id)
  WHERE external_funding_request_id IS NOT NULL;

-- Match pipelineRules.isPlaceholderUrl against this project's actual storage origin.
CREATE FUNCTION public.rpdu_has_manuscript(file_url text) RETURNS boolean
LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT coalesce(file_url LIKE 'https://pirqttlfwbdxgudobhzr.supabase.co/storage/%', false);
$$;

CREATE FUNCTION public.rpdu_screening_lock_reason(concept_id uuid) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.detailed_proposals d WHERE d.concept_proposal_id = concept_id
    AND public.rpdu_has_manuscript(d.detailed_file_url)) THEN RETURN 'A detailed manuscript has been received.'; END IF;
  IF EXISTS (SELECT 1 FROM public.aihr_presentations WHERE concept_proposal_id = concept_id)
    THEN RETURN 'AIHR attendance has been recorded.'; END IF;
  IF EXISTS (SELECT 1 FROM public.aihr_results WHERE concept_proposal_id = concept_id)
    THEN RETURN 'An AIHR outcome has been recorded.'; END IF;
  IF EXISTS (SELECT 1 FROM public.en_banc_decisions WHERE concept_proposal_id = concept_id)
    THEN RETURN 'An en banc decision has been recorded.'; END IF;
  IF EXISTS (SELECT 1 FROM public.detailed_proposals d WHERE d.concept_proposal_id = concept_id AND
    (d.technical_started_at IS NOT NULL OR d.status::text <> 'PENDING_ASSIGNMENT' OR d.current_round > 1
      OR EXISTS (SELECT 1 FROM public.technical_reviews r WHERE r.detailed_proposal_id = d.id)
      OR EXISTS (SELECT 1 FROM public.proposal_revisions r WHERE r.detailed_proposal_id = d.id)
      OR EXISTS (SELECT 1 FROM public.detailed_proposal_status_history h WHERE h.detailed_proposal_id = d.id
        AND h.status::text <> 'PENDING_ASSIGNMENT')))
    THEN RETURN 'Technical-review activity exists.'; END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION public.rpdu_guard_screening() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE reason text; concept_id uuid;
BEGIN
  concept_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.proposal_id ELSE NEW.proposal_id END;
  IF TG_OP = 'UPDATE' AND NEW.proposal_id <> OLD.proposal_id THEN
    RAISE EXCEPTION 'Screening cannot be moved to another proposal.' USING ERRCODE = '23514';
  END IF;
  PERFORM 1 FROM public.concept_proposals WHERE id = concept_id FOR UPDATE;
  reason := public.rpdu_screening_lock_reason(concept_id);
  IF reason IS NOT NULL THEN
    RAISE EXCEPTION 'Screening is locked. % A separately authorized correction procedure is required.', reason USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER rpdu_guard_screening BEFORE INSERT OR UPDATE OR DELETE ON public.preliminary_screenings
  FOR EACH ROW EXECUTE FUNCTION public.rpdu_guard_screening();

CREATE FUNCTION public.rpdu_guard_aihr() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE concept_id uuid;
BEGIN
  concept_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.concept_proposal_id ELSE NEW.concept_proposal_id END;
  IF TG_OP = 'UPDATE' AND NEW.concept_proposal_id <> OLD.concept_proposal_id THEN
    RAISE EXCEPTION 'AIHR records cannot be moved to another proposal.' USING ERRCODE = '23514';
  END IF;
  PERFORM 1 FROM public.concept_proposals WHERE id = concept_id FOR UPDATE;
  IF TG_OP <> 'DELETE' AND (NOT EXISTS (SELECT 1 FROM public.preliminary_screenings
      WHERE proposal_id = concept_id AND decision = 'PASS') OR NOT EXISTS
      (SELECT 1 FROM public.detailed_proposals WHERE concept_proposal_id = concept_id AND public.rpdu_has_manuscript(detailed_file_url))) THEN
    RAISE EXCEPTION 'Screening PASS and a received detailed manuscript are required for AIHR.' USING ERRCODE = '23514';
  END IF;
  -- Attendance corrections do not change the outcome or dispatch notices.
  IF TG_TABLE_NAME <> 'aihr_presentations' THEN
    IF EXISTS (SELECT 1 FROM public.detailed_proposals d WHERE d.concept_proposal_id = concept_id AND
      (d.technical_started_at IS NOT NULL OR d.status::text <> 'PENDING_ASSIGNMENT' OR d.current_round > 1
        OR EXISTS (SELECT 1 FROM public.technical_reviews WHERE detailed_proposal_id = d.id)
        OR EXISTS (SELECT 1 FROM public.proposal_revisions WHERE detailed_proposal_id = d.id))) THEN
      RAISE EXCEPTION 'Technical review has already started.' USING ERRCODE = '23514';
    END IF;
    IF TG_TABLE_NAME = 'aihr_results' AND EXISTS (SELECT 1 FROM public.en_banc_decisions WHERE concept_proposal_id = concept_id) THEN
      RAISE EXCEPTION 'Withdraw the en banc decision before changing the AIHR outcome.' USING ERRCODE = '23514';
    END IF;
    IF TG_TABLE_NAME = 'en_banc_decisions' AND TG_OP <> 'DELETE' AND NOT EXISTS
      (SELECT 1 FROM public.aihr_results WHERE concept_proposal_id = concept_id AND verdict = 'CONDITIONALLY_APPROVED') THEN
      RAISE EXCEPTION 'Only conditional AIHR outcomes enter en banc.' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER rpdu_guard_aihr BEFORE INSERT OR UPDATE OR DELETE ON public.aihr_results
  FOR EACH ROW EXECUTE FUNCTION public.rpdu_guard_aihr();
CREATE TRIGGER rpdu_guard_en_banc BEFORE INSERT OR UPDATE OR DELETE ON public.en_banc_decisions
  FOR EACH ROW EXECUTE FUNCTION public.rpdu_guard_aihr();
CREATE TRIGGER rpdu_guard_attendance BEFORE INSERT OR UPDATE ON public.aihr_presentations
  FOR EACH ROW EXECUTE FUNCTION public.rpdu_guard_aihr();

CREATE FUNCTION public.rpdu_supersede_aihr_notice() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    UPDATE public.official_letters SET superseded_at = now() WHERE concept_proposal_id = OLD.concept_proposal_id
      AND template_code = 'AIHR_PASS_NOTICE' AND superseded_at IS NULL;
    RETURN OLD;
  END IF;
  IF (NEW.verdict, NEW.presented_on, NEW.remarks) IS DISTINCT FROM (OLD.verdict, OLD.presented_on, OLD.remarks) THEN
    UPDATE public.official_letters SET superseded_at = now() WHERE concept_proposal_id = OLD.concept_proposal_id
      AND template_code = 'AIHR_PASS_NOTICE' AND superseded_at IS NULL;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER rpdu_supersede_aihr_notice AFTER UPDATE OR DELETE ON public.aihr_results
  FOR EACH ROW EXECUTE FUNCTION public.rpdu_supersede_aihr_notice();

CREATE FUNCTION public.rpdu_guard_aihr_notice() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF NEW.template_code = 'AIHR_PASS_NOTICE' AND NEW.superseded_at IS NULL THEN
    PERFORM 1 FROM public.concept_proposals WHERE id = NEW.concept_proposal_id FOR UPDATE;
    IF NOT EXISTS (SELECT 1 FROM public.aihr_results WHERE concept_proposal_id = NEW.concept_proposal_id AND verdict = 'PASS') THEN
      RAISE EXCEPTION 'An active AIHR PASS notice requires a current PASS outcome.' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER rpdu_guard_aihr_notice BEFORE INSERT OR UPDATE ON public.official_letters
  FOR EACH ROW EXECUTE FUNCTION public.rpdu_guard_aihr_notice();

CREATE FUNCTION public.rpdu_guard_manuscript() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE previous_real boolean := false;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.concept_proposal_id IS DISTINCT FROM OLD.concept_proposal_id OR
       NEW.external_funding_request_id IS DISTINCT FROM OLD.external_funding_request_id OR NEW.proponent_id <> OLD.proponent_id THEN
      RAISE EXCEPTION 'A detailed proposal cannot change owner or source.' USING ERRCODE = '23514';
    END IF;
    IF NEW.detailed_file_url IS NOT DISTINCT FROM OLD.detailed_file_url THEN RETURN NEW; END IF;
    previous_real := public.rpdu_has_manuscript(OLD.detailed_file_url);
    IF OLD.technical_started_at IS NOT NULL OR OLD.status::text <> 'PENDING_ASSIGNMENT' OR OLD.current_round > 1
       OR EXISTS (SELECT 1 FROM public.technical_reviews WHERE detailed_proposal_id = OLD.id)
       OR EXISTS (SELECT 1 FROM public.proposal_revisions WHERE detailed_proposal_id = OLD.id)
       OR EXISTS (SELECT 1 FROM public.detailed_proposal_status_history WHERE detailed_proposal_id = OLD.id AND status::text <> 'PENDING_ASSIGNMENT') THEN
      RAISE EXCEPTION 'The manuscript is locked for technical review. Use the technical revision process.' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF previous_real AND NOT public.rpdu_has_manuscript(NEW.detailed_file_url) THEN
    RAISE EXCEPTION 'A received manuscript cannot be replaced with a placeholder.' USING ERRCODE = '23514';
  END IF;
  IF NEW.concept_proposal_id IS NOT NULL THEN
    PERFORM 1 FROM public.concept_proposals WHERE id = NEW.concept_proposal_id FOR UPDATE;
    IF public.rpdu_has_manuscript(NEW.detailed_file_url) AND NOT EXISTS
      (SELECT 1 FROM public.preliminary_screenings WHERE proposal_id = NEW.concept_proposal_id AND decision = 'PASS') THEN
      RAISE EXCEPTION 'Screening PASS is required before receiving a manuscript.' USING ERRCODE = '23514';
    END IF;
    IF previous_real AND NOT EXISTS (SELECT 1 FROM public.aihr_results a LEFT JOIN public.en_banc_decisions e
        ON e.concept_proposal_id = a.concept_proposal_id WHERE a.concept_proposal_id = NEW.concept_proposal_id
        AND (a.verdict = 'PASS' OR (a.verdict = 'CONDITIONALLY_APPROVED' AND e.outcome = 'APPROVED_FOR_IMPLEMENTATION'))) THEN
      RAISE EXCEPTION 'AIHR and any required en banc clearance are required for an updated manuscript.' USING ERRCODE = '23514';
    END IF;
  ELSE
    PERFORM 1 FROM public.external_funding_requests WHERE id = NEW.external_funding_request_id FOR UPDATE;
    IF NOT EXISTS (SELECT 1 FROM public.external_funding_requests WHERE id = NEW.external_funding_request_id
        AND proponent_id = NEW.proponent_id AND cleared_at IS NOT NULL AND nullif(btrim(title), '') IS NOT NULL
        AND nullif(manuscript_path, '') IS NOT NULL) THEN
      RAISE EXCEPTION 'A complete external packet and Head clearance are required.' USING ERRCODE = '23514';
    END IF;
    IF previous_real THEN RAISE EXCEPTION 'A cleared external packet cannot be replaced.' USING ERRCODE = '23514'; END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER rpdu_guard_manuscript BEFORE INSERT OR UPDATE OF detailed_file_url, concept_proposal_id, external_funding_request_id, proponent_id
  ON public.detailed_proposals FOR EACH ROW EXECUTE FUNCTION public.rpdu_guard_manuscript();

CREATE FUNCTION public.rpdu_archive_manuscript() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE last_version integer; previous_real boolean := false;
BEGIN
  IF NOT public.rpdu_has_manuscript(NEW.detailed_file_url) THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.detailed_file_url IS NOT DISTINCT FROM OLD.detailed_file_url THEN RETURN NEW; END IF;
    previous_real := public.rpdu_has_manuscript(OLD.detailed_file_url);
  END IF;
  SELECT coalesce(max(version_number), 0) INTO last_version FROM public.proposal_manuscript_versions WHERE detailed_proposal_id = NEW.id;
  IF previous_real AND last_version = 0 THEN
    INSERT INTO public.proposal_manuscript_versions(detailed_proposal_id, version_number, stage, file_url, submitted_at, submitted_by)
      VALUES (NEW.id, 1, 'LEGACY_CURRENT', OLD.detailed_file_url, OLD.submitted_at, OLD.proponent_id);
    last_version := 1;
  END IF;
  INSERT INTO public.proposal_manuscript_versions(detailed_proposal_id, version_number, stage, file_url, submitted_at, submitted_by)
    VALUES (NEW.id, last_version + 1,
      CASE WHEN NEW.external_funding_request_id IS NOT NULL THEN 'EXTERNAL_INTAKE' WHEN previous_real THEN 'POST_AIHR' ELSE 'INITIAL_AIHR' END,
      NEW.detailed_file_url, NEW.submitted_at, NEW.proponent_id);
  RETURN NEW;
END;
$$;
CREATE TRIGGER rpdu_archive_manuscript AFTER INSERT OR UPDATE OF detailed_file_url ON public.detailed_proposals
  FOR EACH ROW EXECUTE FUNCTION public.rpdu_archive_manuscript();

CREATE FUNCTION public.rpdu_guard_assignment() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE proposal public.detailed_proposals;
BEGIN
  SELECT * INTO proposal FROM public.detailed_proposals WHERE id = NEW.detailed_proposal_id FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = NEW.assigned_by AND
    (role = 'ADMIN' OR (role = 'RPDU' AND is_rpdu_head))) THEN
    RAISE EXCEPTION 'RPDU Head or ADMIN must make the final reviewer assignment.' USING ERRCODE = '23514';
  END IF;
  IF NOT public.rpdu_has_manuscript(proposal.detailed_file_url) THEN
    RAISE EXCEPTION 'Receive the manuscript before assigning reviewers.' USING ERRCODE = '23514';
  END IF;
  IF proposal.concept_proposal_id IS NOT NULL THEN
    PERFORM 1 FROM public.concept_proposals WHERE id = proposal.concept_proposal_id FOR UPDATE;
    IF NOT EXISTS (SELECT 1 FROM public.preliminary_screenings s JOIN public.aihr_results a ON a.concept_proposal_id = s.proposal_id
      LEFT JOIN public.en_banc_decisions e ON e.concept_proposal_id = s.proposal_id
      WHERE s.proposal_id = proposal.concept_proposal_id AND s.decision = 'PASS'
      AND (a.verdict = 'PASS' OR (a.verdict = 'CONDITIONALLY_APPROVED' AND e.outcome = 'APPROVED_FOR_IMPLEMENTATION'))) THEN
      RAISE EXCEPTION 'AIHR and any required en banc clearance are required before technical review.' USING ERRCODE = '23514';
    END IF;
  ELSE
    PERFORM 1 FROM public.external_funding_requests WHERE id = proposal.external_funding_request_id FOR UPDATE;
    IF NOT EXISTS (SELECT 1 FROM public.external_funding_requests WHERE id = proposal.external_funding_request_id AND cleared_at IS NOT NULL) THEN
      RAISE EXCEPTION 'External Head clearance is required.' USING ERRCODE = '23514';
    END IF;
  END IF;
  UPDATE public.detailed_proposals SET technical_started_at = coalesce(technical_started_at, now()) WHERE id = proposal.id;
  RETURN NEW;
END;
$$;
CREATE TRIGGER rpdu_guard_assignment BEFORE INSERT OR UPDATE OF detailed_proposal_id, evaluator_id, assigned_by ON public.technical_reviews
  FOR EACH ROW EXECUTE FUNCTION public.rpdu_guard_assignment();

CREATE FUNCTION public.rpdu_guard_external_packet() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF OLD.cleared_at IS NOT NULL AND (NEW.title IS DISTINCT FROM OLD.title OR NEW.reference IS DISTINCT FROM OLD.reference
    OR NEW.manuscript_path IS DISTINCT FROM OLD.manuscript_path OR NEW.manuscript_name IS DISTINCT FROM OLD.manuscript_name
    OR NEW.request_form_path IS DISTINCT FROM OLD.request_form_path OR NEW.approval_letter_path IS DISTINCT FROM OLD.approval_letter_path
    OR NEW.proponent_id <> OLD.proponent_id OR NEW.cleared_by IS DISTINCT FROM OLD.cleared_by OR NEW.cleared_at IS DISTINCT FROM OLD.cleared_at) THEN
    RAISE EXCEPTION 'The external packet is locked after Head clearance.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER rpdu_guard_external_packet BEFORE UPDATE ON public.external_funding_requests
  FOR EACH ROW EXECUTE FUNCTION public.rpdu_guard_external_packet();

CREATE FUNCTION public.rpdu_clear_external(request_id uuid, actor_id uuid, note text DEFAULT '') RETURNS uuid
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE packet public.external_funding_requests; proposal_id uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = actor_id AND (role = 'ADMIN' OR (role = 'RPDU' AND is_rpdu_head))) THEN
    RAISE EXCEPTION 'RPDU Head or ADMIN clearance is required.' USING ERRCODE = '42501';
  END IF;
  IF length(coalesce(note, '')) > 2000 THEN RAISE EXCEPTION 'Clearance note exceeds 2000 characters.' USING ERRCODE = '22023'; END IF;
  SELECT * INTO packet FROM public.external_funding_requests WHERE id = request_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'External request not found.' USING ERRCODE = 'P0002'; END IF;
  SELECT id INTO proposal_id FROM public.detailed_proposals WHERE external_funding_request_id = request_id;
  IF proposal_id IS NOT NULL THEN RETURN proposal_id; END IF;
  IF nullif(btrim(packet.title), '') IS NULL OR nullif(packet.manuscript_path, '') IS NULL OR
    nullif(packet.request_form_path, '') IS NULL OR nullif(packet.approval_letter_path, '') IS NULL THEN
    RAISE EXCEPTION 'Complete the proposal title and all three documents before clearance.' USING ERRCODE = '23514';
  END IF;
  -- Paths are generated by the backend under this request's UUID; never accept a caller's manuscript URL.
  IF packet.manuscript_path NOT LIKE 'external-funding/' || request_id::text || '/%' OR
    packet.manuscript_path ~ '[^a-zA-Z0-9/._-]' OR packet.manuscript_path LIKE '%..%' THEN
    RAISE EXCEPTION 'Invalid stored manuscript path.' USING ERRCODE = '23514';
  END IF;
  UPDATE public.external_funding_requests SET cleared_by = actor_id, cleared_at = now(), clearance_note = coalesce(note, ''),
    updated_by = actor_id, updated_at = now() WHERE id = request_id;
  INSERT INTO public.detailed_proposals(external_funding_request_id, proponent_id, detailed_file_url, submitted_at)
    VALUES (request_id, packet.proponent_id,
      'https://pirqttlfwbdxgudobhzr.supabase.co/storage/v1/object/authenticated/proposals/' || packet.manuscript_path, packet.submitted_at)
    RETURNING id INTO proposal_id;
  INSERT INTO public.detailed_proposal_status_history(detailed_proposal_id, status, round, note, changed_by)
    VALUES (proposal_id, 'PENDING_ASSIGNMENT', 1, 'External proposal cleared by Head/ADMIN for technical review.', actor_id);
  RETURN proposal_id;
END;
$$;

-- Function bodies use invoker rights; only the trusted backend can call them.
REVOKE ALL ON FUNCTION public.rpdu_has_manuscript(text), public.rpdu_screening_lock_reason(uuid),
  public.rpdu_guard_screening(), public.rpdu_guard_aihr(), public.rpdu_guard_manuscript(),
  public.rpdu_archive_manuscript(), public.rpdu_guard_assignment(), public.rpdu_guard_external_packet(),
  public.rpdu_clear_external(uuid, uuid, text), public.rpdu_supersede_aihr_notice(), public.rpdu_guard_aihr_notice() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpdu_has_manuscript(text), public.rpdu_screening_lock_reason(uuid),
  public.rpdu_guard_screening(), public.rpdu_guard_aihr(), public.rpdu_guard_manuscript(),
  public.rpdu_archive_manuscript(), public.rpdu_guard_assignment(), public.rpdu_guard_external_packet(),
  public.rpdu_clear_external(uuid, uuid, text), public.rpdu_supersede_aihr_notice(), public.rpdu_guard_aihr_notice() TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
