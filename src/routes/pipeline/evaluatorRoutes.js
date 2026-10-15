const express = require('express');
const { requireAuth } = require('../../middlewares/auth/requireAuth');
const { requireRole } = require('../../middlewares/auth/requireRole');
const { uploadReviewSubmission } = require('../../middlewares/upload/pipelineUpload');
const queries = require('../../services/pipelineQueries');
const actions = require('../../services/pipelineActions');

const router = express.Router();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const myReviews = async (db, userId) => {
  const mine = await queries.listMyReviewIds(db, userId);
  if (!mine.length) return [];
  const rows = await queries.listProposalGraphs(db, { ids: [...new Set(mine.map((item) => item.detailed_proposal_id))] });
  const byProposal = new Map(rows.map((row) => [row.id, row]));
  return mine.map((item) => queries.toBlindReview(byProposal.get(item.detailed_proposal_id), item.id)).filter(Boolean)
    // Invitations awaiting a response first, then reviews open for evaluation, then by title.
    .sort((a, b) => Number(Boolean(b.invitation?.canRespond)) - Number(Boolean(a.invitation?.canRespond))
      || Number(b.canSubmit) - Number(a.canSubmit) || a.title.localeCompare(b.title));
};

router.use('/my-reviews', requireAuth, requireRole('EVALUATOR'));

router.get('/my-reviews', async (req, res, next) => {
  try { res.json({ success: true, data: await myReviews(req.db, req.user.id) }); } catch (error) { next(error); }
});

router.get('/my-reviews/:reviewId', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.reviewId)) return res.status(400).json({ success: false, message: 'Invalid review ID.' });
    const review = (await myReviews(req.db, req.user.id)).find((item) => item.id === req.params.reviewId);
    if (!review) return res.status(404).json({ success: false, message: 'Assigned review not found.' });
    res.json({ success: true, data: review });
  } catch (error) { next(error); }
});

router.post('/my-reviews/:reviewId/submissions', uploadReviewSubmission, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.reviewId)) return res.status(400).json({ success: false, message: 'Invalid review ID.' });
    const result = await actions.submitReview(req.db, { reviewId: req.params.reviewId, userId: req.user.id, body: req.body || {}, files: req.files || {} });
    res.status(201).json({ success: true, data: result.review, roundOutcome: result.roundOutcome });
  } catch (error) { next(error); }
});

router.post('/my-reviews/:reviewId/response', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.reviewId)) return res.status(400).json({ success: false, message: 'Invalid review ID.' });
    const result = await actions.respondToInvitation(req.db, { reviewId: req.params.reviewId, userId: req.user.id, body: req.body || {} });
    res.json({ success: true, data: result.accepted ? result.review : { declined: true } });
  } catch (error) { next(error); }
});

module.exports = router;
