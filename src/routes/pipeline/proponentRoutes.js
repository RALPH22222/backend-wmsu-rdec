const express = require('express');
const { saveExternalPacket } = require('../../services/externalFundingIntake');
const { requireAuth, requireAuthWithoutCallWindow } = require('../../middlewares/auth/requireAuth');
const { requireRole } = require('../../middlewares/auth/requireRole');
const { uploadDetailedProposal, uploadExternalFundingRequest, uploadRevision } = require('../../middlewares/upload/pipelineUpload');
const queries = require('../../services/pipelineQueries');
const actions = require('../../services/pipelineActions');
const { parseRound, canUploadRevision } = require('../../services/pipelineRules');
const { refreshDocumentUrls } = require('../../services/pipelineStorage');
const { compileRevisionHistory, DOCX_MIME } = require('../../services/revisionHistoryDocx');

const router = express.Router();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// ADMIN is the superset of every role, so it may act in the proponent routes too.
// Handlers scope by req.user.id, so an admin acts with its own identity.
const proponentOnly = [requireAuth, requireRole('PROPONENT', 'ADMIN')];
const externalFundingProponentOnly = [requireAuthWithoutCallWindow, requireRole('PROPONENT', 'ADMIN')];

router.get('/external-funding-requests', ...externalFundingProponentOnly, async (req, res, next) => {
  try {
    const { data, error } = await req.db.from('external_funding_requests')
      .select('id, title, reference, manuscript_path, manuscript_name, cleared_at, request_form_path, approval_letter_path, request_form_name, approval_letter_name, status, submitted_at')
      .eq('proponent_id', req.user.id).order('submitted_at', { ascending: false });
    if (error) throw error;
    const requests = await Promise.all((data || []).map(async (row) => {
      const bucket = req.db.storage.from('proposals');
      const [form, letter] = await Promise.all([
        bucket.createSignedUrl(row.request_form_path, 60 * 60),
        bucket.createSignedUrl(row.approval_letter_path, 60 * 60),
      ]);
      if (form.error || letter.error) throw new Error(form.error?.message || letter.error?.message || 'Unable to create document links.');
      const manuscript = row.manuscript_path ? await bucket.createSignedUrl(row.manuscript_path, 3600) : null;
      if (manuscript?.error) throw new Error("Unable to open manuscript. Retry.");
      return {
        title: row.title, reference: row.reference, manuscriptName: row.manuscript_name, manuscriptUrl: manuscript?.data?.signedUrl || null, clearedAt: row.cleared_at, complete: Boolean(row.title && row.manuscript_path),
        id: row.id,
        requestFormName: row.request_form_name,
        requestFormUrl: form.data.signedUrl,
        approvalLetterName: row.approval_letter_name,
        approvalLetterUrl: letter.data.signedUrl,
        status: row.status,
        submittedAt: row.submitted_at,
      };
    }));
    res.json({ success: true, data: requests });
  } catch (error) { next(error); }
});

router.post('/external-funding-requests', ...externalFundingProponentOnly, uploadExternalFundingRequest, async (req, res, next) => {
  try {
    const data = await saveExternalPacket(req.db, { actorId: req.user.id, ownerId: req.user.id, body: req.body, files: req.files });
    res.status(201).json({ success: true, data: { id: data.id, status: data.status, submittedAt: data.submitted_at } });
  } catch (error) { next(error); }
});
router.put('/external-funding-requests/:id/complete', requireAuthWithoutCallWindow, requireRole('PROPONENT', 'RPDU', 'ADMIN'), uploadExternalFundingRequest, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid request ID.' });
    const data = await saveExternalPacket(req.db, { actorId: req.user.id, ownerId: req.role === 'PROPONENT' ? req.user.id : undefined, requestId: req.params.id, body: req.body, files: req.files });
    res.json({ success: true, data: { id: data.id } });
  } catch (error) { next(error); }
});

router.get('/my-proposals', ...proponentOnly, async (req, res, next) => {
  try {
    const [rows, concepts] = await Promise.all([
      queries.listProposalGraphs(req.db, { proponentId: req.user.id }),
      queries.listMyConcepts(req.db, req.user.id),
    ]);
    res.json({ success: true, data: await refreshDocumentUrls(req.db, { proposals: rows.map(queries.toProponentProposal), ...concepts }) });
  } catch (error) { next(error); }
});

router.post('/proposals', ...proponentOnly, uploadDetailedProposal, async (req, res, next) => {
  try {
    const conceptProposalId = req.body?.conceptProposalId;
    if (typeof conceptProposalId !== 'string' || !uuid.test(conceptProposalId)) return res.status(400).json({ success: false, message: 'Invalid concept proposal ID.' });
    const proposal = await actions.submitDetailedProposal(req.db, { conceptProposalId, userId: req.user.id, file: req.files?.detailed_file?.[0], anonymityAttested: req.body?.anonymity_attested });
    res.status(201).json({ success: true, data: await refreshDocumentUrls(req.db, proposal) });
  } catch (error) { next(error); }
});

router.post('/proposals/:id/post-aihr', ...proponentOnly, uploadDetailedProposal, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid proposal ID.' });
    const data = await actions.updateAfterAihr(req.db, { proposalId: req.params.id, userId: req.user.id, file: req.files?.detailed_file?.[0], anonymityAttested: req.body?.anonymity_attested });
    res.json({ success: true, data: await refreshDocumentUrls(req.db, data) });
  } catch (error) { next(error); }
});

router.post('/proposals/:id/revisions', ...proponentOnly, uploadRevision, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid proposal ID.' });
    const proposal = await actions.uploadRevision(req.db, { proposalId: req.params.id, userId: req.user.id, files: req.files || {}, notes: req.body?.notes, historyDraft: req.body?.revision_history_draft, historyReviewed: req.body?.history_reviewed, anonymityAttested: req.body?.anonymity_attested });
    res.status(201).json({ success: true, data: await refreshDocumentUrls(req.db, proposal) });
  } catch (error) { next(error); }
});

router.post('/my-proposals/:id/revision-history/draft', ...proponentOnly, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid proposal ID.' });
    const proposal = await queries.loadProposalGraph(req.db, req.params.id);
    if (!proposal || proposal.proponent_id !== req.user.id) return res.status(404).json({ success: false, message: 'Detailed proposal not found.' });
    const gate = canUploadRevision(proposal.status);
    if (!gate.ok) return res.status(409).json({ success: false, message: gate.reason });
    const buffer = await compileRevisionHistory(req.db, proposal, req.body);
    res.setHeader('Content-Type', DOCX_MIME);
    res.setHeader('Content-Disposition', 'attachment; filename="Revision_History_FR-009.01_Draft.docx"');
    res.setHeader('Content-Length', buffer.length);
    res.setHeader('Cache-Control', 'no-store');
    res.end(buffer);
  } catch (error) { next(error); }
});

router.post('/my-proposals/:id/clarifications', ...proponentOnly, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid proposal ID.' });
    const round = parseRound(req.body?.round);
    if (!round) return res.status(400).json({ success: false, message: 'Invalid round.' });
    const proposal = await actions.postClarification(req.db, { proposalId: req.params.id, round, userId: req.user.id, role: 'PROPONENT', body: req.body?.body });
    res.status(201).json({ success: true, data: await refreshDocumentUrls(req.db, proposal) });
  } catch (error) { next(error); }
});

module.exports = router;
