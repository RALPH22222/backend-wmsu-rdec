const express = require('express');
const router = express.Router();
const { requireAuth } = require('../../middlewares/auth/requireAuth');
const {
  getBudgetAllocationsForRpdu,
  getBudgetAllocationById,
  reviewBudgetAllocation,
} = require('../../controllers/rpdu/rpduBudgetAllocationController');

// All RPDU budget routes require authentication
router.use(requireAuth);

/**
 * @route   GET /api/rpdu/budget-allocations
 * @desc    Get all submitted budget allocations for RPDU review
 * @access  Private (RPDU/Admin)
 */
router.get('/', getBudgetAllocationsForRpdu);

/**
 * @route   GET /api/rpdu/budget-allocations/:allocationId
 * @desc    Get a specific budget allocation by ID
 * @access  Private (RPDU/Admin)
 */
router.get('/:allocationId', getBudgetAllocationById);

/**
 * @route   POST /api/rpdu/budget-allocations/:allocationId/review
 * @desc    Approve or reject a budget allocation
 * @access  Private (RPDU/Admin)
 */
router.post('/:allocationId/review', reviewBudgetAllocation);

module.exports = router;
