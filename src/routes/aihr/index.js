const express = require('express');
const { requireAuth } = require('../../middlewares/auth/requireAuth');
const { requireRole } = require('../../middlewares/auth/requireRole');
const { uploadAihrScoresheet, uploadAihrProxyReason, uploadAihrPresentation } = require('../../middlewares/upload/pipelineUpload');
const queries = require('../../services/aihrQueries');
const actions = require('../../services/aihrActions');
const attendance = require('../../services/aihrAttendance');
const invitations = require('../../services/aihrInvitation');
const proxies = require('../../services/aihrProxy');
const responses = require('../../services/aihrResponses');
const resultSummaryDocx = require('../../services/aihrResultSummaryDocx');
const { refreshDocumentUrls } = require('../../services/pipelineStorage');

const router = express.Router();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const badId = (res) => res.status(400).json({ success: false, message: 'Invalid concept proposal ID.' });
const sendError = (res, error, next) => (error.errors ? res.status(error.status).json({ success: false, message: error.message, errors: error.errors }) : next(error));

router.use(requireAuth);

// These AIHR proponent-responder routes are scoped to req.user.id (see services/aihrProxy.js).
// ADMIN is admitted as a superset role and sees only its own (normally empty) invitations.
// Double-blind review (staff/evaluator assignments) is preserved; routes remain user-scoped.
// (see tests/rpduStageAccess.test.js). Admin oversight of AIHR invitations lives on the RPDU/admin pages.
router.get('/invitations/mine', requireRole('PROPONENT', 'ADMIN'), async (req, res, next) => {
  try { res.json({ success: true, data: await refreshDocumentUrls(req.db, await proxies.listMyInvitations(req.db, req.user.id)) }); } catch (error) { next(error); }
});
router.post('/concepts/:id/invitation/reply', requireRole('PROPONENT', 'ADMIN'), async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res);
    res.json({ success: true, data: await responses.replyToInvitation(req.db, { conceptId: req.params.id, userId: req.user.id, body: req.body }) });
  } catch (error) { next(error); }
});
router.post('/concepts/:id/proxy', requireRole('PROPONENT', 'ADMIN'), uploadAihrProxyReason, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res);
    res.json({ success: true, data: await proxies.requestProxy(req.db, { conceptId: req.params.id, userId: req.user.id, body: req.body, file: req.files?.reason_file?.[0] }) });
  } catch (error) { next(error); }
});
router.post('/concepts/:id/presentation', requireRole('PROPONENT', 'ADMIN'), uploadAihrPresentation, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res);
    res.json({ success: true, data: await refreshDocumentUrls(req.db, await proxies.submitPresentation(req.db, { conceptId: req.params.id, userId: req.user.id, file: req.files?.presentation_file?.[0] })) });
  } catch (error) { next(error); }
});

router.use(requireRole('RPDU', 'ADMIN'));
router.put('/proxy-requests/:id', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res);
    res.json({ success: true, data: await proxies.decideProxy(req.db, { requestId: req.params.id, actorId: req.user.id, body: req.body }) });
  } catch (error) { next(error); }
});

router.put('/concepts/:id/invitation', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res);
    res.json({ success: true, data: await invitations.saveInvitation(req.db, { conceptId: req.params.id, actorId: req.user.id, body: req.body }) });
  } catch (error) { next(error); }
});

router.post('/concepts/:id/invitation/send', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res);
    const result = await invitations.sendInvitationRecipient(req.db, { conceptId: req.params.id, actorId: req.user.id, body: req.body });
    res.json({ success: true, data: result.invitation, warning: result.warning });
  } catch (error) { next(error); }
});

router.post('/concepts/:id/invitation/dispatch', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res);
    const result = await invitations.dispatchInvitation(req.db, { conceptId: req.params.id, actorId: req.user.id, body: req.body });
    res.json({ success: true, data: result.invitation, warning: result.warning });
  } catch (error) { next(error); }
});

router.post('/concepts/:id/notice', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res);
    const row = await queries.loadAihrConcept(req.db, req.params.id);
    const result = Array.isArray(row?.aihr) ? row.aihr[0] : row?.aihr;
    const person = Array.isArray(row?.proponent) ? row.proponent[0] : row?.proponent;
    if (!row || result?.verdict !== 'PASS') return res.status(409).json({ success: false, message: 'A current AIHR PASS is required.' });
    const delivery = await require('../../services/aihrPassNotice').dispatchAihrPassNotice(req.db, { concept: { id: row.id, title: row.title, proponent_id: person?.id }, result, actorId: req.user.id });
    res.json({ success: true, data: delivery });
  } catch (error) { next(error); }
});

router.get('/concepts/:id/attendance', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res);
    res.json({ success: true, data: await attendance.readAttendance(req.db, req.params.id) });
  } catch (error) { next(error); }
});
router.put('/concepts/:id/attendance', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res);
    res.json({ success: true, data: await attendance.saveAttendance(req.db, req.params.id, req.user.id, req.body) });
  } catch (error) { next(error); }
});

router.get('/concepts', async (req, res, next) => {
  try { res.json({ success: true, data: await refreshDocumentUrls(req.db, queries.toAihrConcepts(await queries.listAihrConcepts(req.db))) }); } catch (error) { next(error); }
});

router.get('/result-summary/docx', async (req, res, next) => {
  try {
    const scope = req.query.scope === 'enbanc' ? 'enbanc' : 'all';
    const callId = typeof req.query.callId === 'string' && req.query.callId.trim() ? req.query.callId.trim() : null;
    if (callId && !uuid.test(callId)) return res.status(400).json({ success: false, message: 'Invalid call ID.' });
    const concepts = queries.toAihrConcepts(await queries.listAihrConcepts(req.db));
    const items = resultSummaryDocx.selectSummaryItems(concepts, { scope, callId });
    const { data: actor } = await req.db.from('users').select('first_name, middle_name, last_name, suffix').eq('id', req.user.id).maybeSingle();
    const generatedBy = [actor?.first_name, actor?.middle_name, actor?.last_name, actor?.suffix].filter(Boolean).join(' ');
    const buffer = await resultSummaryDocx.render({ items, scope, generatedBy });
    res.set('Content-Type', resultSummaryDocx.DOCX_MIME)
      .set('Cache-Control', 'private, no-store')
      .attachment(resultSummaryDocx.fileNameFor(scope))
      .send(buffer);
  } catch (error) { next(error); }
});

router.put('/concepts/:id/verdict', uploadAihrScoresheet, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res);
    const result = await actions.logVerdict(req.db, { conceptId: req.params.id, actorId: req.user.id, body: req.body || {}, file: req.files?.scoresheet_file?.[0] });
    res.json({ success: true, data: await refreshDocumentUrls(req.db, result.concept), warning: result.warning });
  } catch (error) { sendError(res, error, next); }
});

router.put('/concepts/:id/deliberation', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res);
    const result = await actions.recordDecision(req.db, { conceptId: req.params.id, actorId: req.user.id, body: req.body || {} });
    res.json({ success: true, data: await refreshDocumentUrls(req.db, result.concept), warning: result.warning || null });
  } catch (error) { sendError(res, error, next); }
});

router.delete('/concepts/:id/deliberation', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res);
    const result = await actions.withdrawDecision(req.db, { conceptId: req.params.id });
    res.json({ success: true, data: await refreshDocumentUrls(req.db, result.concept), warning: result.warning || null });
  } catch (error) { next(error); }
});

module.exports = router;
