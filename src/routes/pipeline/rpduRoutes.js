const express = require('express');
const { requireAuth, requireAuthWithoutCallWindow } = require('../../middlewares/auth/requireAuth');
const { requireRole, requireRpduHead } = require('../../middlewares/auth/requireRole');
const queries = require('../../services/pipelineQueries');
const actions = require('../../services/pipelineActions');
const { parseRound } = require('../../services/pipelineRules');
const { uploadReviewSubmission, uploadNda } = require('../../middlewares/upload/pipelineUpload');
const ndaDocx = require('../../services/ndaDocx');
const { manilaDate } = require('../../services/actionSheetDocx');
const { listReceivedExternalFundingRequests, getExternalFundingDocumentUrl } = require('../../services/externalFundingQueries');
const { saveEvaluatorProfile } = require('../../services/evaluatorProfiles');
const temporaryEvaluators = require('../../services/temporaryEvaluators');
const { createRateLimiter } = require('../../middlewares/rateLimit/createRateLimiter');
const { refreshDocumentUrls } = require('../../services/pipelineStorage');
const { parseProposalFilters, filterPipelineProposals } = require('../../services/proposalFilters');

const temporaryEvaluatorCreateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: 'Too many temporary evaluator creation attempts. Please wait a few minutes before trying again.',
});
const temporaryEvaluatorInviteLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 15,
  message: 'Too many evaluator email invitation requests. Please wait a few minutes before trying again.',
});
const temporaryEvaluatorReopenLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: 'Too many account reopen requests. Please wait a few minutes before trying again.',
});
const { saveFundingClassification } = require('../../services/fundingClassification');
const outsourced = require('../../services/outsourcedProjects');

const router = express.Router();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const badId = (res, what = 'ID') => res.status(400).json({ success: false, message: `Invalid ${what}.` });
const proposalData = async (req, proposal) => ({
  ...await refreshDocumentUrls(req.db, proposal),
  canCheckRevision: req.role === 'ADMIN' || req.isRpduHead === true,
  canManageReviewers: req.role === 'ADMIN' || req.isRpduHead === true,
  // canPublishSummary stays the formatter's state-only flag (the round allows publishing); canApproveOutcome says whether this caller may.
  canApproveOutcome: req.role === 'ADMIN' || req.isRpduHead === true,
});

const externalFundingStaffOnly = [requireAuthWithoutCallWindow, requireRole('RPDU', 'ADMIN')];

router.get('/external-funding-requests/received', ...externalFundingStaffOnly, async (req, res, next) => {
  try {
    res.json({ success: true, data: (await listReceivedExternalFundingRequests(req.db)).map((row) => ({ ...row, canClear: req.role === 'ADMIN' || req.isRpduHead === true })) });
  } catch (error) { next(error); }
});

router.get('/external-funding-requests/:id/documents/:kind', ...externalFundingStaffOnly, async (req, res, next) => {
  try {
    const url = await getExternalFundingDocumentUrl(req.db, req.params.id, req.params.kind);
    res.json({ success: true, data: { url } });
  } catch (error) { next(error); }
});

router.post('/external-funding-requests/:id/clear', ...externalFundingStaffOnly, requireRpduHead, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res);
    const { data, error } = await req.db.rpc('rpdu_clear_external', { request_id: req.params.id, actor_id: req.user.id, note: typeof req.body?.note === 'string' ? req.body.note.trim() : '' });
    if (error) throw Object.assign(new Error(error.message), { status: error.code === '42501' ? 403 : ['23514', '40P01'].includes(error.code) ? 409 : 503 });
    res.json({ success: true, data: { proposalId: data } });
  } catch (error) { next(error); }
});

router.use(requireAuth, requireRole('RPDU', 'ADMIN'));

router.get('/proposals', async (req, res, next) => {
  try {
    const rows = await queries.listProposalGraphs(req.db);
    const proposals = filterPipelineProposals(rows.map(queries.toRpduProposal), parseProposalFilters(req.query));
    res.json({ success: true, data: await Promise.all(proposals.map((proposal) => proposalData(req, proposal))) });
  } catch (error) { next(error); }
});

router.get('/outsourced-projects', async (req, res, next) => {
  try { res.json({ success: true, data: await refreshDocumentUrls(req.db, await outsourced.listOutsourcedProjects(req.db)) }); }
  catch (error) { next(error); }
});

router.get('/outsourced-projects/:id', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res, 'proposal ID');
    res.json({ success: true, data: await refreshDocumentUrls(req.db, await outsourced.getOutsourcedProject(req.db, req.params.id)) });
  } catch (error) { next(error); }
});

router.get('/proposals/:id', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res, 'proposal ID');
    const row = await queries.loadProposalGraph(req.db, req.params.id);
    if (!row) return res.status(404).json({ success: false, message: 'Detailed proposal not found.' });
    res.json({ success: true, data: await proposalData(req, queries.toRpduProposal(row)) });
  } catch (error) { next(error); }
});

router.put('/proposals/:id/funding-classification', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res, 'proposal ID');
    const proposal = await saveFundingClassification(req.db, req.params.id, req.body?.fundingClassification);
    res.json({ success: true, data: await proposalData(req, proposal) });
  } catch (error) { next(error); }
});

router.get('/evaluators', async (req, res, next) => {
  try {
    const includeTempCredentials = req.role === 'ADMIN' || req.isRpduHead === true;
    res.json({ success: true, data: await queries.listEvaluators(req.db, { includeTempCredentials }) });
  } catch (error) { next(error); }
});

router.put('/evaluators/:id/profile', async (req, res, next) => {
  try {
    const profile = await saveEvaluatorProfile(req.db, req.params.id, req.body);
    res.json({ success: true, data: profile });
  } catch (error) { next(error); }
});

router.post('/evaluators/temporary', requireRpduHead, temporaryEvaluatorCreateLimiter, async (req, res, next) => {
  try {
    const created = await temporaryEvaluators.createTemporaryEvaluator(req.db, { body: req.body });
    res.status(201).json({ success: true, data: created });
  } catch (error) { next(error); }
});

router.get('/evaluators/temporary/invitations', requireRpduHead, async (req, res, next) => {
  try {
    const invitations = await temporaryEvaluators.listPendingTemporaryEvaluatorInvitations(req.db);
    res.json({ success: true, data: invitations });
  } catch (error) { next(error); }
});

router.post('/evaluators/temporary/invitations', requireRpduHead, temporaryEvaluatorInviteLimiter, async (req, res, next) => {
  try {
    const sent = await temporaryEvaluators.sendTemporaryEvaluatorInvitation(req.db, {
      body: req.body,
      actorId: req.user.id,
      origin: req.headers.origin,
    });
    res.status(201).json({ success: true, data: sent });
  } catch (error) { next(error); }
});

router.delete('/evaluators/temporary/invitations/:id', requireRpduHead, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res, 'invitation ID');
    const cancelled = await temporaryEvaluators.revokeTemporaryEvaluatorInvitation(req.db, req.params.id);
    res.json({ success: true, data: cancelled });
  } catch (error) { next(error); }
});

router.post('/evaluators/:id/reopen', requireRpduHead, temporaryEvaluatorReopenLimiter, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res, 'evaluator ID');
    const reopened = await temporaryEvaluators.reopenTemporaryEvaluator(req.db, req.params.id);
    res.json({ success: true, data: reopened });
  } catch (error) { next(error); }
});

router.post('/evaluators/:id/deactivate', requireRpduHead, temporaryEvaluatorReopenLimiter, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res, 'evaluator ID');
    const result = await temporaryEvaluators.deactivateEvaluator(req.db, req.params.id);
    res.json({ success: true, data: result });
  } catch (error) { next(error); }
});

router.post('/evaluators/:id/reactivate', requireRpduHead, temporaryEvaluatorReopenLimiter, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res, 'evaluator ID');
    const result = await temporaryEvaluators.reactivateEvaluator(req.db, req.params.id);
    res.json({ success: true, data: result });
  } catch (error) { next(error); }
});

router.post('/proposals/:id/reviews/:reviewId/invitation', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id) || !uuid.test(req.params.reviewId)) return badId(res);
    const data = await require('../../services/externalReviewInvitation').issueExternalInvitation(req.db, { proposalId: req.params.id, reviewId: req.params.reviewId, actorId: req.user.id });
    res.status(201).json({ success: true, data });
  } catch (error) { next(error); }
});

router.post('/proposals/:id/reviews', requireRpduHead, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res, 'proposal ID');
    if (req.body?.mode === 'EMAIL_ONLY') {
      const result = await actions.assignEmailOnlyEvaluator(req.db, {
        proposalId: req.params.id,
        name: req.body?.name,
        email: req.body?.email,
        affiliation: req.body?.affiliation,
        actorId: req.user.id,
      });
      return res.status(201).json({ success: true, data: await proposalData(req, result.proposal), warning: result.warning || null });
    }
    const evaluatorId = req.body?.evaluatorId;
    if (typeof evaluatorId !== 'string' || !uuid.test(evaluatorId)) return badId(res, 'evaluator ID');
    const result = await actions.assignEvaluator(req.db, { proposalId: req.params.id, evaluatorId, actorId: req.user.id, origin: req.headers.origin });
    res.status(201).json({ success: true, data: await proposalData(req, result.proposal), warning: result.warning || null });
  } catch (error) { next(error); }
});

// RPDU/ADMIN downloads a seat's pre-filled NDA .docx template (e.g. to email manually to an email-only reviewer).
router.get('/proposals/:id/reviews/:reviewId/nda-template', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res, 'proposal ID');
    if (!uuid.test(req.params.reviewId)) return badId(res, 'review ID');
    const row = await actions.mustLoad(req.db, req.params.id);
    const proposal = queries.toRpduProposal(row);
    const seat = proposal.panel.find((item) => item.id === req.params.reviewId);
    if (!seat) return res.status(404).json({ success: false, message: 'Assignment not found.' });
    const buffer = await ndaDocx.render({
      code: proposal.code,
      title: proposal.title,
      reviewerName: seat.evaluatorName,
      date: manilaDate(),
    });
    res.set('Content-Type', ndaDocx.DOCX_MIME).set('Cache-Control', 'private, no-store').attachment(ndaDocx.fileNameFor(proposal.code)).send(buffer);
  } catch (error) { next(error); }
});

// RPDU/ADMIN records a signed NDA received by email for any open seat (portal or email-only).
router.post('/proposals/:id/reviews/:reviewId/nda', uploadNda, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res, 'proposal ID');
    if (!uuid.test(req.params.reviewId)) return badId(res, 'review ID');
    const proposal = await actions.recordEmailedNda(req.db, {
      proposalId: req.params.id,
      reviewId: req.params.reviewId,
      actorId: req.user.id,
      file: req.files?.nda?.[0],
    });
    res.status(201).json({ success: true, data: await proposalData(req, proposal) });
  } catch (error) { next(error); }
});

router.delete('/reviews/:reviewId', requireRpduHead, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.reviewId)) return badId(res, 'assignment ID');
    const proposal = await actions.unassignEvaluator(req.db, { reviewId: req.params.reviewId, actorId: req.user.id });
    res.json({ success: true, data: await proposalData(req, proposal) });
  } catch (error) { next(error); }
});

router.put('/proposals/:id/revisions/:revisionId/check', requireRpduHead, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res, 'proposal ID');
    if (!uuid.test(req.params.revisionId)) return badId(res, 'revision ID');
    if (typeof req.body?.checked !== 'boolean') return res.status(400).json({ success: false, message: '`checked` must be true or false.' });
    const proposal = await actions.checkRevision(req.db, { proposalId: req.params.id, revisionId: req.params.revisionId, actorId: req.user.id, checked: req.body.checked, note: req.body.note });
    res.json({ success: true, data: await proposalData(req, proposal) });
  } catch (error) { next(error); }
});

// RPDU/ADMIN verifies or rejects an evaluator's signed NDA (any RPDU staff member, not only the Head).
router.put('/reviews/:reviewId/nda-check', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.reviewId)) return badId(res, 'review ID');
    if (typeof req.body?.outcome !== 'string') return res.status(400).json({ success: false, message: '`outcome` must be VERIFIED or REJECTED.' });
    const proposal = await actions.checkNda(req.db, { reviewId: req.params.reviewId, actorId: req.user.id, outcome: req.body.outcome, note: req.body.note });
    res.json({ success: true, data: await proposalData(req, proposal) });
  } catch (error) { next(error); }
});

router.put('/proposals/:id/anonymity', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res, 'proposal ID');
    if (typeof req.body?.checked !== 'boolean') return res.status(400).json({ success: false, message: '`checked` must be true or false.' });
    const proposal = await actions.checkAnonymity(req.db, { proposalId: req.params.id, actorId: req.user.id, checked: req.body.checked, expectedUpdatedAt: req.body.expectedUpdatedAt });
    res.json({ success: true, data: await proposalData(req, proposal) });
  } catch (error) { next(error); }
});

router.put('/proposals/:id/project-period', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res, 'proposal ID');
    const proposal = await actions.setProjectPeriod(req.db, { proposalId: req.params.id, actorId: req.user.id, body: { startDate: req.body?.startDate, durationMonths: req.body?.durationMonths } });
    res.json({ success: true, data: await proposalData(req, proposal) });
  } catch (error) { next(error); }
});

router.post('/proposals/:id/forward', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res, 'proposal ID');
    const proposal = await actions.forwardToReo(req.db, { proposalId: req.params.id, actorId: req.user.id });
    res.json({ success: true, data: await proposalData(req, proposal) });
  } catch (error) {
    if (error.items) return res.status(409).json({ success: false, message: error.message, items: error.items });
    next(error);
  }
});

router.put('/proposals/:id/action-sheets/:round', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res, 'proposal ID');
    const round = parseRound(req.params.round);
    if (!round) return badId(res, 'round');
    const proposal = await actions.buildActionSheet(req.db, { proposalId: req.params.id, round, actorId: req.user.id, body: { points: req.body?.points, otherComments: req.body?.otherComments } });
    res.json({ success: true, data: await proposalData(req, proposal) });
  } catch (error) { next(error); }
});

const summaryBody = (req) => ({
  points: req.body?.points, remarks: req.body?.remarks, coverNote: req.body?.coverNote,
  includeEvaluatorMessages: req.body?.includeEvaluatorMessages, includeReviewAttachments: req.body?.includeReviewAttachments,
});

// Any RPDU staff member or ADMIN prepares (saves) the summary; only the Head or ADMIN approves and sends it (publish, resend).
router.put('/proposals/:id/summaries/:round', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res, 'proposal ID');
    const round = parseRound(req.params.round);
    if (!round) return badId(res, 'round');
    const proposal = await actions.saveSummary(req.db, { proposalId: req.params.id, round, actorId: req.user.id, body: summaryBody(req) });
    res.json({ success: true, data: await proposalData(req, proposal) });
  } catch (error) { next(error); }
});

router.post('/proposals/:id/summaries/:round/publish', requireRpduHead, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res, 'proposal ID');
    const round = parseRound(req.params.round);
    if (!round) return badId(res, 'round');
    const { proposal, warning } = await actions.publishSummary(req.db, { proposalId: req.params.id, round, actorId: req.user.id, body: summaryBody(req) });
    res.json({ success: true, data: await proposalData(req, proposal), warning });
  } catch (error) { next(error); }
});

router.post('/proposals/:id/summaries/:round/email', requireRpduHead, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res, 'proposal ID');
    const round = parseRound(req.params.round);
    if (!round) return badId(res, 'round');
    const { proposal, warning } = await actions.resendOutcomeEmail(req.db, { proposalId: req.params.id, round });
    res.json({ success: true, data: await proposalData(req, proposal), warning });
  } catch (error) { next(error); }
});

// RPDU/ADMIN records an evaluation the evaluator sent by e-mail (multipart: assessment_file, optional action_sheet_file).
router.post('/proposals/:id/reviews/:reviewId/email-submission', uploadReviewSubmission, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res, 'proposal ID');
    if (!uuid.test(req.params.reviewId)) return badId(res, 'review ID');
    const proposal = await actions.recordEmailReview(req.db, { proposalId: req.params.id, reviewId: req.params.reviewId, actorId: req.user.id, body: req.body, files: req.files });
    res.status(201).json({ success: true, data: await proposalData(req, proposal) });
  } catch (error) { next(error); }
});

router.post('/proposals/:id/clarifications', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res, 'proposal ID');
    const round = parseRound(req.body?.round);
    if (!round) return badId(res, 'round');
    const proposal = await actions.postClarification(req.db, { proposalId: req.params.id, round, userId: req.user.id, role: 'RPDU', body: req.body?.body });
    res.status(201).json({ success: true, data: await proposalData(req, proposal) });
  } catch (error) { next(error); }
});

module.exports = router;
