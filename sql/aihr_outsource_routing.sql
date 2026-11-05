-- AIHR routing decision: new verdicts are CONDITIONALLY_APPROVED or FAIL.
-- A conditional OUTSOURCE route closes the internal workflow and preserves its documents for staff access.

ALTER TYPE public.detailed_proposal_status ADD VALUE IF NOT EXISTS 'OUTSOURCED';

CREATE OR REPLACE FUNCTION public.guard_proposal_funding_classification()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.funding_classification IS NOT DISTINCT FROM OLD.funding_classification THEN RETURN NEW; END IF;
  IF OLD.status::text IN ('APPROVED', 'REJECTED', 'FORWARDED_TO_REO', 'OUTSOURCED')
     OR NEW.status::text IN ('APPROVED', 'REJECTED', 'FORWARDED_TO_REO') THEN
    RAISE EXCEPTION 'Funding classification is locked once proposal processing is closed.' USING ERRCODE = '23514';
  END IF;
  IF NEW.funding_classification IS NULL AND NOT EXISTS (
    SELECT 1 FROM public.aihr_results WHERE concept_proposal_id = OLD.concept_proposal_id AND verdict = 'FAIL'
  ) THEN
    RAISE EXCEPTION 'A chosen funding classification cannot be cleared.' USING ERRCODE = '23514';
  END IF;
  IF OLD.funding_classification IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.technical_reviews WHERE detailed_proposal_id = OLD.id
  ) THEN
    RAISE EXCEPTION 'Funding classification cannot change after evaluators are assigned.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.rpdu_validate_aihr_verdict_value()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.verdict = 'PASS' AND (TG_OP = 'INSERT' OR OLD.verdict IS DISTINCT FROM 'PASS') THEN
    RAISE EXCEPTION 'Choose CONDITIONALLY_APPROVED or FAIL for the AIHR verdict.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS rpdu_validate_aihr_verdict_value ON public.aihr_results;
CREATE TRIGGER rpdu_validate_aihr_verdict_value
BEFORE INSERT OR UPDATE OF verdict ON public.aihr_results
FOR EACH ROW EXECUTE FUNCTION public.rpdu_validate_aihr_verdict_value();

CREATE OR REPLACE FUNCTION public.rpdu_block_outsourced_en_banc()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.detailed_proposals
    WHERE concept_proposal_id = NEW.concept_proposal_id AND funding_classification = 'OUTSOURCE'
  ) THEN
    RAISE EXCEPTION 'Outsourced proposals do not enter en banc deliberation.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS rpdu_block_outsourced_en_banc ON public.en_banc_decisions;
CREATE TRIGGER rpdu_block_outsourced_en_banc
BEFORE INSERT OR UPDATE ON public.en_banc_decisions
FOR EACH ROW EXECUTE FUNCTION public.rpdu_block_outsourced_en_banc();

CREATE OR REPLACE FUNCTION public.rpdu_block_outsourced_technical_review()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.detailed_proposals
    WHERE id = NEW.detailed_proposal_id AND (funding_classification = 'OUTSOURCE' OR status::text = 'OUTSOURCED')
  ) THEN
    RAISE EXCEPTION 'Outsourced proposals do not enter technical review.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS rpdu_block_outsourced_technical_review ON public.technical_reviews;
CREATE TRIGGER rpdu_block_outsourced_technical_review
BEFORE INSERT OR UPDATE OF detailed_proposal_id ON public.technical_reviews
FOR EACH ROW EXECUTE FUNCTION public.rpdu_block_outsourced_technical_review();

CREATE OR REPLACE FUNCTION public.rpdu_record_aihr_verdict(
  concept_id uuid,
  actor_id uuid,
  verdict_value public.aihr_verdict,
  funding_classification_value text,
  score_value numeric,
  presented_on_value date,
  remarks_value text,
  scoresheet_url_value text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  proposal public.detailed_proposals%ROWTYPE;
  previous_status text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.users WHERE id = actor_id AND role IN ('RPDU', 'ADMIN')
  ) THEN
    RAISE EXCEPTION 'RPDU or ADMIN access is required.' USING ERRCODE = '42501';
  END IF;
  IF verdict_value::text NOT IN ('CONDITIONALLY_APPROVED', 'FAIL') THEN
    RAISE EXCEPTION 'Choose CONDITIONALLY_APPROVED or FAIL for the AIHR verdict.' USING ERRCODE = '23514';
  END IF;
  IF verdict_value = 'CONDITIONALLY_APPROVED' AND funding_classification_value NOT IN ('INSTITUTIONAL', 'OUTSOURCE') THEN
    RAISE EXCEPTION 'Choose INSTITUTIONAL or OUTSOURCE for a conditionally approved proposal.' USING ERRCODE = '23514';
  END IF;
  IF verdict_value = 'FAIL' AND funding_classification_value IS NOT NULL THEN
    RAISE EXCEPTION 'Failed proposals cannot have a funding classification.' USING ERRCODE = '23514';
  END IF;

  PERFORM 1 FROM public.concept_proposals WHERE id = concept_id FOR UPDATE;
  SELECT * INTO proposal FROM public.detailed_proposals WHERE concept_proposal_id = concept_id FOR UPDATE;
  IF NOT FOUND OR NOT public.rpdu_has_manuscript(proposal.detailed_file_url) THEN
    RAISE EXCEPTION 'A received detailed proposal is required.' USING ERRCODE = '23514';
  END IF;
  previous_status := proposal.status::text;
  IF previous_status <> 'PENDING_ASSIGNMENT' OR proposal.technical_started_at IS NOT NULL
     OR EXISTS (SELECT 1 FROM public.technical_reviews WHERE detailed_proposal_id = proposal.id)
     OR EXISTS (SELECT 1 FROM public.proposal_revisions WHERE detailed_proposal_id = proposal.id) THEN
    RAISE EXCEPTION 'The AIHR routing decision is locked after proposal processing starts.' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM public.en_banc_decisions WHERE concept_proposal_id = concept_id) THEN
    RAISE EXCEPTION 'Withdraw the en banc decision before changing the AIHR outcome.' USING ERRCODE = '23514';
  END IF;

  INSERT INTO public.aihr_results(
    concept_proposal_id, verdict, score, presented_on, remarks, scoresheet_file_url, logged_by, logged_at, updated_at
  ) VALUES (
    concept_id, verdict_value, score_value, presented_on_value, coalesce(remarks_value, ''), scoresheet_url_value, actor_id, now(), now()
  ) ON CONFLICT (concept_proposal_id) DO UPDATE SET
    verdict = EXCLUDED.verdict,
    score = EXCLUDED.score,
    presented_on = EXCLUDED.presented_on,
    remarks = EXCLUDED.remarks,
    scoresheet_file_url = EXCLUDED.scoresheet_file_url,
    logged_by = EXCLUDED.logged_by,
    updated_at = now();

  UPDATE public.detailed_proposals SET
    funding_classification = CASE WHEN verdict_value = 'CONDITIONALLY_APPROVED' THEN funding_classification_value ELSE NULL END,
    status = CASE WHEN funding_classification_value = 'OUTSOURCE'
      THEN 'OUTSOURCED'::text::public.detailed_proposal_status
      ELSE 'PENDING_ASSIGNMENT'::text::public.detailed_proposal_status END,
    updated_at = now()
  WHERE id = proposal.id;

  IF funding_classification_value = 'OUTSOURCE' THEN
    INSERT INTO public.detailed_proposal_status_history(detailed_proposal_id, status, round, note, changed_by)
    VALUES (proposal.id, 'OUTSOURCED'::text::public.detailed_proposal_status, proposal.current_round,
      'RPDU routed the conditionally approved proposal for endorsement outside the university system.', actor_id);
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.rpdu_record_aihr_verdict(uuid, uuid, public.aihr_verdict, text, numeric, date, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpdu_record_aihr_verdict(uuid, uuid, public.aihr_verdict, text, numeric, date, text, text)
  TO service_role;

REVOKE INSERT, UPDATE ON public.aihr_results FROM service_role;
REVOKE ALL ON FUNCTION public.rpdu_validate_aihr_verdict_value(), public.rpdu_block_outsourced_en_banc(), public.rpdu_block_outsourced_technical_review()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpdu_validate_aihr_verdict_value(), public.rpdu_block_outsourced_en_banc(), public.rpdu_block_outsourced_technical_review()
  TO postgres, service_role;
