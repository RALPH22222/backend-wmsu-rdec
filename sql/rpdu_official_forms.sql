-- Classification is independent of external funding; existing proposals need an RPDU choice.
ALTER TABLE public.detailed_proposals
  ADD COLUMN funding_classification text
  CHECK (funding_classification IN ('INSTITUTIONAL', 'OUTSOURCE'));

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('rpdu-official-forms', 'rpdu-official-forms', false, 15728640,
  ARRAY['application/vnd.openxmlformats-officedocument.wordprocessingml.document']);

CREATE POLICY rpdu_official_forms_backend_only ON storage.objects
  AS RESTRICTIVE FOR ALL TO anon, authenticated
  USING (bucket_id <> 'rpdu-official-forms')
  WITH CHECK (bucket_id <> 'rpdu-official-forms');
