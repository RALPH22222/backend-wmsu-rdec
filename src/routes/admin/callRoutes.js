const express = require('express');
const router = express.Router();
const { requireAuth, optionalAuth } = require('../../middlewares/auth/requireAuth');
const {
  getCalls,
  getCallById,
  createCall,
  updateCall,
  closeCall,
  reopenCall,
  deleteCall,
} = require('../../controllers/admin/callForProposalsController');

// GET routes: accessible publicly / proponents / evaluators / admins (uses optionalAuth to scope Supabase client when token provided)
router.get('/', optionalAuth, getCalls);
router.get('/:id', optionalAuth, getCallById);

// Mutation routes: protected with authentication
router.use(requireAuth, (req, res, next) => {
  if (!['ADMIN', 'RPDU'].includes(req.portalAccess.role)) {
    return res.status(403).json({ success: false, message: 'RPDU or Admin access required.' });
  }
  next();
});
router.post('/', createCall);
router.put('/:id', updateCall);
router.patch('/:id/close', closeCall);
router.post('/:id/close', closeCall);
router.patch('/:id/reopen', reopenCall);
router.post('/:id/reopen', reopenCall);
router.delete('/:id', deleteCall);

module.exports = router;
