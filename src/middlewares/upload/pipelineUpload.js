const multer = require('multer');
const path = require('path');

const MAX_FILE_SIZE = 15 * 1024 * 1024; // 15 MB, same as concept proposals
const ALLOWED_MIME_TYPES = [
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
];
const ALLOWED_EXTENSIONS = ['.pdf', '.doc', '.docx'];

const fileFilter = (req, file, cb) => {
  const ext = path.extname(file.originalname || '').toLowerCase();
  if (ALLOWED_MIME_TYPES.includes(file.mimetype) && ALLOWED_EXTENSIONS.includes(ext)) return cb(null, true);
  cb(Object.assign(new Error(`Invalid file type for "${file.fieldname}". Only PDF (.pdf) and Word documents (.doc, .docx) are allowed.`), { code: 'INVALID_FILE_TYPE' }), false);
};

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE_SIZE, files: 3 }, fileFilter });

const respondUploadError = (err, res) => {
  if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({ success: false, message: 'File size limit exceeded. Documents must not exceed 15MB.', code: 'LIMIT_FILE_SIZE', maxSizeMb: 15 });
  }
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ success: false, message: `Upload error: ${err.message}`, code: err.code });
  }
  return res.status(400).json({ success: false, message: err.message || 'File upload failed', code: err.code || 'UPLOAD_FAILED' });
};

const fieldsMiddleware = (fields) => (req, res, next) => {
  upload.fields(fields)(req, res, (err) => (err ? respondUploadError(err, res) : next()));
};

const uploadDetailedProposal = fieldsMiddleware([{ name: 'detailed_file', maxCount: 1 }]);
const uploadExternalFundingRequest = fieldsMiddleware([
  { name: 'request_form_file', maxCount: 1 },
  { name: 'approval_letter_file', maxCount: 1 },
]);
// Revision = revised manuscript + accomplished Proposal Action Sheet (FR-007.00) + Revision History (FR-009.01).
const uploadRevision = fieldsMiddleware([{ name: 'revised_file', maxCount: 1 }, { name: 'action_sheet_file', maxCount: 1 }, { name: 'revision_history_file', maxCount: 1 }]);
const uploadReviewSubmission = fieldsMiddleware([{ name: 'assessment_file', maxCount: 1 }, { name: 'action_sheet_file', maxCount: 1 }]);
// AIHR Result Summary (FR-003.00) uploaded by RPDU with the offline verdict.
const uploadAihrScoresheet = fieldsMiddleware([{ name: 'scoresheet_file', maxCount: 1 }]);

module.exports = { uploadDetailedProposal, uploadExternalFundingRequest, uploadRevision, uploadReviewSubmission, uploadAihrScoresheet, MAX_FILE_SIZE };
