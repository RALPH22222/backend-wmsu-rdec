const express = require('express');
const { requireAuth } = require('../../middlewares/auth/requireAuth');
const { requireRole } = require('../../middlewares/auth/requireRole');
const { fieldsMiddleware } = require('../../middlewares/upload/pipelineUpload');
const { refreshDocumentUrls } = require('../../services/pipelineStorage');
const checks = require('../../services/documentChecks');

// Mounted by routes/pipeline/index.js ahead of rpduRoutes, so every route carries its own guards.
const router = express.Router();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const rpduOnly = [requireAuth, requireRole('RPDU', 'ADMIN')];
const proponentOnly = [requireAuth, requireRole('PROPONENT', 'ADMIN')];
const uploadCorrection = fieldsMiddleware([{ name: 'revised_file', maxCount: 1 }, { name: 'action_sheet_file', maxCount: 1 }, { name: 'revision_history_file', maxCount: 1 }], true);

const bad = (res, message) => res.status(400).json({ success: false, message });
const validIds = (...ids) => ids.every((id) => uuid.test(id));

router.get('/proposals/:id/document-checks', ...rpduOnly, async (req, res, next) => {
  try {
    if (!validIds(req.params.id)) return bad(res, 'Invalid proposal ID.');
    res.json({ success: true, data: await refreshDocumentUrls(req.db, await checks.rpduPayload(req.db, req.params.id)) });
  } catch (error) { next(error); }
});

router.put('/proposals/:id/revisions/:revisionId/return', ...rpduOnly, async (req, res, next) => {
  try {
    if (!validIds(req.params.id, req.params.revisionId)) return bad(res, 'Invalid ID.');
    if (typeof req.body?.returned !== 'boolean') return bad(res, '`returned` must be true or false.');
    const data = await checks.returnRevision(req.db, { proposalId: req.params.id, revisionId: req.params.revisionId, actorId: req.user.id, returned: req.body.returned, note: req.body.note, items: req.body.items });
    res.json({ success: true, data: await refreshDocumentUrls(req.db, data) });
  } catch (error) { next(error); }
});

router.put('/proposals/:id/post-approval-documents/:documentId/check', ...rpduOnly, async (req, res, next) => {
  try {
    if (!validIds(req.params.id, req.params.documentId)) return bad(res, 'Invalid ID.');
    const data = await checks.checkPostApprovalDocument(req.db, { proposalId: req.params.id, documentId: req.params.documentId, actorId: req.user.id, outcome: req.body?.outcome, note: req.body?.note });
    res.json({ success: true, data: await refreshDocumentUrls(req.db, data) });
  } catch (error) { next(error); }
});

router.get('/my-proposals/:id/returned-revisions', ...proponentOnly, async (req, res, next) => {
  try {
    if (!validIds(req.params.id)) return bad(res, 'Invalid proposal ID.');
    res.json({ success: true, data: await refreshDocumentUrls(req.db, await checks.returnedRevisionsFor(req.db, req.params.id, req.user.id)) });
  } catch (error) { next(error); }
});

router.post('/my-proposals/:id/revisions/:revisionId/corrections', ...proponentOnly, uploadCorrection, async (req, res, next) => {
  try {
    if (!validIds(req.params.id, req.params.revisionId)) return bad(res, 'Invalid ID.');
    const data = await checks.correctRevision(req.db, { proposalId: req.params.id, revisionId: req.params.revisionId, userId: req.user.id, uploaded: req.files || {} });
    res.json({ success: true, data: await refreshDocumentUrls(req.db, data) });
  } catch (error) { next(error); }
});

module.exports = router;
