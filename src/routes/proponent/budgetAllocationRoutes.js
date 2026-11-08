const express = require('express');
const router = express.Router();

const { requireAuth } = require('../../middlewares/auth/requireAuth');
const {
  submitBudgetAllocation,
  getBudgetAllocationByProposal,
  getMyBudgetAllocations,
} = require('../../controllers/proponent/budgetAllocationController');

// Ensure json parser with 50mb limit is active for base64 PDF uploads
router.use(express.json({ limit: '50mb' }));

// All budget allocation routes require authentication
router.use(requireAuth);

/**
 * @route   POST /api/proponent/budget-allocations
 * @desc    Submit or update Line-Item Budget allocation in database
 * @access  Private (Proponent)
 */
router.post('/', submitBudgetAllocation);

/**
 * @route   GET /api/proponent/budget-allocations/proposal/:proposalId
 * @desc    Get saved budget allocation and line items for a specific proposal
 * @access  Private
 */
router.get('/proposal/:proposalId', getBudgetAllocationByProposal);

/**
 * @route   GET /api/proponent/budget-allocations
 * @desc    Get all budget allocations for the authenticated proponent
 * @access  Private
 */
router.get('/', getMyBudgetAllocations);

module.exports = router;
