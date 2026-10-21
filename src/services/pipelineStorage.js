const { randomUUID } = require('node:crypto');

const SIGNED_URL_TTL_SECONDS = 60 * 60 * 24 * 365 * 5; // 5 years, same as contractRoutes.js
const EXTENSION_FOR_MIME = {
  'application/pdf': '.pdf',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
};

const fail = (status, message) => Object.assign(new Error(message), { status });

/** Uploads a multer memory file and returns a long-lived signed URL. Object names never include the original file name. */
const storeFile = async (db, bucket, objectPath, file) => {
  const { error: uploadError } = await db.storage.from(bucket).upload(objectPath, file.buffer, { contentType: file.mimetype, upsert: false });
  if (uploadError) throw fail(503, `Storage upload failed: ${uploadError.message}`);
  const { data, error } = await db.storage.from(bucket).createSignedUrl(objectPath, SIGNED_URL_TTL_SECONDS);
  if (error || !data?.signedUrl) throw fail(503, `Could not generate a document link: ${error?.message || 'unknown error'}`);
  return data.signedUrl;
};

const extensionOf = (file) => EXTENSION_FOR_MIME[file.mimetype] || '.pdf';

const storeProposalFile = (db, detailedProposalId, kind, file) =>
  storeFile(db, 'proposals', `${detailedProposalId}/${kind}-${randomUUID()}${extensionOf(file)}`, file);

const storeReviewFile = (db, reviewId, round, kind, file) =>
  storeFile(db, 'reviews', `${reviewId}/round-${round}-${kind}-${randomUUID()}${extensionOf(file)}`, file);

/** Files that belong to a concept proposal before a detailed proposal exists (e.g. the AIHR result summary). */
const storeConceptFile = (db, conceptId, kind, file) =>
  storeFile(db, 'proposals', `concepts/${conceptId}/${kind}-${randomUUID()}${extensionOf(file)}`, file);

const storeExternalFundingFile = async (db, requestId, kind, file) => {
  const objectPath = `external-funding/${requestId}/${kind}-${randomUUID()}${extensionOf(file)}`;
  const { error } = await db.storage.from('proposals').upload(objectPath, file.buffer, { contentType: file.mimetype, upsert: false });
  if (error) throw fail(503, `Storage upload failed: ${error.message}`);
  return objectPath;
};

module.exports = { storeProposalFile, storeReviewFile, storeConceptFile, storeExternalFundingFile, SIGNED_URL_TTL_SECONDS };
