BEGIN;

CREATE OR REPLACE FUNCTION public.guard_proposal_funding_classification()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF NEW.funding_classification IS NOT DISTINCT FROM OLD.funding_classification THEN
    RETURN NEW;
  END IF;
  IF OLD.status::text IN ('APPROVED', 'REJECTED', 'FORWARDED_TO_REO')
     OR NEW.status::text IN ('APPROVED', 'REJECTED', 'FORWARDED_TO_REO') THEN
    RAISE EXCEPTION 'Funding classification is locked once technical review is closed.' USING ERRCODE = '23514';
  END IF;
  IF NEW.funding_classification IS NULL THEN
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

CREATE OR REPLACE FUNCTION public.guard_review_funding_classification()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  classification text;
BEGIN
  -- Share the proposal row lock with classification updates to close the first-assignment race.
  SELECT funding_classification INTO classification
    FROM public.detailed_proposals WHERE id = NEW.detailed_proposal_id FOR UPDATE;
  IF FOUND AND classification IS NULL THEN
    RAISE EXCEPTION 'Set the proposal funding classification before assigning evaluators.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_proposal_funding_classification ON public.detailed_proposals;
CREATE TRIGGER guard_proposal_funding_classification
BEFORE UPDATE OF funding_classification ON public.detailed_proposals
FOR EACH ROW EXECUTE FUNCTION public.guard_proposal_funding_classification();

DROP TRIGGER IF EXISTS guard_review_funding_classification ON public.technical_reviews;
CREATE TRIGGER guard_review_funding_classification
BEFORE INSERT OR UPDATE OF detailed_proposal_id ON public.technical_reviews
FOR EACH ROW EXECUTE FUNCTION public.guard_review_funding_classification();

REVOKE ALL ON FUNCTION public.guard_proposal_funding_classification() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.guard_review_funding_classification() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_proposal_funding_classification() TO service_role;
GRANT EXECUTE ON FUNCTION public.guard_review_funding_classification() TO service_role;

COMMIT;
