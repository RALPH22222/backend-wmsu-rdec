const { clearanceProblem } = require('./technicalClearance');
const { stageFor } = require('./aihrRules');
const { isPlaceholderUrl } = require('./pipelineRules');

const one = (value) => Array.isArray(value) ? value[0] : value;
const many = (value) => Array.isArray(value) ? value : value ? [value] : [];

const formatTrackingProposal = (proposal) => {
  const screening = one(proposal.screening);
  const detail = one(proposal.detail);
  const reviews = many(detail?.reviews);
  const evaluations = many(detail?.evaluations);
  const revisions = many(detail?.revisions).sort((a, b) => b.revision_number - a.revision_number
    || Date.parse(b.submitted_at) - Date.parse(a.submitted_at));
  const clearance = one(detail?.clearance);
  const budget = one(detail?.budget);
  const contract = one(detail?.contract);
  const implementation = one(detail?.implementation);
  let stage = 'Awaiting Detailed Proposal';
  let pendingAction = 'Submit the detailed proposal';
  let responsible = 'Proponent';
  let destination = 'letters';

  if (detail?.detailed_file_url) {
    stage = 'Evaluation';
    pendingAction = reviews.length < 3 ? 'Complete evaluator assignments and assessments' : 'Complete evaluator assessments';
    responsible = reviews.length < 3 ? 'RPDU / Evaluators' : 'Evaluators';
    const reviewsComplete = reviews.length === 3
      && new Set(reviews.map((review) => review.evaluator_id)).size === 3
      && reviews.every((review) => ['APPROVED', 'REVISION_REQUESTED'].includes(review.status)
        && review.assessment_file_url?.trim() && review.action_sheet_url?.trim());
    const evaluationPending = evaluations.some((evaluation) => evaluation.status !== 'COMPLETED' && !evaluation.completed_at);
    if (detail.status === 'AWAITING_SUMMARY') {
      stage = 'Evaluation';
      pendingAction = 'Publish the evaluation summary';
      responsible = 'RPDU Head';
      destination = 'letters';
    }
    if (reviewsComplete && !evaluationPending) {
      stage = clearanceProblem(detail, reviews, revisions[0]) ? 'Revision' : 'Technical Clearance';
      pendingAction = stage === 'Revision' ? 'Submit the revised proposal and revision history' : 'Issue the technical clearance';
      responsible = stage === 'Revision' ? 'Proponent' : 'RPDU';
      destination = 'letters';
    }
    if (clearance) {
      stage = 'Budget Approval';
      pendingAction = budget ? 'Approve the budget allocation' : 'Submit the budget allocation';
      responsible = budget ? 'RPDU' : 'Proponent';
      if (!budget && !(Number(proposal.proposed_budget) > 0)) {
        pendingAction = 'Set the approved budget amount';
        responsible = 'RPDU';
      }
      destination = null;
      if (budget?.is_approved === true) {
        stage = 'Contract';
        pendingAction = contract ? 'Complete contract notarization' : 'Prepare the service contract';
        responsible = contract ? 'Proponent / RPDU' : 'RPDU';
        destination = 'contracts';
      }
    }
    if (contract) {
      stage = contract.is_notarized ? 'Implementation' : 'Contract';
      pendingAction = contract.is_notarized ? 'Schedule the inception meeting and issue the special order' : 'Complete contract notarization';
      responsible = contract.is_notarized ? 'RPDU' : 'Proponent / RPDU';
      destination = contract.is_notarized ? 'scheduling' : 'contracts';
    }
    if (implementation) {
      stage = 'Implementation';
      pendingAction = !implementation.inception_meeting_date ? 'Schedule the inception meeting'
        : !implementation.special_order_file_url ? 'Issue the special order' : 'Monitor project implementation';
      responsible = 'RPDU / Project team';
      destination = 'scheduling';
    }
  }

  if (!reviews.length && (!detail || detail.status === 'PENDING_ASSIGNMENT')) {
    const aihrStage = stageFor({ screeningDecision: screening?.decision, verdict: one(proposal.aihr)?.verdict, outcome: one(proposal.en_banc)?.outcome, detailedSubmitted: Boolean(detail) && !isPlaceholderUrl(detail.detailed_file_url, process.env.SUPABASE_URL) });
    const stages = {
      AWAITING_DETAILED: ['Awaiting Detailed Proposal', 'Submit the detailed proposal before AIHR', 'Proponent'],
      AWAITING_AIHR: ['Awaiting AIHR', 'Conduct AIHR and record its result', 'RPDU'],
      QUEUED_FOR_EN_BANC: ['En Banc Deliberation', 'Record the en banc decision', 'RPDU'],
      AIHR_FAILED: ['Not Qualified', 'Review the AIHR result', 'Proponent'],
      NOT_APPROVED: ['Not Approved', 'Review the en banc result', 'Proponent'],
    };
    if (stages[aihrStage]) {
      [stage, pendingAction, responsible] = stages[aihrStage];
      destination = null;
    }
  }
  const records = [proposal, screening, detail, one(proposal.aihr), one(proposal.en_banc), ...reviews, ...evaluations, ...revisions, clearance, budget, contract, implementation].filter(Boolean);
  const timestamps = records.flatMap((record) => [record.updated_at, record.created_at, record.submitted_at, record.reviewed_at, record.issued_at, record.completed_at, record.assigned_at])
    .filter((value) => value && Number.isFinite(Date.parse(value)));
  const lastUpdated = timestamps.sort((a, b) => Date.parse(b) - Date.parse(a))[0] || null;
  const person = one(proposal.proponent);
  return {
    id: proposal.id,
    title: proposal.title,
    proponent: person ? [person.first_name, person.middle_name, person.last_name, person.suffix].filter(Boolean).join(' ') : 'Unknown proponent',
    callId: proposal.call_id,
    callTitle: one(proposal.call)?.title || 'Call for Proposals',
    stage,
    pendingAction,
    responsible,
    destination,
    lastUpdated,
    timeline: {
      screenedAt: screening?.reviewed_at || null,
      detailedSubmittedAt: detail?.submitted_at || null,
      assignedEvaluators: reviews.length,
      completedAssessments: reviews.filter((review) => ['APPROVED', 'REVISION_REQUESTED'].includes(review.status) && review.assessment_file_url && review.action_sheet_url).length,
      revisionNumber: revisions[0]?.revision_number || null,
      clearedAt: clearance?.issued_at || null,
      budgetApproved: budget?.is_approved === true,
      contractPrepared: Boolean(contract),
      contractNotarized: contract?.is_notarized === true,
      implementationStatus: implementation?.status || null,
    },
  };
};

const fetchProposalTracking = async (db) => {
  const proposals = [];
  // Page through passed concepts so the dashboard does not silently stop at a row limit.
  for (let offset = 0; ; offset += 200) {
    const { data, error } = await db.from('concept_proposals').select(`
      id,title,call_id,proposed_budget,submitted_at,updated_at,
      call:call_for_proposals(title),
      proponent:users!concept_proposals_proponent_id_fkey(first_name,middle_name,last_name,suffix),
      screening:preliminary_screenings!inner(decision,reviewed_at),
      aihr:aihr_results(verdict,updated_at), en_banc:en_banc_decisions(outcome,decided_at),
      detail:detailed_proposals(*,
        reviews:technical_reviews(*), evaluations:aihr_evaluations(*),
        revisions:proposal_revisions(*), clearance:technical_clearances(*),
        budget:budget_allocations(*), contract:professional_service_contracts(*),
        implementation:project_implementations(*)
      )
    `).eq('screening.decision', 'PASS').order('submitted_at', { ascending: false }).order('id').range(offset, offset + 199);
    if (error) throw error;
    proposals.push(...(data || []));
    if (!data || data.length < 200) break;
  }
  return proposals.map(formatTrackingProposal).sort((a, b) => Date.parse(b.lastUpdated || '') - Date.parse(a.lastUpdated || ''));
};

module.exports = { formatTrackingProposal, fetchProposalTracking };
