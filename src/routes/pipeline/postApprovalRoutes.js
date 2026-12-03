const express = require('express');
const { requireAuth } = require('../../middlewares/auth/requireAuth');
const { requireRole } = require('../../middlewares/auth/requireRole');
const { fieldsMiddleware } = require('../../middlewares/upload/pipelineUpload');
const { refreshDocumentUrls } = require('../../services/pipelineStorage');
const rules = require('../../services/postApprovalRules');
const documents = require('../../services/postApprovalDocuments');
const templates = require('../../services/postApprovalTemplates');

// Mounted by routes/pipeline/index.js before rpduRoutes, whose blanket guard would 403 a proponent, so every route carries its own guards.
const router = express.Router();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const proponentOnly = [requireAuth, requireRole('PROPONENT', 'ADMIN')];
const uploadPostApproval = fieldsMiddleware([
  { name: 'action_sheet_file', maxCount: 1 },
  { name: 'work_plan_file', maxCount: 1 },
  { name: 'technical_certificate_file', maxCount: 1 },
], true);

router.get('/my-proposals/:id/post-approval-documents', ...proponentOnly, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid proposal ID.' });
    const data = await documents.getForProponent(req.db, { proposalId: req.params.id, userId: req.user.id });
    res.json({ success: true, data: await refreshDocumentUrls(req.db, data) });
  } catch (error) { next(error); }
});

router.post('/my-proposals/:id/post-approval-documents', ...proponentOnly, uploadPostApproval, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid proposal ID.' });
    const data = await documents.upload(req.db, { proposalId: req.params.id, userId: req.user.id, files: req.files || {} });
    res.status(201).json({ success: true, data: await refreshDocumentUrls(req.db, data) });
  } catch (error) { next(error); }
});

router.get('/my-proposals/:id/post-approval-templates/:kind', ...proponentOnly, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid proposal ID.' });
    const kind = rules.parseTemplateKind(req.params.kind);
    if (!kind) return res.status(400).json({ success: false, message: 'Unknown template.' });
    const proposal = await documents.loadOwned(req.db, req.params.id, req.user.id);
    const buffer = await templates.render(kind, { title: proposal.concept?.title || proposal.external?.title || '' });
    res.set('Content-Type', templates.DOCX_MIME).set('Cache-Control', 'private, no-store').attachment(templates.fileNameFor(kind)).send(buffer);
  } catch (error) { next(error); }
});

module.exports = router;
