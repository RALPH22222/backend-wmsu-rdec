const express = require('express');
const router = express.Router();
const { requireAuth } = require('../../middlewares/auth/requireAuth');
const {
  getActiveLegalDocuments,
  getLegalDocumentByType,
  recordUserAgreement
} = require('../../controllers/common/legalController');

// GET /api/legal/active - Retrieve all active legal documents
router.get('/active', getActiveLegalDocuments);

// GET /api/legal/:type - Retrieve active legal document by type
router.get('/:type', getLegalDocumentByType);

// POST /api/legal/agree - Record agreement to a document for the authenticated user
router.post('/agree', requireAuth, recordUserAgreement);

module.exports = router;
