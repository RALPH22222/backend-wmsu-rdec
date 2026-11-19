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

const parseImplementationMeta = (implementation) => {
  if (!implementation?.special_order_file_url) return {};
  try {
    const parsed = JSON.parse(implementation.special_order_file_url);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
};

const buildProponent11StepTracker = (proposal) => {
  const screening = one(proposal.screening);
  const aihr = one(proposal.aihr);
  const enBanc = one(proposal.en_banc);
  const detail = one(proposal.detail);
  const reviews = many(detail?.reviews);
  const clearance = one(detail?.clearance);
  const budget = one(detail?.budget);
  const contract = one(detail?.contract);
  const implementation = one(detail?.implementation);
  const implMeta = parseImplementationMeta(implementation);

  const screeningDecision = screening?.decision || null;
  const aihrVerdict = aihr?.verdict || null;
  const enBancOutcome = enBanc?.outcome || null;
  const hasRealDetailed = Boolean(detail?.detailed_file_url) && !isPlaceholderUrl(detail.detailed_file_url, process.env.SUPABASE_URL);
  const isOutsourced = detail?.status === 'OUTSOURCED' || detail?.funding_classification === 'OUTSOURCE';
  const detailStatus = detail?.status || null;
  const currentRound = Number(detail?.current_round) || 1;
  const hasClearance = Boolean(clearance);
  const budgetApproved = budget?.is_approved === true;
  const contractNotarized = contract?.is_notarized === true;
  const inceptionCompleted = implementation?.status === 'completed';
  const specialOrderStatus = implMeta.specialOrderStatus || 'pending_request';
  const soIssued = specialOrderStatus === 'so_issued' || specialOrderStatus === 'approved';

  // Step 1 & 2 are always complete for an existing concept proposal.
  const step1 = {
    step: 1,
    key: 'call_for_proposals',
    shortLabel: 'Call Opened',
    label: 'Call for Proposals',
    state: 'complete',
    detail: one(proposal.call)?.title || 'Published call for proposals',
  };

  const step2 = {
    step: 2,
    key: 'concept_proposal',
    shortLabel: 'Concept Sent',
    label: 'Concept Proposal Submitted',
    state: 'complete',
    detail: proposal.submitted_at ? 'Endorsed concept logged with RPDU' : 'Concept submitted',
  };

  // Step 3: Preliminary Screening
  const step3 = {
    step: 3,
    key: 'preliminary_screening',
    shortLabel: 'Screening',
    label: 'Preliminary Screening',
    state: screeningDecision === 'PASS' ? 'complete' : screeningDecision === 'FAIL' ? 'failed' : 'active',
    detail: screeningDecision === 'PASS'
      ? 'Passed preliminary screening'
      : screeningDecision === 'FAIL'
        ? 'Did not pass preliminary screening'
        : 'Under preliminary screening by RPDU',
  };

  const haltedAtScreening = screeningDecision === 'FAIL';

  // Step 6 (Detailed Proposal) is collected after Step 3 PASS and before Step 4 AIHR in WMSU RDEC.
  const step6State = haltedAtScreening
    ? 'upcoming'
    : hasRealDetailed
      ? 'complete'
      : screeningDecision === 'PASS'
        ? 'active'
        : 'upcoming';
  const step6Detail = hasRealDetailed
    ? 'Detailed proposal manuscript received'
    : screeningDecision === 'PASS'
      ? 'Upload your detailed proposal before AIHR'
      : 'Unlocks after passing preliminary screening';

  // Step 4: Agency In-House Review (AIHR)
  let step4State = 'upcoming';
  let step4Detail = 'Awaiting preliminary screening and detailed manuscript';
  if (!haltedAtScreening && screeningDecision === 'PASS') {
    if (aihrVerdict === 'CONDITIONALLY_APPROVED' || aihrVerdict === 'PASS') {
      step4State = 'complete';
      step4Detail = aihrVerdict === 'PASS' ? 'Qualified at AIHR' : 'Conditionally approved at AIHR';
    } else if (aihrVerdict === 'FAIL') {
      step4State = 'failed';
      step4Detail = 'Did not qualify at AIHR';
    } else if (hasRealDetailed) {
      step4State = 'active';
      step4Detail = 'Awaiting AIHR presentation and verdict';
    } else {
      step4State = 'upcoming';
      step4Detail = 'Submit detailed proposal to proceed to AIHR';
    }
  }
  const haltedAtAihr = aihrVerdict === 'FAIL';
  const step4 = {
    step: 4,
    key: 'aihr_review',
    shortLabel: 'AIHR',
    label: 'Agency In-House Review (AIHR)',
    state: step4State,
    detail: step4Detail,
  };

  // Step 5: En Banc Deliberation
  let step5State = 'upcoming';
  let step5Detail = 'Deliberation for conditionally approved proposals';
  if (!haltedAtScreening && !haltedAtAihr && step4State === 'complete') {
    if (isOutsourced) {
      step5State = 'outsourced';
      step5Detail = 'Routed for external funding endorsement';
    } else if (enBancOutcome === 'APPROVED_FOR_IMPLEMENTATION' || aihrVerdict === 'PASS') {
      step5State = 'complete';
      step5Detail = 'Approved for implementation';
    } else if (enBancOutcome === 'NOT_APPROVED') {
      step5State = 'failed';
      step5Detail = 'Not approved during en banc deliberation';
    } else {
      step5State = 'active';
      step5Detail = 'Queued for en banc deliberation';
    }
  }
  const haltedAtEnBanc = enBancOutcome === 'NOT_APPROVED' || isOutsourced;
  const step5 = {
    step: 5,
    key: 'en_banc',
    shortLabel: 'En Banc',
    label: 'En Banc Deliberation',
    state: step5State,
    detail: step5Detail,
  };

  const step6 = {
    step: 6,
    key: 'detailed_proposal',
    shortLabel: 'Detailed',
    label: 'Full-Blown Proposal',
    state: step6State,
    detail: step6Detail,
  };

  // Step 7: Technical Review Assessment
  const clearedForTechReview = !haltedAtScreening && !haltedAtAihr && !haltedAtEnBanc && step5State === 'complete' && hasRealDetailed;
  let step7State = 'upcoming';
  let step7Detail = 'Double-blind technical review by 3 evaluators';
  if (clearedForTechReview) {
    if (detailStatus === 'REJECTED') {
      step7State = 'failed';
      step7Detail = 'Not endorsed by the technical review panel';
    } else if (detailStatus === 'FORWARDED_TO_REO' || (detailStatus === 'APPROVED' && hasClearance)) {
      step7State = 'complete';
      step7Detail = detailStatus === 'FORWARDED_TO_REO'
        ? 'Technical review cleared and forwarded to REO'
        : 'Approved and Certificate of Technical Review verified';
    } else {
      step7State = 'active';
      if (detailStatus === 'APPROVED') {
        step7Detail = 'Approved — upload Certificate of Technical Review';
      } else if (detailStatus === 'REVISION_REQUESTED') {
        step7Detail = `Revision requested (Round ${currentRound})`;
      } else if (detailStatus === 'AWAITING_SUMMARY') {
        step7Detail = 'All evaluations in — RPDU Head compiling summary';
      } else if (detailStatus === 'UNDER_REVIEW') {
        step7Detail = `Round ${currentRound} double-blind evaluation in progress`;
      } else {
        step7Detail = reviews.length > 0
          ? `${reviews.length} of 3 evaluators assigned`
          : 'Awaiting 3-member evaluator panel assignment';
      }
    }
  }
  const haltedAtTechReview = detailStatus === 'REJECTED';

  const step7 = {
    step: 7,
    key: 'technical_review',
    shortLabel: 'Tech Review',
    label: 'Technical Review Assessment',
    state: step7State,
    detail: step7Detail,
  };

  // Step 8: Funding Budget Allocation (LIB)
  let step8State = 'upcoming';
  let step8Detail = 'Prepare and approve the Line-Item Budget';
  if (!haltedAtTechReview && step7State === 'complete') {
    if (budgetApproved) {
      step8State = 'complete';
      step8Detail = 'Line-Item Budget approved';
    } else {
      step8State = 'active';
      step8Detail = budget ? 'Line-Item Budget submitted — awaiting RPDU review' : 'Submit your Line-Item Budget (LIB)';
    }
  }
  const step8 = {
    step: 8,
    key: 'budget_allocation',
    shortLabel: 'Budget (LIB)',
    label: 'Funding Budget Allocation',
    state: step8State,
    detail: step8Detail,
  };

  // Step 9: Professional Service Contract (PSC)
  let step9State = 'upcoming';
  let step9Detail = 'Contract preparation, signing, and notarization';
  if (step8State === 'complete') {
    if (contractNotarized) {
      step9State = 'complete';
      step9Detail = 'Professional Service Contract signed and notarized';
    } else {
      step9State = 'active';
      step9Detail = contract ? 'Contract prepared — awaiting signing & notarization' : 'RPDU preparing Professional Service Contract';
    }
  }
  const step9 = {
    step: 9,
    key: 'service_contract',
    shortLabel: 'Contract (PSC)',
    label: 'Professional Service Contract',
    state: step9State,
    detail: step9Detail,
  };

  // Step 10: Inception Meeting
  let step10State = 'upcoming';
  let step10Detail = 'Project kickoff and inception orientation';
  if (step9State === 'complete') {
    if (inceptionCompleted) {
      step10State = 'complete';
      step10Detail = 'Inception meeting completed';
    } else {
      step10State = 'active';
      step10Detail = implementation?.inception_meeting_date
        ? 'Inception meeting scheduled'
        : 'RPDU scheduling your inception meeting';
    }
  }
  const step10 = {
    step: 10,
    key: 'inception_meeting',
    shortLabel: 'Inception',
    label: 'Inception Meeting',
    state: step10State,
    detail: step10Detail,
  };

  // Step 11: Request Designations & Special Order
  let step11State = 'upcoming';
  let step11Detail = 'Memorandum for designation and Special Order issuance';
  if (step10State === 'complete') {
    if (soIssued) {
      step11State = 'complete';
      step11Detail = implMeta.specialOrderNumber
        ? `Special Order ${implMeta.specialOrderNumber} issued`
        : 'Special Order and designations issued';
    } else {
      step11State = 'active';
      step11Detail = specialOrderStatus === 'forwarded_to_op'
        ? 'Special Order request forwarded to Office of the President'
        : 'RPDU preparing designation request and Special Order';
    }
  }
  const step11 = {
    step: 11,
    key: 'designations',
    shortLabel: 'Designations',
    label: 'Request Designations',
    state: step11State,
    detail: step11Detail,
  };

  const steps = [step1, step2, step3, step4, step5, step6, step7, step8, step9, step10, step11];
  const activeStep = steps.find((item) => item.state === 'active')
    || steps.find((item) => item.state === 'failed' || item.state === 'outsourced')
    || steps[steps.length - 1];

  const completedCount = steps.filter((item) => item.state === 'complete').length;
  const outcome = isOutsourced
    ? 'outsourced'
    : steps.some((item) => item.state === 'failed')
      ? 'halted'
      : completedCount === steps.length
        ? 'completed'
        : 'in_progress';

  let nextActionHref = `/proponent/proposals/${encodeURIComponent(proposal.id)}`;
  let nextActionLabel = 'View proposal';
  if (step6.state === 'active') {
    nextActionHref = '/proponent/detailed-proposals';
    nextActionLabel = 'Submit detailed proposal';
  } else if (step4.state === 'active') {
    nextActionHref = '/proponent/aihr-invitations';
    nextActionLabel = 'View AIHR invitations';
  } else if (step7.state === 'active') {
    nextActionHref = '/proponent/revisions';
    nextActionLabel = detailStatus === 'REVISION_REQUESTED'
      ? 'Submit revision'
      : detailStatus === 'APPROVED'
        ? 'Upload post-approval docs'
        : 'View evaluation status';
  } else if (step8.state === 'active') {
    nextActionHref = '/proponent/budget';
    nextActionLabel = budget ? 'View budget allocation' : 'Prepare Line-Item Budget';
  } else if (step9.state === 'active') {
    nextActionHref = '/proponent/documents';
    nextActionLabel = 'View contract & documents';
  } else if (step10.state === 'active' || step11.state === 'active' || outcome === 'completed') {
    nextActionHref = '/proponent/memos';
    nextActionLabel = 'View official memos';
  }

  return {
    id: proposal.id,
    detailedProposalId: detail?.id || null,
    title: proposal.title,
    callTitle: one(proposal.call)?.title || 'Call for Proposals',
    submittedAt: proposal.submitted_at || null,
    currentStep: activeStep.step,
    currentStepLabel: activeStep.label,
    statusSummary: activeStep.detail,
    completedSteps: completedCount,
    totalSteps: steps.length,
    outcome,
    nextActionLabel,
    nextActionHref,
    steps,
  };
};

const fetchProponentProposalTracking = async (db, proponentId) => {
  const { data, error } = await db.from('concept_proposals').select(`
    id,title,call_id,proposed_budget,submitted_at,updated_at,
    call:call_for_proposals(title),
    screening:preliminary_screenings(decision,reviewed_at),
    aihr:aihr_results(verdict,presented_on,updated_at),
    en_banc:en_banc_decisions(outcome,deliberated_on,decided_at),
    detail:detailed_proposals(
      id,status,current_round,detailed_file_url,funding_classification,submitted_at,updated_at,
      reviews:technical_reviews(id,status,assessment_file_url,action_sheet_url),
      clearance:technical_clearances(issued_at),
      budget:budget_allocations(id,is_approved,created_at),
      contract:professional_service_contracts(id,is_notarized,created_at),
      implementation:project_implementations(id,status,inception_meeting_date,special_order_file_url,created_at)
    )
  `).eq('proponent_id', proponentId).order('submitted_at', { ascending: false }).order('id');
  if (error) throw error;
  return (data || []).map(buildProponent11StepTracker);
};

module.exports = { formatTrackingProposal, fetchProposalTracking, buildProponent11StepTracker, fetchProponentProposalTracking };
