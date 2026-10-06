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
router.post('/', requireAuth, createCall);
router.put('/:id', requireAuth, updateCall);
router.patch('/:id/close', requireAuth, closeCall);
router.post('/:id/close', requireAuth, closeCall);
router.patch('/:id/reopen', requireAuth, reopenCall);
router.post('/:id/reopen', requireAuth, reopenCall);
router.delete('/:id', requireAuth, deleteCall);

module.exports = router;
