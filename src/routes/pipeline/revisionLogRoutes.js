const express = require('express');
const { requireAuth } = require('../../middlewares/auth/requireAuth');
const { requireRole } = require('../../middlewares/auth/requireRole');
const { refreshDocumentUrls } = require('../../services/pipelineStorage');
const { manilaDate } = require('../../services/actionSheetDocx');
const log = require('../../services/revisionLog');
const logDocx = require('../../services/revisionLogDocx');

// Mounted by routes/pipeline/index.js before rpduRoutes, so every route carries its own guards.
// RPDU-internal: nothing here is ever returned by a proponent or evaluator endpoint.
const router = express.Router();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const staffOnly = [requireAuth, requireRole('RPDU', 'ADMIN')];
const invalid = (res, errors) => res.status(400).json({ success: false, message: errors.join('. '), errors });
const badId = (res, what) => res.status(400).json({ success: false, message: `Invalid ${what}.` });

const freshPayload = async (req, proposalId) => {
  const payload = await log.getLog(req.db, proposalId);
  return log.finalizePayload(await refreshDocumentUrls(req.db, payload));
};

// Declared before `/:entryId` so "export" is never read as an entry id.
router.get('/proposals/:id/revision-log/export', ...staffOnly, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res, 'proposal ID');
    const payload = await log.getLog(req.db, req.params.id);
    const buffer = await logDocx.render({ code: payload.code, title: payload.title, entries: payload.entries, date: manilaDate() });
    res.set('Content-Type', logDocx.DOCX_MIME).set('Cache-Control', 'private, no-store').attachment(logDocx.fileNameFor(payload.code)).send(buffer);
  } catch (error) { next(error); }
});

router.get('/proposals/:id/revision-log', ...staffOnly, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res, 'proposal ID');
    res.json({ success: true, data: await freshPayload(req, req.params.id) });
  } catch (error) { next(error); }
});

router.post('/proposals/:id/revision-log', ...staffOnly, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res, 'proposal ID');
    const current = await log.getLog(req.db, req.params.id); // 404s an unknown proposal
    const parsed = log.validateCreateInput(req.body, { validRefKeys: new Set(current.validRefKeys), today: manilaDate() });
    if (!parsed.ok) return invalid(res, parsed.errors);
    if (parsed.value.mode === 'remark') await log.upsertRemark(req.db, req.params.id, req.user.id, parsed.value);
    else await log.createManual(req.db, req.params.id, req.user.id, parsed.value);
    res.status(parsed.value.mode === 'manual' ? 201 : 200).json({ success: true, data: await freshPayload(req, req.params.id) });
  } catch (error) { next(error); }
});

router.put('/proposals/:id/revision-log/:entryId', ...staffOnly, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res, 'proposal ID');
    if (!uuid.test(req.params.entryId)) return badId(res, 'entry ID');
    const row = await log.findStored(req.db, req.params.id, req.params.entryId);
    const parsed = log.validateUpdateInput(req.body, row, { today: manilaDate() });
    if (!parsed.ok) return invalid(res, parsed.errors);
    const after = { remarks: parsed.value.remarks ?? row.remarks, label: 'version_label' in parsed.value ? parsed.value.version_label : row.version_label };
    if (row.ref_key && !after.remarks && !after.label) await log.deleteManual(req.db, req.params.id, row.id);
    else await log.updateStored(req.db, req.params.id, req.user.id, row.id, parsed.value);
    res.json({ success: true, data: await freshPayload(req, req.params.id) });
  } catch (error) { next(error); }
});

router.delete('/proposals/:id/revision-log/:entryId', ...staffOnly, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return badId(res, 'proposal ID');
    if (!uuid.test(req.params.entryId)) return badId(res, 'entry ID');
    const row = await log.findStored(req.db, req.params.id, req.params.entryId);
    if (row.ref_key) return res.status(409).json({ success: false, message: 'Remarks on a system entry are cleared by saving them empty, not deleted.' });
    await log.deleteManual(req.db, req.params.id, row.id);
    res.json({ success: true, data: await freshPayload(req, req.params.id) });
  } catch (error) { next(error); }
});

module.exports = router;
