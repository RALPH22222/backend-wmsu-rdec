const express = require('express');
const router = express.Router();

const { requireAuth } = require('../../middlewares/auth/requireAuth');
const { requireRole } = require('../../middlewares/auth/requireRole');
const {
  submitBudgetAllocation,
  getBudgetAllocationByProposal,
  getMyBudgetAllocations,
} = require('../../controllers/proponent/budgetAllocationController');

// Older clients may still post a base64 pdfFile; the save ignores it.
router.use(express.json({ limit: '50mb' }));

// All budget allocation routes require authentication
router.use(requireAuth);

/**
 * @route   POST /api/proponent/budget-allocations
 * @desc    Save the Line-Item Budget of a detailed proposal (compare-and-set on updated_at)
 * @access  Private (RPDU/ADMIN)
 */
router.post('/', requireRole('RPDU', 'ADMIN'), submitBudgetAllocation);

/**
 * @route   GET /api/proponent/budget-allocations/proposal/:proposalId
 * @desc    Get saved budget allocation and line items for a specific proposal
 * @access  Private (owner, RPDU or ADMIN)
 */
router.get('/proposal/:proposalId', getBudgetAllocationByProposal);

/**
 * @route   GET /api/proponent/budget-allocations
 * @desc    One entry per detailed proposal of the caller, with its budget allocation or null
 * @access  Private (Proponent, read-only)
 */
router.get('/', getMyBudgetAllocations);

module.exports = router;
