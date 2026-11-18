const express = require('express');
const supabase = require('../../config/supabase');
const temporaryEvaluators = require('../../services/temporaryEvaluators');
const { createRateLimiter } = require('../../middlewares/rateLimit/createRateLimiter');

const router = express.Router();

const inviteLookupLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: 'Too many invitation verification attempts. Please wait a few minutes and try again.',
});

const inviteCompleteLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: 'Too many account setup attempts. Please wait a few minutes and try again.',
});

const requireAdminDb = (req, res, next) => {
  if (!supabase.admin) {
    return res.status(503).json({ success: false, message: 'Database administration client is unavailable.' });
  }
  req.db = supabase.admin;
  return next();
};

router.get('/evaluator-invitations/:token', inviteLookupLimiter, requireAdminDb, async (req, res, next) => {
  try {
    const data = await temporaryEvaluators.getTemporaryEvaluatorInvitation(req.db, req.params.token);
    res.json({ success: true, data });
  } catch (error) { next(error); }
});

router.post('/evaluator-invitations/:token/complete', inviteCompleteLimiter, requireAdminDb, async (req, res, next) => {
  try {
    const data = await temporaryEvaluators.completeTemporaryEvaluatorInvitation(req.db, {
      token: req.params.token,
      body: req.body,
    });
    res.status(201).json({ success: true, data });
  } catch (error) { next(error); }
});

module.exports = router;
