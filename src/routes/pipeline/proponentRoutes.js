const express = require('express');
const { requireAuth } = require('../../middlewares/auth/requireAuth');
const { requireRole } = require('../../middlewares/auth/requireRole');
const { uploadDetailedProposal, uploadRevision } = require('../../middlewares/upload/pipelineUpload');
const queries = require('../../services/pipelineQueries');
const actions = require('../../services/pipelineActions');
const { parseRound } = require('../../services/pipelineRules');

const router = express.Router();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const proponentOnly = [requireAuth, requireRole('PROPONENT')];

router.get('/my-proposals', ...proponentOnly, async (req, res, next) => {
  try {
    const [rows, concepts] = await Promise.all([
      queries.listProposalGraphs(req.db, { proponentId: req.user.id }),
      queries.listMyConcepts(req.db, req.user.id),
    ]);
    res.json({ success: true, data: { proposals: rows.map(queries.toProponentProposal), ...concepts } });
  } catch (error) { next(error); }
});

router.post('/proposals', ...proponentOnly, uploadDetailedProposal, async (req, res, next) => {
  try {
    const conceptProposalId = req.body?.conceptProposalId;
    if (typeof conceptProposalId !== 'string' || !uuid.test(conceptProposalId)) return res.status(400).json({ success: false, message: 'Invalid concept proposal ID.' });
    const proposal = await actions.submitDetailedProposal(req.db, { conceptProposalId, userId: req.user.id, file: req.files?.detailed_file?.[0] });
    res.status(201).json({ success: true, data: proposal });
  } catch (error) { next(error); }
});

router.post('/proposals/:id/revisions', ...proponentOnly, uploadRevision, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid proposal ID.' });
    const proposal = await actions.uploadRevision(req.db, { proposalId: req.params.id, userId: req.user.id, files: req.files || {}, notes: req.body?.notes });
    res.status(201).json({ success: true, data: proposal });
  } catch (error) { next(error); }
});

router.post('/my-proposals/:id/clarifications', ...proponentOnly, async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid proposal ID.' });
    const round = parseRound(req.body?.round);
    if (!round) return res.status(400).json({ success: false, message: 'Invalid round.' });
    const proposal = await actions.postClarification(req.db, { proposalId: req.params.id, round, userId: req.user.id, role: 'PROPONENT', body: req.body?.body });
    res.status(201).json({ success: true, data: proposal });
  } catch (error) { next(error); }
});

module.exports = router;
