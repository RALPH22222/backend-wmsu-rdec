const { randomUUID } = require('node:crypto');

const SIGNED_URL_TTL_SECONDS = 60 * 60;
const EXTENSION_FOR_MIME = {
  'application/pdf': '.pdf',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const fail = (status, message) => Object.assign(new Error(message), { status });

/** Uploads a multer memory file. Authorized reads refresh its expiring link. */
const storeFile = async (db, bucket, objectPath, file) => {
  const { error: uploadError } = await db.storage.from(bucket).upload(objectPath, file.buffer, { contentType: file.mimetype, upsert: false });
  if (uploadError) throw fail(503, `Storage upload failed: ${uploadError.message}`);
  const { data, error } = await db.storage.from(bucket).createSignedUrl(objectPath, SIGNED_URL_TTL_SECONDS);
  if (error || !data?.signedUrl) {
    await db.storage.from(bucket).remove([objectPath]);
    throw fail(503, `Could not generate a document link: ${error?.message || 'unknown error'}`);
  }
  return data.signedUrl;
};

const extensionOf = (file) => {
  const extension = EXTENSION_FOR_MIME[file.mimetype];
  if (!extension) throw fail(400, 'Unsupported document type.');
  return extension;
};

const storeProposalFile = (db, detailedProposalId, kind, file) =>
  storeFile(db, 'proposals', `${detailedProposalId}/${kind}-${randomUUID()}${extensionOf(file)}`, file);

const storeReviewFile = (db, reviewId, round, kind, file) =>
  storeFile(db, 'reviews', `${reviewId}/round-${round}-${kind}-${randomUUID()}${extensionOf(file)}`, file);

/** Files that belong to a concept proposal before a detailed proposal exists (e.g. the AIHR result summary). */
const storeConceptFile = (db, conceptId, kind, file) =>
  storeFile(db, 'proposals', `concepts/${conceptId}/${kind}-${randomUUID()}${extensionOf(file)}`, file);

const storeProxyReason = (db, conceptId, file) =>
  storeFile(db, 'aihr-proxy-reasons', `${conceptId}/${randomUUID()}.pdf`, file);

const storeExternalFundingFile = async (db, requestId, kind, file) => {
  const objectPath = `external-funding/${requestId}/${kind}-${randomUUID()}${extensionOf(file)}`;
  const { error } = await db.storage.from('proposals').upload(objectPath, file.buffer, { contentType: file.mimetype, upsert: false });
  if (error) throw fail(503, `Storage upload failed: ${error.message}`);
  return objectPath;
};

/** Call only on an authorized, role-filtered response; never sign client-supplied URLs. */
const refreshDocumentUrls = async (db, value) => {
  const origin = new URL(process.env.SUPABASE_URL).origin;
  const signed = new Map();
  const urlFields = new Set([
    'reason_file_url', 'presentation_file_url', 'presentationFileUrl',
    'dataUrl', 'concept_paper_file_url', 'endorsement_file_url', 'college_memo_file_url',
    'manuscriptUrl', 'revisedFileUrl', 'actionSheetFileUrl', 'revisionHistoryFileUrl',
    'assessmentFileUrl', 'actionSheetUrl', 'fileUrl', 'scoresheetFileUrl',
    'detailed_file_url', 'revised_file_url', 'action_sheet_file_url', 'revision_history_file_url',
    'assessment_file_url', 'action_sheet_url', 'scoresheet_file_url',
  ]);
  const visit = async (item, field) => {
    if (Array.isArray(item)) return Promise.all(item.map((child) => visit(child, field)));
    if (item && typeof item === 'object') {
      return Object.fromEntries(await Promise.all(Object.entries(item).map(async ([key, child]) => [key, await visit(child, key)])));
    }
    if (typeof item !== 'string' || !urlFields.has(field)) return item;
    let url;
    try { url = new URL(item); } catch { return item; }
    if (url.origin !== origin || url.username || url.password) return item;
    const match = /^\/storage\/v1\/object\/(?:sign|public|authenticated)\/(proposals|reviews|aihr-proxy-reasons)\/(.+)$/.exec(url.pathname);
    if (!match) return item;
    let objectPath;
    try { objectPath = decodeURIComponent(match[2]); } catch { throw fail(503, 'Invalid stored document path.'); }
    if (objectPath.split('/').some((part) => !part || part === '.' || part === '..') || /[\\\x00-\x1f%]/.test(objectPath)) {
      throw fail(503, 'Invalid stored document path.');
    }
    const key = `${match[1]}/${objectPath}`;
    if (!signed.has(key)) {
      signed.set(key, (async () => {
        const { data, error } = await db.storage.from(match[1]).createSignedUrl(objectPath, SIGNED_URL_TTL_SECONDS);
        if (error || !data?.signedUrl) throw fail(503, 'Unable to open the stored document. Refresh and try again.');
        return data.signedUrl;
      })());
    }
    return signed.get(key);
  };
  return visit(value);
};

const removeStoredFiles = async (db, urls) => {
  for (const raw of urls) {
    try {
      const url = new URL(raw);
      if (url.origin !== new URL(process.env.SUPABASE_URL).origin) continue;
      const match = /^\/storage\/v1\/object\/(?:sign|public|authenticated)\/(proposals|reviews|aihr-proxy-reasons)\/(.+)$/.exec(url.pathname);
      if (match) {
        const { error } = await db.storage.from(match[1]).remove([decodeURIComponent(match[2])]);
        if (error) console.error('Orphan document cleanup failed:', error.message);
      }
    } catch (error) { console.error('Orphan document cleanup failed:', error.message); }
  }
};
module.exports = { storeProposalFile, storeReviewFile, storeConceptFile, storeProxyReason, storeExternalFundingFile, refreshDocumentUrls, removeStoredFiles, SIGNED_URL_TTL_SECONDS };
