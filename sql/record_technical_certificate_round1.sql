-- Certificate of Technical Review trigger, aligned with the REO gateway (2026-10-29).
-- Changes from the previous body: a proposal revision is optional (a proposal approved in round 1
-- has none); when one exists it must still carry both files and match the preview snapshot; and
-- only seats with status APPROVED count, mirroring canForwardToReo() in src/services/pipelineRules.js
-- and clearanceProblem() in src/services/technicalClearance.js.
CREATE OR REPLACE FUNCTION public.record_technical_certificate()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
DECLARE
  detail public.detailed_proposals%ROWTYPE;
  revision public.proposal_revisions%ROWTYPE;
  review_count integer;
  snapshot_has_revision boolean;
BEGIN
  IF NEW.template_code <> 'WMSU-RPDU-CERT-001.00' THEN RETURN NEW; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = NEW.issued_by AND role::text IN ('RPDU', 'ADMIN'))
    OR NEW.template_variables->>'headApprovalConfirmed' IS DISTINCT FROM 'true'
    OR COALESCE(btrim(NEW.template_variables->'signatories'->>'coordinator'), '') = '' THEN
    RAISE EXCEPTION 'RPDU Head approval and an authorized issuer are required.' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.preliminary_screenings s
    JOIN public.concept_proposals c ON c.id = s.proposal_id
    WHERE c.id = NEW.concept_proposal_id AND c.proponent_id = NEW.recipient_id AND s.decision::text = 'PASS') THEN
    RAISE EXCEPTION 'A passed screening and the proposal proponent as recipient are required.' USING ERRCODE = '23514';
  END IF;

  SELECT * INTO detail FROM public.detailed_proposals
    WHERE concept_proposal_id = NEW.concept_proposal_id FOR UPDATE;
  IF detail.id IS NULL OR COALESCE(btrim(detail.detailed_file_url), '') = '' THEN
    RAISE EXCEPTION 'A detailed proposal is required.' USING ERRCODE = '23514';
  END IF;

  -- A revision is optional (round-1 approvals have none). When the proposal has one, the latest
  -- must carry both files and be the one the preview was built from; when it has none, the
  -- preview must not claim one either.
  SELECT * INTO revision FROM public.proposal_revisions WHERE detailed_proposal_id = detail.id
    ORDER BY revision_number DESC, submitted_at DESC, id DESC LIMIT 1 FOR UPDATE;
  snapshot_has_revision := jsonb_typeof(NEW.template_variables->'revision') = 'object';
  IF revision.id IS NULL THEN
    IF snapshot_has_revision THEN
      RAISE EXCEPTION 'The latest revised proposal and revision history must match the preview.' USING ERRCODE = '23514';
    END IF;
  ELSIF COALESCE(btrim(revision.revised_file_url), '') = ''
    OR COALESCE(btrim(revision.revision_history_file_url), '') = ''
    OR NOT snapshot_has_revision
    OR revision.id::text IS DISTINCT FROM NEW.template_variables->'revision'->>'id'
    OR revision.revised_file_url IS DISTINCT FROM NEW.template_variables->'revision'->>'revised_file_url'
    OR revision.revision_history_file_url IS DISTINCT FROM NEW.template_variables->'revision'->>'revision_history_file_url' THEN
    RAISE EXCEPTION 'The latest revised proposal and revision history must match the preview.' USING ERRCODE = '23514';
  END IF;

  PERFORM 1 FROM public.technical_reviews WHERE detailed_proposal_id = detail.id FOR UPDATE;
  SELECT count(*) INTO review_count FROM public.technical_reviews WHERE detailed_proposal_id = detail.id;
  IF review_count <> 3 THEN
    RAISE EXCEPTION 'Exactly three technical reviews are required.' USING ERRCODE = '23514';
  END IF;
  -- Only Approval recommendations count, as in the REO gateway.
  SELECT count(DISTINCT r.evaluator_id) INTO review_count FROM public.technical_reviews r
    WHERE r.detailed_proposal_id = detail.id AND r.status::text = 'APPROVED'
      AND COALESCE(btrim(r.assessment_file_url), '') <> '' AND COALESCE(btrim(r.action_sheet_url), '') <> ''
      AND EXISTS (SELECT 1 FROM jsonb_to_recordset(NEW.template_variables->'technicalReviews')
        AS saved(id uuid, evaluator_id uuid, status text, updated_at timestamptz, assessment_file_url text, action_sheet_url text)
        WHERE saved.id = r.id AND saved.evaluator_id = r.evaluator_id AND saved.updated_at = r.updated_at
          AND saved.status = r.status::text
          AND saved.assessment_file_url = r.assessment_file_url AND saved.action_sheet_url = r.action_sheet_url);
  IF review_count <> 3 THEN
    RAISE EXCEPTION 'Three Approval recommendations with both files must match the preview.' USING ERRCODE = '23514';
  END IF;

  INSERT INTO public.technical_clearances (detailed_proposal_id, clearance_file_url, issued_by, issued_at)
    VALUES (detail.id, '/rpdu/letters?issued=' || NEW.id::text, NEW.issued_by, NEW.issued_at);
  RETURN NEW;
END;
$function$;
