-- Review before live application. Supplements rpdu_steps_1_6.sql after the team's anonymity columns.
BEGIN;

CREATE FUNCTION public.rpdu_guard_anonymity_assignment() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE checked_at timestamptz; seats integer;
BEGIN
  -- Same row lock as manuscript replacement and the existing assignment guard.
  SELECT anonymity_checked_at INTO checked_at FROM public.detailed_proposals
    WHERE id = NEW.detailed_proposal_id FOR UPDATE;
  SELECT count(*) INTO seats FROM public.technical_reviews
    WHERE detailed_proposal_id = NEW.detailed_proposal_id AND id IS DISTINCT FROM NEW.id;
  IF seats >= 3 THEN
    RAISE EXCEPTION 'Maximum of 3 evaluators already assigned.' USING ERRCODE = '23514';
  END IF;
  IF seats >= 2 AND checked_at IS NULL THEN
    RAISE EXCEPTION 'RPDU must check manuscript anonymity before the third evaluator is assigned.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER rpdu_guard_anonymity_assignment BEFORE INSERT OR UPDATE OF detailed_proposal_id, evaluator_id
  ON public.technical_reviews FOR EACH ROW EXECUTE FUNCTION public.rpdu_guard_anonymity_assignment();

CREATE FUNCTION public.rpdu_reset_manuscript_anonymity() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF NEW.detailed_file_url IS DISTINCT FROM OLD.detailed_file_url THEN
    NEW.anonymity_checked_by := NULL;
    NEW.anonymity_checked_at := NULL;
    -- Never carry an old file's attestation onto a replacement.
    IF NEW.anonymity_attested_at IS NOT DISTINCT FROM OLD.anonymity_attested_at THEN
      NEW.anonymity_attested_at := NULL;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER rpdu_reset_manuscript_anonymity BEFORE UPDATE OF detailed_file_url
  ON public.detailed_proposals FOR EACH ROW EXECUTE FUNCTION public.rpdu_reset_manuscript_anonymity();

CREATE OR REPLACE FUNCTION public.rpdu_guard_aihr_notice() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF NEW.template_code = 'AIHR_PASS_NOTICE' AND NEW.superseded_at IS NULL THEN
    PERFORM 1 FROM public.concept_proposals WHERE id = NEW.concept_proposal_id FOR UPDATE;
    IF NOT EXISTS (SELECT 1 FROM public.aihr_results WHERE concept_proposal_id = NEW.concept_proposal_id
      AND verdict = 'PASS'
      AND presented_on::text IS NOT DISTINCT FROM NEW.template_variables->>'presentedOn'
      AND COALESCE(remarks, '') = COALESCE(NEW.template_variables->>'remarks', '')) THEN
      RAISE EXCEPTION 'The AIHR outcome changed. Refresh before issuing its notice.' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.rpdu_guard_anonymity_assignment(), public.rpdu_reset_manuscript_anonymity() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpdu_guard_anonymity_assignment(), public.rpdu_reset_manuscript_anonymity() TO service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;
