// Pure pipeline rules: no I/O, no Supabase. Mirrors wmsu-rdec/src/lib/proposalPipeline.ts vocabulary.
const MAX_EVALUATORS_PER_PROPOSAL = 3;
const INVITATION_TEMPLATE_CODE = 'WMSU-RPDU-LET-003.00';

const STATUS = Object.freeze({
  PENDING_ASSIGNMENT: 'PENDING_ASSIGNMENT',
  UNDER_REVIEW: 'UNDER_REVIEW',
  REVISION_REQUESTED: 'REVISION_REQUESTED',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
});

const ALLOWED_TRANSITIONS = Object.freeze({
  PENDING_ASSIGNMENT: ['UNDER_REVIEW'],
  UNDER_REVIEW: ['REVISION_REQUESTED', 'APPROVED', 'REJECTED', 'PENDING_ASSIGNMENT'],
  REVISION_REQUESTED: ['UNDER_REVIEW'],
  APPROVED: [],
  REJECTED: [],
});

const RECOMMENDATIONS = Object.freeze(['APPROVE', 'REVISE', 'REJECT']);
const REVIEW_STATUS_FOR_RECOMMENDATION = Object.freeze({ APPROVE: 'APPROVED', REVISE: 'REVISION_REQUESTED', REJECT: 'REJECTED' });
const BLIND_LABELS = Object.freeze(['Evaluator A', 'Evaluator B', 'Evaluator C']);

const EVALUATION_CRITERIA = Object.freeze([
  { id: 'relevance', label: 'Relevance & Significance', weight: 20 },
  { id: 'objectives', label: 'Clarity of Objectives', weight: 15 },
  { id: 'methodology', label: 'Scientific Soundness of Methodology', weight: 25 },
  { id: 'feasibility', label: 'Feasibility & Timeline', weight: 15 },
  { id: 'budget', label: 'Budget Appropriateness', weight: 10 },
  { id: 'outputs', label: 'Expected Outputs & Impact', weight: 15 },
]);

const MIN_REMARKS = 20;
const MAX_REMARKS = 5000;

const isTerminal = (status) => (ALLOWED_TRANSITIONS[status] || []).length === 0;
const canTransition = (from, to) => (ALLOWED_TRANSITIONS[from] || []).includes(to);

const canAssignEvaluator = ({ proposal, reviews, candidate }) => {
  if (proposal.manuscriptSubmitted === false) return { ok: false, reason: 'The detailed proposal has not been submitted yet' };
  if (isTerminal(proposal.status)) return { ok: false, reason: 'Assignment is closed' };
  if (reviews.length >= MAX_EVALUATORS_PER_PROPOSAL) return { ok: false, reason: 'Maximum of 3 evaluators already assigned' };
  if (candidate.role !== 'EVALUATOR') return { ok: false, reason: 'User is not an evaluator' };
  if (reviews.some((review) => review.evaluatorId === candidate.id)) return { ok: false, reason: 'Already assigned to this proposal' };
  if (candidate.id === proposal.proponentId) return { ok: false, reason: 'Conflict of interest: evaluator is the proponent' };
  const sameDepartment = candidate.departmentId != null && candidate.departmentId === proposal.proponentDepartmentId;
  return sameDepartment ? { ok: true, warning: 'Same department as the proponent — consider an external reviewer' } : { ok: true };
};

const canUnassign = ({ proposalStatus, submissionCount, invitationIssued }) => {
  if (isTerminal(proposalStatus)) return { ok: false, reason: 'Assignment is closed' };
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
  if (recommendations.every((item) => item === 'APPROVE')) return STATUS.APPROVED;
  if (recommendations.filter((item) => item === 'REJECT').length >= 2) return STATUS.REJECTED;
  return STATUS.REVISION_REQUESTED;
};

const isValidScore = (value) => Number.isInteger(value) && value >= 1 && value <= 10;

const computeTotalScore = (scores) => {
  const total = EVALUATION_CRITERIA.reduce((sum, criterion) => sum + ((Number(scores?.[criterion.id]) || 0) / 10) * criterion.weight, 0);
  return Math.round(total * 10) / 10;
};

const validateSubmission = ({ recommendation, scores, remarks, hasAssessmentFile, hasActionSheetFile }) => {
  const errors = [];
  if (!RECOMMENDATIONS.includes(recommendation)) errors.push('Choose a recommendation');
  if (!scores || EVALUATION_CRITERIA.some((criterion) => !isValidScore(scores[criterion.id]))) errors.push('Score every criterion from 1 to 10');
  const text = typeof remarks === 'string' ? remarks.trim() : '';
  if (text.length < MIN_REMARKS || text.length > MAX_REMARKS) errors.push('Remarks must be between 20 and 5000 characters');
  if (!hasAssessmentFile) errors.push('Attach the assessment form');
  if (!hasActionSheetFile) errors.push('Attach the action sheet');
  return { ok: errors.length === 0, errors };
};

const canSubmitReview = ({ proposalStatus, hasSubmissionThisRound }) => {
  if (proposalStatus !== STATUS.UNDER_REVIEW) return { ok: false, reason: 'Scoring is closed for this round' };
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

const CLOSED_ROUND_STATUSES = new Set([STATUS.REVISION_REQUESTED, STATUS.APPROVED, STATUS.REJECTED]);
const isRoundClosed = (status, round, currentRound) => round < currentRound || CLOSED_ROUND_STATUSES.has(status);

const isPlaceholderUrl = (url, supabaseUrl) => {
  if (!url || typeof url !== 'string') return true;
  return !url.startsWith(`${String(supabaseUrl || '').replace(/\/$/, '')}/storage/`);
};

module.exports = {
  MAX_EVALUATORS_PER_PROPOSAL, INVITATION_TEMPLATE_CODE, STATUS, ALLOWED_TRANSITIONS, RECOMMENDATIONS,
  REVIEW_STATUS_FOR_RECOMMENDATION, BLIND_LABELS, EVALUATION_CRITERIA, MIN_REMARKS, MAX_REMARKS,
  isTerminal, canTransition, canAssignEvaluator, canUnassign, statusAfterAssignment, statusAfterUnassignment,
  resolveRoundOutcome, computeTotalScore, validateSubmission, canSubmitReview, canUploadRevision,
  blindLabelFor, blindCodeFor, isRoundClosed, isPlaceholderUrl,
};
