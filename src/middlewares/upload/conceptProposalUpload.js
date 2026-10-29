const multer = require('multer');
const path = require('path');
const fs = require('fs');

// Ensure local upload directory exists as fallback
const uploadDir = path.join(__dirname, '../../../public/uploads/concept-proposals');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

// 15MB file size limit per file
const MAX_FILE_SIZE = 15 * 1024 * 1024; // 15MB in bytes

// Allowed document MIME types and extensions
const ALLOWED_MIME_TYPES = [
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
];
const ALLOWED_EXTENSIONS = ['.pdf', '.doc', '.docx'];

// Configure memory storage so files can be uploaded to Supabase Storage or saved locally
const storage = multer.memoryStorage();

const fileFilter = (req, file, cb) => {
  const ext = path.extname(file.originalname).toLowerCase();
  if (['endorsement_file', 'endorsementFile', 'college_memo_file', 'collegeMemoFile'].includes(file.fieldname)) {
    if (ext !== '.pdf' || file.mimetype !== 'application/pdf') {
      return cb(Object.assign(new Error('The Dean Endorsement Form must be uploaded as a PDF file.'), { code: 'INVALID_FILE_TYPE' }), false);
    }
    return cb(null, true);
  }
  const isAllowedExt = ALLOWED_EXTENSIONS.includes(ext);
  const isAllowedMime = ALLOWED_MIME_TYPES.includes(file.mimetype);

  if (isAllowedExt && isAllowedMime) {
    cb(null, true);
  } else {
    const error = new Error(
      `Invalid file type for "${file.fieldname}". Only PDF (.pdf) and Word documents (.doc, .docx) are allowed.`
    );
    error.code = 'INVALID_FILE_TYPE';
    cb(error, false);
  }
};

const upload = multer({
  storage,
  limits: {
    fileSize: MAX_FILE_SIZE,
    files: 3, // Concept, college memo, endorsement form
  },
  fileFilter,
});

/**
 * Middleware handling both 'concept_paper_file' and 'endorsement_file'
 */
const uploadConceptProposalFiles = (req, res, next) => {
  const cpUpload = upload.fields([
    { name: 'concept_paper_file', maxCount: 1 },
    { name: 'endorsement_file', maxCount: 1 },
    // Also accept camelCase field names if frontend sends them
    { name: 'conceptPaperFile', maxCount: 1 },
    { name: 'endorsementFile', maxCount: 1 },
    { name: 'college_memo_file', maxCount: 1 },
    { name: 'collegeMemoFile', maxCount: 1 },
  ]);

  cpUpload(req, res, (err) => {
    if (err) {
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(400).json({
            success: false,
            message: `File size limit exceeded. Documents must not exceed ${MAX_FILE_SIZE / (1024 * 1024)}MB.`,
            code: 'LIMIT_FILE_SIZE',
            maxSizeMb: 15,
          });
        }
        return res.status(400).json({
          success: false,
          message: `Upload error: ${err.message}`,
          code: err.code,
        });
      }

      if (err.code === 'INVALID_FILE_TYPE') {
        return res.status(400).json({
          success: false,
          message: err.message,
          code: 'INVALID_FILE_TYPE',
        });
      }

      return res.status(400).json({
        success: false,
        message: err.message || 'File upload failed',
      });
    }

    next();
  });
};

module.exports = {
  uploadConceptProposalFiles,
  MAX_FILE_SIZE,
  MAX_TITLE_CHARS: 255,
};
