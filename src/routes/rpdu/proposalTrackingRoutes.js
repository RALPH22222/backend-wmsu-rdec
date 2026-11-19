const express = require('express');
const supabase = require('../../config/supabase');
const { requireAuth } = require('../../middlewares/auth/requireAuth');
const { fetchProposalTracking, fetchProponentProposalTracking } = require('../../services/proposalTracking');
const router = express.Router();

router.get('/mine', requireAuth, async (req, res, next) => {
  try {
    if (!supabase.admin) {
      return res.status(503).json({ success: false, message: 'Proposal tracking needs the backend service role key.' });
    }
    res.json({ success: true, data: await fetchProponentProposalTracking(supabase.admin, req.user.id) });
  } catch (error) { next(error); }
});

router.get('/', requireAuth, async (req, res, next) => {
  try {
    if (!['ADMIN', 'RPDU'].includes(req.portalAccess?.role)) {
      return res.status(403).json({ success: false, message: 'RPDU or Admin access required.' });
    }
    if (!supabase.admin) {
      return res.status(503).json({ success: false, message: 'Proposal tracking needs the backend service role key.' });
    }
    res.json({ success: true, data: await fetchProposalTracking(supabase.admin) });
  } catch (error) { next(error); }
});

module.exports = router;
