const multer = require('multer');
const path = require('path');

const MAX_FILE_SIZE = 15 * 1024 * 1024; // 15 MB, same as concept proposals
const DOCUMENT_EXTENSIONS = {
  'application/pdf': ['.pdf'],
  'application/msword': ['.doc'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'],
};
const IMAGE_EXTENSIONS = { 'image/jpeg': ['.jpg', '.jpeg'], 'image/png': ['.png'], 'image/webp': ['.webp'], 'image/gif': ['.gif'] };

const SCAN_EXTENSIONS = { 'application/pdf': DOCUMENT_EXTENSIONS['application/pdf'], ...IMAGE_EXTENSIONS };
const PRESENTATION_EXTENSIONS = {
  'application/pdf': ['.pdf'],
  'application/vnd.ms-powerpoint': ['.ppt'],
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': ['.pptx'],
};

/** `mode`: false = PDF/Word, true = PDF/Word plus images, 'scan' = PDF plus images (no Word; signed scans such as the NDA), 'presentation' = PowerPoint (.ppt, .pptx) and PDF. */
const fileFilter = (mode) => (req, file, cb) => {
  const ext = path.extname(file.originalname || '').toLowerCase();
  const extensions = mode === 'scan'
    ? SCAN_EXTENSIONS[file.mimetype]
    : mode === 'presentation'
      ? PRESENTATION_EXTENSIONS[file.mimetype]
      : DOCUMENT_EXTENSIONS[file.mimetype] || (mode && IMAGE_EXTENSIONS[file.mimetype]);
  if (extensions && extensions.includes(ext)) return cb(null, true);
  const types = mode === 'scan'
    ? 'PDF, JPEG, PNG, WebP, and GIF'
    : mode === 'presentation'
      ? 'PowerPoint (.ppt, .pptx) and PDF'
      : mode
        ? 'PDF, Word, JPEG, PNG, WebP, and GIF'
        : 'PDF and Word';
  cb(Object.assign(new Error(`Invalid file type for "${file.fieldname}". Allowed: ${types}.`), { code: 'INVALID_FILE_TYPE' }), false);
};

const imageMatchesType = (file) => {
  const buffer = file.buffer;
  if (file.mimetype === 'image/jpeg') return buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
  if (file.mimetype === 'image/png') return buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (file.mimetype === 'image/gif') return ['GIF87a', 'GIF89a'].includes(buffer.subarray(0, 6).toString('ascii'));
  if (file.mimetype === 'image/webp') return buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
  return true;
};

const respondUploadError = (err, res) => {
  if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({ success: false, message: 'File size limit exceeded. Documents must not exceed 15MB.', code: 'LIMIT_FILE_SIZE', maxSizeMb: 15 });
  }
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ success: false, message: `Upload error: ${err.message}`, code: err.code });
  }
  return res.status(400).json({ success: false, message: err.message || 'File upload failed', code: err.code || 'UPLOAD_FAILED' });
};

const fieldsMiddleware = (fields, mode = false) => {
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE_SIZE, files: 3 }, fileFilter: fileFilter(mode) }).fields(fields);
  return (req, res, next) => upload(req, res, (err) => {
    if (err) return respondUploadError(err, res);
    if (Object.values(req.files || {}).flat().some((file) => !imageMatchesType(file))) {
      return respondUploadError(Object.assign(new Error('Image contents do not match the selected file type.'), { code: 'INVALID_FILE_TYPE' }), res);
    }
    next();
  });
};

const uploadDetailedProposal = fieldsMiddleware([{ name: 'detailed_file', maxCount: 1 }]);
const uploadExternalFundingRequest = fieldsMiddleware([
  { name: 'manuscript_file', maxCount: 1 },
  { name: 'request_form_file', maxCount: 1 },
  { name: 'approval_letter_file', maxCount: 1 },
]);
// Revision = revised manuscript + accomplished Proposal Action Sheet (FR-007.00) + Revision History (FR-009.01).
const uploadRevision = fieldsMiddleware([{ name: 'revised_file', maxCount: 1 }, { name: 'action_sheet_file', maxCount: 1 }, { name: 'revision_history_file', maxCount: 1 }], true);
const uploadReviewSubmission = fieldsMiddleware([{ name: 'assessment_file', maxCount: 1 }, { name: 'action_sheet_file', maxCount: 1 }], true);
// AIHR Result Summary (FR-003.00) uploaded by RPDU with the offline verdict.
const uploadAihrScoresheet = fieldsMiddleware([{ name: 'scoresheet_file', maxCount: 1 }]);
const uploadAihrProxyReason = fieldsMiddleware([{ name: 'reason_file', maxCount: 1 }]);
const uploadAihrPresentation = fieldsMiddleware([{ name: 'presentation_file', maxCount: 1 }], 'presentation');
// The evaluator's signed Non-Disclosure Undertaking: a PDF or a photo/scan, never an editable Word file.
const uploadNda = fieldsMiddleware([{ name: 'nda', maxCount: 1 }], 'scan');

module.exports = { fieldsMiddleware, uploadDetailedProposal, uploadExternalFundingRequest, uploadRevision, uploadReviewSubmission, uploadAihrScoresheet, uploadAihrProxyReason, uploadAihrPresentation, uploadNda, MAX_FILE_SIZE };
