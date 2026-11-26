const express = require('express');
const supabase = require('../../config/supabase');
const { requireAuth } = require('../../middlewares/auth/requireAuth');

const { fetchScreeningProposals } = require('../../services/screeningProposals');
const { parseProposalFilters } = require('../../services/proposalFilters');
const { validateScreeningReview } = require('../../services/screeningValidation');
const { refreshDocumentUrls } = require('../../services/pipelineStorage');

const router = express.Router();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const query = async (builder) => {
  const { data, error } = await builder;
  if (error) throw Object.assign(new Error(error.message), { status: error.code === '23514' || error.code === '40P01' ? 409 : 503 });
  return data || [];
};

router.use(requireAuth);
router.use(async (req, res, next) => {
  try {
    if (!supabase.admin) return res.status(503).json({ success: false, message: 'Screening needs the backend service role key.' });
    const user = await query(supabase.admin.from('users').select('role').eq('id', req.user.id).maybeSingle());
    if (!user || !['RPDU', 'ADMIN'].includes(user.role)) return res.status(403).json({ success: false, message: 'RPDU or Admin access required.' });
    req.screeningDb = supabase.admin;
    next();
  } catch (error) { next(error); }
});

router.get('/proposals', async (req, res, next) => {
  try {
    const proposals = await fetchScreeningProposals(req.screeningDb, null, parseProposalFilters(req.query));
    res.json({ success: true, data: await refreshDocumentUrls(req.screeningDb, proposals) });
  } catch (error) { next(error); }
});

router.get('/proposals/:id', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid proposal ID.' });
    const proposal = await fetchScreeningProposals(req.screeningDb, req.params.id);
    if (!proposal) return res.status(404).json({ success: false, message: 'Concept proposal not found.' });
    res.json({ success: true, data: await refreshDocumentUrls(req.screeningDb, proposal) });
  } catch (error) { next(error); }
});
router.put('/proposals/:id', async (req, res, next) => {
  try {
    const { decision, remarks } = req.body || {};
    if (!uuid.test(req.params.id) || !['PASS', 'FAIL'].includes(decision)) return res.status(400).json({ success: false, message: 'Choose a valid proposal and screening decision.' });
    if (decision === 'FAIL' && (typeof remarks !== 'string' || !remarks.trim())) {
      return res.status(400).json({ success: false, message: 'Provide the reason for failing this proposal.' });
    }
    if (typeof remarks === 'string' && remarks.trim().length > 5000) {
      return res.status(400).json({ success: false, message: 'Screening comments must be at most 5,000 characters.' });
    }
    const proposal = await fetchScreeningProposals(req.screeningDb, req.params.id);
    if (!proposal) return res.status(404).json({ success: false, message: 'Concept proposal not found.' });
    const review = validateScreeningReview(decision, req.body.reviewDetails);
    if (review.error) return res.status(400).json({ success: false, message: review.error });
    if (decision === 'PASS' && !proposal.attachments.some((file) => file.category === 'endorsement_pdf')) return res.status(400).json({ success: false, message: 'An endorsement document is required before passing screening.' });
    const payload = {
      proposal_id: req.params.id,
      decision,
      rejection_reason: typeof remarks === 'string' && remarks.trim() ? remarks.trim() : null,
      reviewed_by: req.user.id,
      review_details: review.value,
      reviewed_at: new Date().toISOString(),
    };
    await query(req.screeningDb.from('preliminary_screenings').upsert(payload, { onConflict: 'proposal_id' }).select('id'));
    res.json({ success: true, data: await refreshDocumentUrls(req.screeningDb, await fetchScreeningProposals(req.screeningDb, req.params.id)) });
  } catch (error) { next(error); }
});

router.delete('/proposals/:id', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid proposal ID.' });
    await query(req.screeningDb.from('preliminary_screenings').delete().eq('proposal_id', req.params.id));
    res.json({ success: true });
  } catch (error) { next(error); }
});

module.exports = router;
