const express = require('express');
const { requireAuth } = require('../../middlewares/auth/requireAuth');
const { requireRole } = require('../../middlewares/auth/requireRole');
const { uploadAihrScoresheet } = require('../../middlewares/upload/pipelineUpload');
const queries = require('../../services/aihrQueries');
const actions = require('../../services/aihrActions');
const { refreshDocumentUrls } = require('../../services/pipelineStorage');

const router = express.Router();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const badId = (res) => res.status(400).json({ success: false, message: 'Invalid concept proposal ID.' });
const sendError = (res, error, next) => (error.errors ? res.status(error.status).json({ success: false, message: error.message, errors: error.errors }) : next(error));

router.use(requireAuth, requireRole('RPDU', 'ADMIN'));

router.get('/concepts', async (req, res, next) => {
  try { res.json({ success: true, data: await refreshDocumentUrls(req.db, (await queries.listAihrConcepts(req.db)).map(queries.toAihrConcept)) }); } catch (error) { next(error); }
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
