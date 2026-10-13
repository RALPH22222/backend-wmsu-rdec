// Pure pipeline rules: no I/O, no Supabase. Mirrors wmsu-rdec/src/lib/proposalPipeline.ts vocabulary.
const MAX_EVALUATORS_PER_PROPOSAL = 3;
const INVITATION_TEMPLATE_CODE = 'WMSU-RPDU-LET-003.00';

const STATUS = Object.freeze({
  PENDING_ASSIGNMENT: 'PENDING_ASSIGNMENT',
  UNDER_REVIEW: 'UNDER_REVIEW',
  REVISION_REQUESTED: 'REVISION_REQUESTED',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  FORWARDED_TO_REO: 'FORWARDED_TO_REO',
});

const ALLOWED_TRANSITIONS = Object.freeze({
  PENDING_ASSIGNMENT: ['UNDER_REVIEW'],
  UNDER_REVIEW: ['REVISION_REQUESTED', 'APPROVED', 'REJECTED', 'PENDING_ASSIGNMENT'],
  REVISION_REQUESTED: ['UNDER_REVIEW'],
  APPROVED: ['FORWARDED_TO_REO'],
  REJECTED: [],
  FORWARDED_TO_REO: [],
});

// "Closed" = the review is over: no assignment changes, rounds closed, revision checks locked (once REJECTED or forwarded).
const CLOSED_STATUSES = new Set([STATUS.APPROVED, STATUS.REJECTED, STATUS.FORWARDED_TO_REO]);
const isClosed = (status) => CLOSED_STATUSES.has(status);

const RECOMMENDATIONS = Object.freeze(['APPROVAL', 'MINOR_MODIFICATIONS', 'MAJOR_MODIFICATIONS', 'DISAPPROVAL']);
const REVIEW_STATUS_FOR_RECOMMENDATION = Object.freeze({
  APPROVAL: 'APPROVED', MINOR_MODIFICATIONS: 'REVISION_REQUESTED', MAJOR_MODIFICATIONS: 'REVISION_REQUESTED', DISAPPROVAL: 'REJECTED',
});
const BLIND_LABELS = Object.freeze(['Evaluator A', 'Evaluator B', 'Evaluator C']);

// Proposal Assessment Form (WMSU-RPDU-FR-005.00 / FR-006.00): four groups, nineteen assessment points, in form order.
const ASSESSMENT_GROUPS = Object.freeze([
  { id: 'SCIENTIFIC_DESIGN', label: 'Scientific Design' },
  { id: 'SIGNIFICANCE_AND_CONDUCT', label: 'Significance and Conduct of Study' },
  { id: 'FINANCIAL_ASPECT', label: 'Financial Aspect' },
  { id: 'ETHICAL_CONSIDERATIONS', label: 'Ethical Considerations' },
]);

const ASSESSMENT_POINTS = Object.freeze([
  { id: 'objectives', group: 'SCIENTIFIC_DESIGN', label: 'Objectives', description: 'Review of viability of expected output' },
  { id: 'literature_review', group: 'SCIENTIFIC_DESIGN', label: 'Literature review', description: 'Review of results of previous studies showing considerable impact of proposed research and availability of literature resources' },
  { id: 'research_design', group: 'SCIENTIFIC_DESIGN', label: 'Research design', description: 'Review of appropriateness of design in view of objectives' },
  { id: 'sampling_design', group: 'SCIENTIFIC_DESIGN', label: 'Sampling design', description: 'Review of appropriateness of sampling methods and techniques' },
  { id: 'sample_size', group: 'SCIENTIFIC_DESIGN', label: 'Sample size', description: 'Review of computation of sample size' },
  { id: 'statistical_analysis_plan', group: 'SCIENTIFIC_DESIGN', label: 'Statistical analysis plan', description: 'Review of appropriateness of statistical methods to be used and how participant data will be summarized' },
  { id: 'data_analysis_plan', group: 'SCIENTIFIC_DESIGN', label: 'Data analysis plan', description: 'Review of appropriateness of statistical and non-statistical methods of data analysis' },
  { id: 'inclusion_criteria', group: 'SCIENTIFIC_DESIGN', label: 'Inclusion criteria', description: 'Review of precision of criteria both for scientific merit and safety concerns; and of equitable selection' },
  { id: 'exclusion_criteria', group: 'SCIENTIFIC_DESIGN', label: 'Exclusion criteria', description: 'Review of criteria precision both for scientific merit and safety concerns; and of justified exclusion' },
  { id: 'withdrawal_criteria', group: 'SCIENTIFIC_DESIGN', label: 'Withdrawal criteria', description: 'Review of criteria precision both for scientific merit and safety concerns' },
  { id: 'significance', group: 'SIGNIFICANCE_AND_CONDUCT', label: 'Significance of proposal', description: 'Review of rationale of research (what is the study for?)' },
  { id: 'end_users', group: 'SIGNIFICANCE_AND_CONDUCT', label: 'End-users / target beneficiaries', description: 'Review of probable end-users or beneficiaries of research output' },
  { id: 'expected_output', group: 'SIGNIFICANCE_AND_CONDUCT', label: 'Expected output', description: 'Review of the end-results expected upon completion of study (technology or knowledge) and R&D utilization' },
  { id: 'duration', group: 'SIGNIFICANCE_AND_CONDUCT', label: 'Duration', description: 'Review of length/extent of activities proposed' },
  { id: 'study_plan', group: 'SIGNIFICANCE_AND_CONDUCT', label: 'Study plan', description: 'Review of consistency of planned activities with research outputs, expected outputs, available manpower and financial resources' },
  { id: 'budget_reasonableness', group: 'FINANCIAL_ASPECT', label: 'Budget reasonableness', description: 'Review of proposed total budget and necessity of requested items for purchase or procurement' },
  { id: 'availability', group: 'FINANCIAL_ASPECT', label: 'Availability', description: 'Review of available financial resources within WMSU-GAA funds or counterpart funds from other sources' },
  { id: 'ethical_acceptability', group: 'ETHICAL_CONSIDERATIONS', label: 'Ethical acceptability', description: 'Review of merit and ethical acceptability involving human/animal participants' },
  { id: 'reoc_clearance', group: 'ETHICAL_CONSIDERATIONS', label: 'REOC clearance', description: 'Review of the need to secure REOC clearance prior to implementation' },
]);

const PRESENCE_VALUES = Object.freeze(['YES', 'NA']);
const MAX_PAGE_REF = 100;
const MAX_COMMENT = 2000;
const MIN_JUSTIFICATION = 20;
const MAX_JUSTIFICATION = 5000;

const isTerminal = (status) => (ALLOWED_TRANSITIONS[status] || []).length === 0;
const canTransition = (from, to) => (ALLOWED_TRANSITIONS[from] || []).includes(to);

const canAssignEvaluator = ({ proposal, reviews, candidate }) => {
  if (proposal.manuscriptSubmitted === false) return { ok: false, reason: 'The detailed proposal has not been submitted yet' };
  if (isClosed(proposal.status)) return { ok: false, reason: 'Assignment is closed' };
  if (reviews.length >= MAX_EVALUATORS_PER_PROPOSAL) return { ok: false, reason: 'Maximum of 3 evaluators already assigned' };
  if (candidate.role !== 'EVALUATOR') return { ok: false, reason: 'User is not an evaluator' };
  if (reviews.some((review) => review.evaluatorId === candidate.id)) return { ok: false, reason: 'Already assigned to this proposal' };
  if (candidate.id === proposal.proponentId) return { ok: false, reason: 'Conflict of interest: evaluator is the proponent' };
  const sameDepartment = candidate.departmentId != null && candidate.departmentId === proposal.proponentDepartmentId;
  return sameDepartment ? { ok: true, warning: 'Same department as the proponent — consider an external reviewer' } : { ok: true };
};

const canUnassign = ({ proposalStatus, submissionCount, invitationIssued }) => {
  if (isClosed(proposalStatus)) return { ok: false, reason: 'Assignment is closed' };
  if (submissionCount > 0) return { ok: false, reason: 'This evaluator has already submitted an evaluation' };
  if (invitationIssued) return { ok: false, reason: 'An invitation letter has already been issued to this evaluator' };
  return { ok: true };
};

const statusAfterAssignment = (status, reviewCount) =>
  status === STATUS.PENDING_ASSIGNMENT && reviewCount >= MAX_EVALUATORS_PER_PROPOSAL ? STATUS.UNDER_REVIEW : status;

const statusAfterUnassignment = (status, reviewCount) =>
  status === STATUS.UNDER_REVIEW && reviewCount < MAX_EVALUATORS_PER_PROPOSAL ? STATUS.PENDING_ASSIGNMENT : status;

const resolveRoundOutcome = (recommendations, panelSize = MAX_EVALUATORS_PER_PROPOSAL) => {
  if (recommendations.length < panelSize) return null;
  if (recommendations.every((item) => item === 'APPROVAL')) return STATUS.APPROVED;
  if (recommendations.filter((item) => item === 'DISAPPROVAL').length >= 2) return STATUS.REJECTED;
  return STATUS.REVISION_REQUESTED;
};

const trimmed = (value) => (typeof value === 'string' ? value.trim() : '');

/** Keeps only known assessment points, trims strings. Returns null when the input is not a JSON object. */
const normaliseChecklist = (raw) => {
  let value = raw;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return null; }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  for (const point of ASSESSMENT_POINTS) {
    const entry = value[point.id];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    out[point.id] = { present: entry.present, pageRef: entry.present === 'NA' ? '' : trimmed(entry.pageRef), comment: trimmed(entry.comment) };
  }
  return out;
};

const validateSubmission = ({ recommendation, checklist, remarks, hasAssessmentFile, hasActionSheetFile }) => {
  const errors = [];
  if (!RECOMMENDATIONS.includes(recommendation)) errors.push('Choose a recommended action');
  const entries = checklist && typeof checklist === 'object' && !Array.isArray(checklist) ? checklist : {};
  const entryOf = (point) => entries[point.id] || {};
  if (ASSESSMENT_POINTS.some((point) => !PRESENCE_VALUES.includes(entryOf(point).present))) errors.push('Answer every assessment point (YES or N/A)');
  if (ASSESSMENT_POINTS.some((point) => entryOf(point).present === 'YES' && trimmed(entryOf(point).pageRef).length === 0)) errors.push('Give the page and paragraph for every point marked YES');
  if (ASSESSMENT_POINTS.some((point) => trimmed(entryOf(point).pageRef).length > MAX_PAGE_REF)) errors.push('Page references must be at most 100 characters');
  if (ASSESSMENT_POINTS.some((point) => trimmed(entryOf(point).comment).length > MAX_COMMENT)) errors.push('Comments must be at most 2000 characters');
  const text = trimmed(remarks);
  if (text.length < MIN_JUSTIFICATION || text.length > MAX_JUSTIFICATION) errors.push('Justification must be between 20 and 5000 characters');
  if (!hasAssessmentFile) errors.push('Attach the assessment form');
  if (!hasActionSheetFile) errors.push('Attach the action sheet');
  return { ok: errors.length === 0, errors };
};

const canSubmitReview = ({ proposalStatus, hasSubmissionThisRound }) => {
  if (proposalStatus !== STATUS.UNDER_REVIEW) return { ok: false, reason: 'Evaluation is closed for this round' };
  if (hasSubmissionThisRound) return { ok: false, reason: 'You have already submitted an evaluation for this round' };
  return { ok: true };
};

const canUploadRevision = (status) =>
  status === STATUS.REVISION_REQUESTED ? { ok: true } : { ok: false, reason: 'A revision can only be uploaded while one is requested' };

const blindLabelFor = (index) => BLIND_LABELS[index] || `Evaluator ${index + 1}`;

const blindCodeFor = ({ id, submitted_at }) => {
  const year = submitted_at && Number.isFinite(Date.parse(submitted_at)) ? new Date(submitted_at).getUTCFullYear() : new Date().getUTCFullYear();
  return `TR-${year}-${String(id).replace(/-/g, '').slice(0, 6).toUpperCase()}`;
};

const CLOSED_ROUND_STATUSES = new Set([STATUS.REVISION_REQUESTED, STATUS.APPROVED, STATUS.REJECTED, STATUS.FORWARDED_TO_REO]);
const isRoundClosed = (status, round, currentRound) => round < currentRound || CLOSED_ROUND_STATUSES.has(status);

const canCheckRevision = (status) =>
  status === STATUS.REJECTED || status === STATUS.FORWARDED_TO_REO
    ? { ok: false, reason: 'Revision checks are locked once the proposal is closed' } : { ok: true };

const GATEWAY_LABELS = Object.freeze({
  status: 'Proposal approved by the technical review',
  panel: 'Three evaluators recommended Approval in the final round',
  files: 'Every evaluator attached the assessment form and action sheet',
  revisions: 'Every revision cross-checked against its action sheet',
  certificate: 'Certificate of Technical Review issued',
});

/** Flow 7.8 gate. `reviews` are formatted seats ({ assessmentFileUrl, actionSheetUrl, submissions[{ round, recommendation }] }); `revisions` carry `checkedAt`. */
const canForwardToReo = ({ status, currentRound, reviews, revisions, hasClearance }) => {
  const panel = MAX_EVALUATORS_PER_PROPOSAL;
  const approvals = reviews.filter((review) => (review.submissions || []).some((s) => s.round === currentRound && s.recommendation === 'APPROVAL')).length;
  const filed = reviews.filter((review) => trimmed(review.assessmentFileUrl).length > 0 && trimmed(review.actionSheetUrl).length > 0).length;
  const unchecked = revisions.filter((revision) => !revision.checkedAt).length;
  const items = [
    { key: 'status', label: GATEWAY_LABELS.status, ok: status === STATUS.APPROVED || status === STATUS.FORWARDED_TO_REO,
      detail: status === STATUS.FORWARDED_TO_REO ? 'Already forwarded' : status === STATUS.APPROVED ? 'Approved by the panel' : `Current status: ${status}` },
    { key: 'panel', label: GATEWAY_LABELS.panel, ok: reviews.length === panel && approvals === panel, detail: `${approvals} of ${panel} approvals in round ${currentRound}` },
    { key: 'files', label: GATEWAY_LABELS.files, ok: reviews.length === panel && filed === panel, detail: `${filed} of ${panel} evaluators with both files` },
    { key: 'revisions', label: GATEWAY_LABELS.revisions, ok: unchecked === 0,
      detail: revisions.length === 0 ? 'No revisions were requested' : unchecked === 0 ? `${revisions.length} of ${revisions.length} cross-checked` : `${unchecked} of ${revisions.length} revisions not yet cross-checked` },
    { key: 'certificate', label: GATEWAY_LABELS.certificate, ok: Boolean(hasClearance), detail: hasClearance ? 'Issued from the Letter Desk' : 'Issue it from the Letter Desk' },
  ];
  return { ok: status === STATUS.APPROVED && items.every((item) => item.ok), items };
};

// Steps 7.1 (assign/remove evaluators) and 7.6 (revision cross-check) belong to the RPDU Head; ADMIN keeps full access.
const actsAsRpduHead = ({ role, isRpduHead } = {}) => role === 'ADMIN' || (role === 'RPDU' && isRpduHead === true);

const isPlaceholderUrl = (url, supabaseUrl) => {
  if (!url || typeof url !== 'string') return true;
  return !url.startsWith(`${String(supabaseUrl || '').replace(/\/$/, '')}/storage/`);
};

module.exports = {
  MAX_EVALUATORS_PER_PROPOSAL, INVITATION_TEMPLATE_CODE, STATUS, ALLOWED_TRANSITIONS, RECOMMENDATIONS,
  REVIEW_STATUS_FOR_RECOMMENDATION, BLIND_LABELS, ASSESSMENT_GROUPS, ASSESSMENT_POINTS, PRESENCE_VALUES,
  MAX_PAGE_REF, MAX_COMMENT, MIN_JUSTIFICATION, MAX_JUSTIFICATION,
  isTerminal, canTransition, canAssignEvaluator, canUnassign, statusAfterAssignment, statusAfterUnassignment,
  resolveRoundOutcome, normaliseChecklist, validateSubmission, canSubmitReview, canUploadRevision,
  blindLabelFor, blindCodeFor, isRoundClosed, isPlaceholderUrl,
  isClosed, canCheckRevision, canForwardToReo, GATEWAY_LABELS, actsAsRpduHead,
};
