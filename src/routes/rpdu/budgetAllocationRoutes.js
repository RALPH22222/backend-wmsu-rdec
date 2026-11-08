const express = require('express');
const router = express.Router();
const { requireAuth } = require('../../middlewares/auth/requireAuth');
const { requireRole } = require('../../middlewares/auth/requireRole');
const {
  getBudgetAllocationsForRpdu,
  getEligibleBudgetProposals,
  getBudgetAllocationById,
  reviewBudgetAllocation,
  reopenBudgetAllocation,
} = require('../../controllers/rpdu/rpduBudgetAllocationController');

// All RPDU budget routes require an RPDU or ADMIN session
router.use(requireAuth, requireRole('RPDU', 'ADMIN'));

/**
 * @route   GET /api/rpdu/budget-allocations
 * @desc    Get all submitted budget allocations for RPDU review
 * @access  Private (RPDU/Admin)
 */
router.get('/', getBudgetAllocationsForRpdu);

/**
 * @route   GET /api/rpdu/budget-allocations/eligible
 * @desc    Cleared proposals that still need a line-item budget (registered before '/:allocationId')
 * @access  Private (RPDU/Admin)
 */
router.get('/eligible', getEligibleBudgetProposals);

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

/**
 * @route   POST /api/rpdu/budget-allocations/:allocationId/reopen
 * @desc    Reopen an accepted budget for editing (refused once the contract is notarized)
 * @access  Private (RPDU/Admin)
 */
router.post('/:allocationId/reopen', reopenBudgetAllocation);

module.exports = router;
