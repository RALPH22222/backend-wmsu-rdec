const express = require('express');
const router = express.Router();
const supabase = require('../../config/supabase');
const { requireAuth, optionalAuth } = require('../../middlewares/auth/requireAuth');
const {
  getCalls,
  getCallById,
  createCall,
  updateCall,
  closeCall,
  reopenCall,
  confirmCallOpening,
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
router.use('/:id', async (req, res, next) => {
  try {
    const client = supabase.admin || req.scopedSupabase || supabase;
    const { data: call, error } = await client.from('call_for_proposals')
      .select('created_by').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!call) return res.status(404).json({ success: false, message: 'Call not found.' });
    if (req.portalAccess.role !== 'ADMIN' && call.created_by !== req.user.id) {
      return res.status(403).json({ success: false, message: 'Only the call creator or an admin can manage this window.' });
    }
    next();
  } catch (error) { next(error); }
});
router.put('/:id', updateCall);
router.patch('/:id/close', closeCall);
router.post('/:id/close', closeCall);
router.patch('/:id/reopen', reopenCall);
router.post('/:id/reopen', reopenCall);
router.post('/:id/confirm-opening', confirmCallOpening);
router.delete('/:id', deleteCall);

module.exports = router;
