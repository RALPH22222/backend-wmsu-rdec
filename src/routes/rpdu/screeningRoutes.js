const express = require('express');
const supabase = require('../../config/supabase');
const { requireAuth } = require('../../middlewares/auth/requireAuth');

const router = express.Router();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const query = async (builder) => {
  const { data, error } = await builder;
  if (error) throw error;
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
    const db = req.screeningDb;
    const proposals = await query(db.from('concept_proposals').select('*').order('submitted_at', { ascending: false }).limit(200));
    if (!proposals.length) return res.json({ success: true, data: [] });

    const ids = proposals.map(({ id }) => id);
    const [screenings, people, calls] = await Promise.all([
      query(db.from('preliminary_screenings').select('*').in('proposal_id', ids)),
      query(db.from('users').select('id,first_name,middle_name,last_name,email,department_id').in('id', [...new Set(proposals.map(({ proponent_id }) => proponent_id))])),
      query(db.from('call_for_proposals').select('id,title').in('id', [...new Set(proposals.map(({ call_id }) => call_id))])),
    ]);
    const reviewerIds = screenings.map(({ reviewed_by }) => reviewed_by);
    const departmentIds = [...new Set(people.map(({ department_id }) => department_id).filter(Boolean))];
    const [departments, reviewers] = await Promise.all([
      departmentIds.length ? query(db.from('departments').select('id,name').in('id', departmentIds)) : [],
      reviewerIds.length ? query(db.from('users').select('id,first_name,middle_name,last_name').in('id', reviewerIds)) : [],
    ]);
    const name = (person) => person ? [person.first_name, person.middle_name, person.last_name].filter(Boolean).join(' ') : '';

    const data = proposals.map((proposal) => {
      const person = people.find(({ id }) => id === proposal.proponent_id);
      const screening = screenings.find(({ proposal_id }) => proposal_id === proposal.id);
      const department = departments.find(({ id }) => id === person?.department_id)?.name || 'Unassigned';
      const submitted = proposal.submitted_at || '';
      return {
        id: proposal.id,
        code: `CP-${submitted.slice(0, 4) || 'WMSU'}-${proposal.id.slice(0, 8).toUpperCase()}`,
        title: proposal.title,
        callId: proposal.call_id,
        callTitle: calls.find(({ id }) => id === proposal.call_id)?.title || 'Call for Proposals',
        leadInvestigator: name(person) || 'Unknown proponent',
        leadInvestigatorEmail: person?.email || '',
        college: department,
        department,
        submittedAt: submitted.split('T')[0],
        submittedTime: submitted.includes('T') ? submitted.split('T')[1].slice(0, 5) : '',
        screeningStatus: screening?.decision === 'PASS' ? 'passed' : screening?.decision === 'FAIL' ? 'failed' : 'pending',
        budgetRequested: Number(proposal.proposed_budget || 0),
        thematicArea: proposal.custom_research_agenda || proposal.research_agenda || 'Unspecified',
        durationMonths: 0,
        executiveSummary: '',
        objectives: [],
        expectedOutputs: {},
        methodologySummary: '',
        criteriaChecklist: { eligibleProponent: false, withinBudgetCap: false, alignedPriority: false, requiredFormsAttached: false },
        attachments: [
          { name: 'Concept Proposal', size: '', type: 'PDF', dataUrl: proposal.concept_paper_file_url, category: 'concept_proposal' },
          { name: 'Endorsement Form', size: '', type: 'PDF', dataUrl: proposal.endorsement_file_url, category: 'endorsement_pdf' },
        ],
        screeningRemarks: screening?.rejection_reason || undefined,
        failureReasons: screening?.decision === 'FAIL' && screening.rejection_reason ? [screening.rejection_reason] : undefined,
        screenedBy: name(reviewers.find(({ id }) => id === screening?.reviewed_by)) || undefined,
        screenedAt: screening?.reviewed_at?.split('T')[0],
      };
    });
    res.json({ success: true, data });
  } catch (error) { next(error); }
});

router.put('/proposals/:id', async (req, res, next) => {
  try {
    const { decision, remarks } = req.body || {};
    if (!uuid.test(req.params.id) || !['PASS', 'FAIL'].includes(decision)) return res.status(400).json({ success: false, message: 'Choose a valid proposal and screening decision.' });
    const payload = {
      proposal_id: req.params.id,
      decision,
      rejection_reason: typeof remarks === 'string' && remarks.trim() ? remarks.trim().slice(0, 5000) : null,
      reviewed_by: req.user.id,
      reviewed_at: new Date().toISOString(),
    };
    await query(req.screeningDb.from('preliminary_screenings').upsert(payload, { onConflict: 'proposal_id' }).select('id'));
    res.json({ success: true });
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
