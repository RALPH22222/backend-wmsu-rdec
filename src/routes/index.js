const express = require('express');
const router = express.Router();

// 1. Common / Shared Routes
const healthRoutes = require('./common/healthRoutes');
const departmentRoutes = require('./common/departmentRoutes');
const legalRoutes = require('./common/legalRoutes');

// 2. Proponent Domain Routes
const proponentProfileRoutes = require('./proponent/profileRoutes');
const conceptProposalRoutes = require('./proponent/conceptProposalRoutes');

// 3. Admin / Call for Proposals Routes
const callRoutes = require('./admin/callRoutes');
const letterRoutes = require('./rpdu/letterRoutes');
const contractRoutes = require('./rpdu/contractRoutes');
const screeningRoutes = require('./rpdu/screeningRoutes');
const evaluatorReviewRoutes = require('./evaluator/reviewRoutes');
const inceptionRoutes = require('./rpdu/inceptionRoutes');

// ==============================================================================
// Route Mounts
// ==============================================================================

// Shared / Core
router.use('/health', healthRoutes);
router.use('/departments', departmentRoutes);
router.use('/legal', legalRoutes);

// Proponent Module
const budgetAllocationRoutes = require('./proponent/budgetAllocationRoutes');
router.use('/profile', proponentProfileRoutes);
router.use('/proponent/concept-proposals', conceptProposalRoutes);
router.use('/concept-proposals', conceptProposalRoutes);
router.use('/proponent/budget-allocations', budgetAllocationRoutes);
router.use('/budget-allocations', budgetAllocationRoutes);

// Call for Proposals & RPDU Module
router.use('/calls', callRoutes);
router.use('/letters', letterRoutes);
router.use('/contracts', contractRoutes);
router.use('/screening', screeningRoutes);
router.use('/proposal-tracking', require('./rpdu/proposalTrackingRoutes'));
router.use('/evaluator/reviews', evaluatorReviewRoutes);
router.use('/scheduling', inceptionRoutes);
router.use('/inception', inceptionRoutes);
router.use('/pipeline', require('./pipeline'));
router.use('/memos', require('./rpdu/memoRoutes'));
router.use('/rpdu/memos', require('./rpdu/memoRoutes'));
router.use('/rpdu/budget-allocations', require('./rpdu/budgetAllocationRoutes'));
router.use('/aihr', require('./aihr'));

// Future Domain Mounts:
// router.use('/rpdu', rpduRoutes);
// router.use('/admin', adminRoutes);
// router.use('/evaluator', evaluatorRoutes);

module.exports = router;
