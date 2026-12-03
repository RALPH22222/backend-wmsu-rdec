const express = require('express');
const { requireAuth } = require('../../middlewares/auth/requireAuth');
const { requireRole } = require('../../middlewares/auth/requireRole');
const { uploadReviewSubmission, uploadNda } = require('../../middlewares/upload/pipelineUpload');
const queries = require('../../services/pipelineQueries');
const actions = require('../../services/pipelineActions');
const rules = require('../../services/pipelineRules');
const ndaDocx = require('../../services/ndaDocx');
const { manilaDate } = require('../../services/actionSheetDocx');
const { refreshDocumentUrls } = require('../../services/pipelineStorage');
const { assessmentFormFor } = require('../../services/fundingClassification');
const { DOCX_MIME, downloadOfficialForm } = require('../../services/officialForms');

const router = express.Router();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const myReviews = async (db, userId) => {
  const mine = await queries.listMyReviewIds(db, userId);
  if (!mine.length) return [];
  const rows = await queries.listProposalGraphs(db, { ids: [...new Set(mine.map((item) => item.detailed_proposal_id))] });
  const byProposal = new Map(rows.map((row) => [row.id, row]));
  return mine.map((item) => queries.toBlindReview(byProposal.get(item.detailed_proposal_id), item.id)).filter(Boolean)
    // Reviews needing the evaluator's action first (an invitation to answer, an NDA to upload), then reviews open for evaluation, then by title.
    .sort((a, b) => Number(needsAction(b)) - Number(needsAction(a))
      || Number(b.canSubmit) - Number(a.canSubmit) || a.title.localeCompare(b.title));
};
const needsAction = (review) => Boolean(review.invitation?.canRespond) || Boolean(review.nda?.canUpload && review.nda.state !== rules.NDA_STATE.PENDING_CHECK);
const ndaStateOf = (seat) => rules.ndaStateFor({ acceptedAt: seat.accepted_at, ndaFileUrl: seat.nda_file_url, ndaCheckOutcome: seat.nda_check_outcome });
const NDA_LOCKED = 'Your NDA must be verified by RPDU before downloading the assessment form.';

// ADMIN is the superset of every role; myReviews scopes by req.user.id so an admin
// only ever sees its own assigned reviews (those it was assigned via the RPDU flow).
router.use('/my-reviews', requireAuth, requireRole('EVALUATOR', 'ADMIN'));

router.get('/my-reviews', async (req, res, next) => {
  try { res.json({ success: true, data: await refreshDocumentUrls(req.db, await myReviews(req.db, req.user.id)) }); } catch (error) { next(error); }
});

router.get('/my-reviews/:reviewId', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.reviewId)) return res.status(400).json({ success: false, message: 'Invalid review ID.' });
    const review = (await myReviews(req.db, req.user.id)).find((item) => item.id === req.params.reviewId);
    if (!review) return res.status(404).json({ success: false, message: 'Assigned review not found.' });
    res.json({ success: true, data: await refreshDocumentUrls(req.db, review) });
  } catch (error) { next(error); }
});

router.get('/my-reviews/:reviewId/assessment-template', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.reviewId)) return res.status(400).json({ success: false, message: 'Invalid review ID.' });
    const loadAssignment = () => req.db.from('technical_reviews')
      .select('id, accepted_at, nda_file_url, nda_uploaded_at, nda_check_outcome, proposal:detailed_proposals!technical_reviews_detailed_proposal_id_fkey(funding_classification)')
      .eq('id', req.params.reviewId).eq('evaluator_id', req.user.id).maybeSingle();
    const assignment = await loadAssignment();
    if (assignment.error) throw actions.fail(503, 'Unable to read the assigned review.');
    if (!assignment.data) throw actions.fail(404, 'Assigned review not found.');
    if (!assignment.data.accepted_at) throw actions.fail(409, 'Accept the invitation before downloading the assessment form.');
    if (!rules.canViewManuscript({ acceptedAt: assignment.data.accepted_at, ndaState: ndaStateOf(assignment.data) })) throw actions.fail(409, NDA_LOCKED);
    const proposal = Array.isArray(assignment.data.proposal) ? assignment.data.proposal[0] : assignment.data.proposal;
    const form = assessmentFormFor(proposal?.funding_classification);
    if (!form) throw actions.fail(409, 'Ask RPDU to set the proposal funding classification before downloading the assessment form.');
    const buffer = await downloadOfficialForm(req.db, form.key, form.label);
    const current = await loadAssignment();
    if (current.error) throw actions.fail(503, 'Unable to confirm the assigned review.');
    if (!current.data) throw actions.fail(404, 'Assigned review not found.');
    const currentProposal = Array.isArray(current.data.proposal) ? current.data.proposal[0] : current.data.proposal;
    if (!current.data.accepted_at || currentProposal?.funding_classification !== proposal.funding_classification) {
      throw actions.fail(409, 'The review changed. Refresh before downloading the assessment form.');
    }
    if (!rules.canViewManuscript({ acceptedAt: current.data.accepted_at, ndaState: ndaStateOf(current.data) })) throw actions.fail(409, NDA_LOCKED);
    res.set('Content-Type', DOCX_MIME).set('Cache-Control', 'private, no-store').attachment(form.label).send(buffer);
  } catch (error) { next(error); }
});

// The Technical Reviewer Non-Disclosure Undertaking, pre-filled with the blind code, title and the evaluator's own name.
router.get('/my-reviews/:reviewId/nda-template', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.reviewId)) return res.status(400).json({ success: false, message: 'Invalid review ID.' });
    const { data: seat, error } = await req.db.from('technical_reviews').select('id, detailed_proposal_id, accepted_at')
      .eq('id', req.params.reviewId).eq('evaluator_id', req.user.id).maybeSingle();
    if (error) throw actions.fail(503, 'Unable to read the assigned review.');
    if (!seat) throw actions.fail(404, 'Assigned review not found.');
    if (!seat.accepted_at) throw actions.fail(409, 'Accept the invitation before downloading the NDA form.');
    // Code and title come through the blind shaping point, so nothing beyond what the evaluator already sees reaches the form.
    const review = queries.toBlindReview(await actions.mustLoad(req.db, seat.detailed_proposal_id), seat.id);
    if (!review) throw actions.fail(404, 'Assigned review not found.');
    const { data: me, error: meError } = await req.db.from('users').select('first_name, middle_name, last_name, suffix').eq('id', req.user.id).maybeSingle();
    if (meError) throw actions.fail(503, 'Unable to read your profile.');
    const buffer = await ndaDocx.render({ code: review.code, title: review.title, reviewerName: queries.fullName(me), date: manilaDate() });
    res.set('Content-Type', ndaDocx.DOCX_MIME).set('Cache-Control', 'private, no-store').attachment(ndaDocx.fileNameFor(review.code)).send(buffer);
  } catch (error) { next(error); }
});

router.post('/my-reviews/:reviewId/nda', uploadNda, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.reviewId)) return res.status(400).json({ success: false, message: 'Invalid review ID.' });
    const review = await actions.uploadNda(req.db, { reviewId: req.params.reviewId, userId: req.user.id, file: req.files?.nda?.[0] });
    res.status(201).json({ success: true, data: await refreshDocumentUrls(req.db, review) });
  } catch (error) { next(error); }
});

router.post('/my-reviews/:reviewId/nda/report-emailed', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.reviewId)) return res.status(400).json({ success: false, message: 'Invalid review ID.' });
    const review = await actions.reportNdaEmailed(req.db, { reviewId: req.params.reviewId, userId: req.user.id });
    res.json({ success: true, data: await refreshDocumentUrls(req.db, review) });
  } catch (error) { next(error); }
});

router.post('/my-reviews/:reviewId/submissions', uploadReviewSubmission, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.reviewId)) return res.status(400).json({ success: false, message: 'Invalid review ID.' });
    const result = await actions.submitReview(req.db, { reviewId: req.params.reviewId, userId: req.user.id, body: req.body || {}, files: req.files || {} });
    res.status(201).json({ success: true, data: await refreshDocumentUrls(req.db, result.review), roundOutcome: result.roundOutcome });
  } catch (error) { next(error); }
});

router.post('/my-reviews/:reviewId/response', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.reviewId)) return res.status(400).json({ success: false, message: 'Invalid review ID.' });
    const result = await actions.respondToInvitation(req.db, { reviewId: req.params.reviewId, userId: req.user.id, body: req.body || {} });
    res.json({ success: true, data: result.accepted ? await refreshDocumentUrls(req.db, result.review) : { declined: true } });
  } catch (error) { next(error); }
});

module.exports = router;
