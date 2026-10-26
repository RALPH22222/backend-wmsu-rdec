BEGIN;

-- Confidential proposal/review files are accessed through authorized backend routes.
DROP POLICY IF EXISTS "Authenticated users can view proposal files" ON storage.objects;
DROP POLICY IF EXISTS "Proponents can upload proposal files" ON storage.objects;
ALTER POLICY "Authenticated users can view institutional files" ON storage.objects
  USING (bucket_id = 'institutional');
ALTER POLICY "Staff can upload institutional files" ON storage.objects
  WITH CHECK (bucket_id = 'institutional');

-- Also constrain future permissive policies; service_role continues to bypass RLS.
DROP POLICY IF EXISTS pipeline_documents_backend_only ON storage.objects;
CREATE POLICY pipeline_documents_backend_only ON storage.objects
  AS RESTRICTIVE FOR ALL TO anon, authenticated
  USING (bucket_id NOT IN ('proposals', 'reviews'))
  WITH CHECK (bucket_id NOT IN ('proposals', 'reviews'));

UPDATE storage.buckets
SET public = false,
    allowed_mime_types = ARRAY[
      'application/pdf', 'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'image/jpeg', 'image/png', 'image/webp', 'image/gif'
    ]
WHERE id IN ('proposals', 'reviews');

COMMIT;
