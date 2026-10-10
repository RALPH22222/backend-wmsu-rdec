const express = require('express');
const router = express.Router();

const { requireAuth } = require('../../middlewares/auth/requireAuth');
const { uploadConceptProposalFiles } = require('../../middlewares/upload/conceptProposalUpload');
const {
  submitConceptProposal,
  checkConceptProposalTitle,
  getMyProposals,
  getProposalById,
} = require('../../controllers/proponent/conceptProposalController');

// All concept proposal routes require authentication
router.use(requireAuth);

/**
 * @route   POST /api/proponent/concept-proposals
 * @desc    Submit a new concept proposal with file uploads
 * @access  Private (Proponents)
 */
router.post('/', uploadConceptProposalFiles, submitConceptProposal);
router.post('/check-title', checkConceptProposalTitle);

/**
 * @route   GET /api/proponent/concept-proposals
 * @desc    Get all concept proposals submitted by authenticated proponent
 * @access  Private (Proponent)
 */
router.get('/', getMyProposals);
router.get('/my-proposals', getMyProposals);

/**
 * @route   GET /api/proponent/concept-proposals/:id
 * @desc    Get specific concept proposal by ID
 * @access  Private
 */
router.get('/:id', getProposalById);

module.exports = router;
