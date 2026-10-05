const express = require('express');
const router = express.Router();
const {
  getActiveLegalDocuments,
  getLegalDocumentByType,
  recordUserAgreement
} = require('../../controllers/common/legalController');

// GET /api/legal/active - Retrieve all active legal documents
router.get('/active', getActiveLegalDocuments);

// GET /api/legal/:type - Retrieve active legal document by type
router.get('/:type', getLegalDocumentByType);

// POST /api/legal/agree - Record user agreement to a document
router.post('/agree', recordUserAgreement);

module.exports = router;
