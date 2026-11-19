// Pure pipeline rules: no I/O, no Supabase. Mirrors wmsu-rdec/src/lib/proposalPipeline.ts vocabulary.
const { isIsoDate, projectPeriodEnd, MIN_DURATION_MONTHS, MAX_DURATION_MONTHS } = require('./projectPeriod');
const MAX_EVALUATORS_PER_PROPOSAL = 3;
const INVITATION_TEMPLATE_CODE = 'WMSU-RPDU-LET-003.00';
// Manuscript anonymity gate: the proponent attests that the file names no one, and RPDU confirms it before the panel is completed.
const ANONYMITY_ATTESTATION_LABEL = 'This manuscript contains no proponent names, college, or acknowledgements that identify the research team.';
const ANONYMITY_GATE_REASON = 'Record the manuscript anonymity check before assigning the third evaluator';

const STATUS = Object.freeze({
  PENDING_ASSIGNMENT: 'PENDING_ASSIGNMENT',
  UNDER_REVIEW: 'UNDER_REVIEW',
  AWAITING_SUMMARY: 'AWAITING_SUMMARY',
  REVISION_REQUESTED: 'REVISION_REQUESTED',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  FORWARDED_TO_REO: 'FORWARDED_TO_REO',
  OUTSOURCED: 'OUTSOURCED',
});

const ALLOWED_TRANSITIONS = Object.freeze({
  PENDING_ASSIGNMENT: ['UNDER_REVIEW'],
  UNDER_REVIEW: ['AWAITING_SUMMARY', 'PENDING_ASSIGNMENT'],
  // All three seats submitted; the RPDU Head compiles and publishes the Evaluation Summary, which applies the outcome.
  AWAITING_SUMMARY: ['REVISION_REQUESTED', 'APPROVED', 'REJECTED'],
  REVISION_REQUESTED: ['UNDER_REVIEW'],
  APPROVED: ['FORWARDED_TO_REO'],
  REJECTED: [],
  FORWARDED_TO_REO: [],
  OUTSOURCED: [],
});

// "Closed" = the review is over: no assignment changes, rounds closed, revision checks locked (once REJECTED or forwarded).
const CLOSED_STATUSES = new Set([STATUS.APPROVED, STATUS.REJECTED, STATUS.FORWARDED_TO_REO, STATUS.OUTSOURCED]);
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

const DELIVERY_MODES = Object.freeze(['PORTAL', 'EMAIL_ONLY']);
const NDA_SOURCES = Object.freeze(['PORTAL', 'EMAIL']);
const SIMPLE_EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

const validateEmailOnlyEvaluator = ({ name, email, affiliation } = {}) => {
  const errors = [];
  const cleanName = trimmed(name).replace(/\s+/g, ' ');
  const cleanEmail = trimmed(email).toLowerCase();
  const cleanAffiliation = trimmed(affiliation).replace(/\s+/g, ' ');
  if (cleanName.length < 2 || cleanName.length > 200) errors.push('Evaluator name must be between 2 and 200 characters');
  if (!cleanEmail || cleanEmail.length > 254 || !SIMPLE_EMAIL_RE.test(cleanEmail)) errors.push('Enter a valid evaluator email address');
  if (cleanAffiliation.length > 200) errors.push('Affiliation or specialization must be at most 200 characters');
  return errors.length === 0
    ? { ok: true, value: { name: cleanName, email: cleanEmail, affiliation: cleanAffiliation } }
    : { ok: false, errors };
};

const canAssignEmailOnlyEvaluator = ({ proposal, reviews, candidateEmail, proponentEmail }) => {
  if (proposal.manuscriptSubmitted === false) return { ok: false, reason: 'The detailed proposal has not been submitted yet' };
  if (isClosed(proposal.status)) return { ok: false, reason: 'Assignment is closed' };
  if (reviews.length >= MAX_EVALUATORS_PER_PROPOSAL) return { ok: false, reason: 'Maximum of 3 evaluators already assigned' };
  if (reviews.length >= MAX_EVALUATORS_PER_PROPOSAL - 1 && !proposal.anonymityChecked) return { ok: false, reason: ANONYMITY_GATE_REASON };
  const email = trimmed(candidateEmail).toLowerCase();
  if (!email) return { ok: false, reason: 'Enter a valid evaluator email address' };
  if (proponentEmail && trimmed(proponentEmail).toLowerCase() === email) return { ok: false, reason: 'Conflict of interest: evaluator is the proponent' };
  if (reviews.some((review) => review.email && trimmed(review.email).toLowerCase() === email)) {
    return { ok: false, reason: 'Already assigned to this proposal' };
  }
  return { ok: true };
};

const canAssignEvaluator = ({ proposal, reviews, candidate, declinedEvaluatorIds = [] }) => {
  if (proposal.manuscriptSubmitted === false) return { ok: false, reason: 'The detailed proposal has not been submitted yet' };
  if (isClosed(proposal.status)) return { ok: false, reason: 'Assignment is closed' };
  if (reviews.length >= MAX_EVALUATORS_PER_PROPOSAL) return { ok: false, reason: 'Maximum of 3 evaluators already assigned' };
  // The seat that completes the panel opens the review, so the manuscript must have passed RPDU's anonymity check first.
  if (reviews.length >= MAX_EVALUATORS_PER_PROPOSAL - 1 && !proposal.anonymityChecked) return { ok: false, reason: ANONYMITY_GATE_REASON };
  if (candidate.role !== 'EVALUATOR') return { ok: false, reason: 'User is not an evaluator' };
  if (reviews.some((review) => review.evaluatorId === candidate.id)) return { ok: false, reason: 'Already assigned to this proposal' };
  if ((declinedEvaluatorIds || []).includes(candidate.id)) return { ok: false, reason: 'This evaluator declined the invitation for this proposal' };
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

/** An evaluator may submit while the round is open, the seat is accepted, its NDA is verified, and nothing was submitted this round. */
const canSubmitReview = ({ proposalStatus, hasSubmissionThisRound, accepted, ndaVerified }) => {
  if (proposalStatus !== STATUS.UNDER_REVIEW) return { ok: false, reason: 'Evaluation is closed for this round' };
  if (!accepted) return { ok: false, reason: 'Accept the invitation before evaluating' };
  if (!ndaVerified) return { ok: false, reason: 'Your NDA must be verified by RPDU before you can evaluate' };
  if (hasSubmissionThisRound) return { ok: false, reason: 'You have already submitted an evaluation for this round' };
  return { ok: true };
};

// ---- Evaluations received by e-mail: RPDU records what an evaluator sent outside the portal ----

const MAX_EMAIL_MESSAGE = 20000;
const SUBMISSION_SOURCES = Object.freeze(['PORTAL', 'EMAIL']);
const EMAIL_CLOCK_TOLERANCE_MS = 5 * 60 * 1000;

/** RPDU may record an e-mailed evaluation while the round is open, the seat has a verified NDA, and nothing is submitted this round. */
const canRecordEmailReview = ({ proposalStatus, hasSubmissionThisRound, ndaState }) => {
  if (proposalStatus !== STATUS.UNDER_REVIEW) return { ok: false, reason: 'Evaluations can be recorded only while the round is open for review' };
  if (ndaState !== NDA_STATE.VERIFIED) return { ok: false, reason: 'Verify the evaluator\'s signed NDA before recording an e-mailed evaluation' };
  if (hasSubmissionThisRound) return { ok: false, reason: 'This evaluator already has an evaluation for this round' };
  return { ok: true };
};

/** A date (YYYY-MM-DD) or a date-time, read in Manila time (+08:00) when it carries no zone. Returns an ISO string or null. */
const parseEmailReceivedAt = (value) => {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return null;
  let candidate = text;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) candidate = `${text}T00:00:00+08:00`;
  else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text)) candidate = `${text.replace(' ', 'T')}+08:00`;
  else if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(text)) return null;
  const ms = Date.parse(candidate);
  return Number.isFinite(ms) && ms > Date.parse('2000-01-01T00:00:00Z') ? new Date(ms).toISOString() : null;
};

/** The e-mailed evaluation: recommendation, justification (same limits as the portal), the pasted original message (optional),
 *  when RPDU received it (required, not in the future) and the review attachment (required). The checklist is not encoded. */
const validateEmailSubmission = ({ recommendation, remarks, emailMessage, emailReceivedAt, hasAssessmentFile } = {}, now = Date.now()) => {
  const errors = [];
  if (!RECOMMENDATIONS.includes(recommendation)) errors.push('Choose a recommended action');
  const text = trimmed(remarks);
  if (text.length < MIN_JUSTIFICATION || text.length > MAX_JUSTIFICATION) errors.push('Justification must be between 20 and 5000 characters');
  const message = trimmed(emailMessage);
  if (message.length > MAX_EMAIL_MESSAGE) errors.push(`The e-mail message must be at most ${MAX_EMAIL_MESSAGE.toLocaleString('en-US')} characters`);
  const receivedAt = parseEmailReceivedAt(emailReceivedAt);
  if (!receivedAt) errors.push('Enter when the e-mail was received');
  else if (Date.parse(receivedAt) > now + EMAIL_CLOCK_TOLERANCE_MS) errors.push('The received date cannot be in the future');
  if (!hasAssessmentFile) errors.push('Attach the evaluator\'s review attachment');
  return errors.length === 0
    ? { ok: true, value: { recommendation, remarks: text, emailMessage: message || null, emailReceivedAt: receivedAt } }
    : { ok: false, errors };
};

const asFlag = (value) => value === true || value === 'true';

/** The disclosure choices for a round's e-mailed evaluations; both are forced off when the round has none. */
const resolveDisclosure = ({ includeEvaluatorMessages, includeReviewAttachments } = {}, { hasEmailEvaluations = false } = {}) => ({
  includeEvaluatorMessages: hasEmailEvaluations && asFlag(includeEvaluatorMessages),
  includeReviewAttachments: hasEmailEvaluations && asFlag(includeReviewAttachments),
});

const canUploadRevision = (status) =>
  status === STATUS.REVISION_REQUESTED ? { ok: true } : { ok: false, reason: 'A revision can only be uploaded while one is requested' };

const blindLabelFor = (index) => BLIND_LABELS[index] || `Evaluator ${index + 1}`;

const blindCodeFor = ({ id, submitted_at }) => {
  const year = submitted_at && Number.isFinite(Date.parse(submitted_at)) ? new Date(submitted_at).getUTCFullYear() : new Date().getUTCFullYear();
  return `TR-${year}-${String(id).replace(/-/g, '').slice(0, 6).toUpperCase()}`;
};

const CLOSED_ROUND_STATUSES = new Set([STATUS.REVISION_REQUESTED, STATUS.APPROVED, STATUS.REJECTED, STATUS.FORWARDED_TO_REO, STATUS.OUTSOURCED]);
const isRoundClosed = (status, round, currentRound) => round < currentRound || CLOSED_ROUND_STATUSES.has(status);

const canCheckRevision = (status) =>
  status === STATUS.REJECTED || status === STATUS.FORWARDED_TO_REO
    ? { ok: false, reason: 'Revision checks are locked once the proposal is closed' } : { ok: true };

/** RPDU's anonymity check of the manuscript (reversible): needs an uploaded manuscript and an open proposal. */
const canCheckAnonymity = ({ status, manuscriptSubmitted }) => {
  if (manuscriptSubmitted === false) return { ok: false, reason: 'The detailed proposal has not been submitted yet' };
  if (status === STATUS.REJECTED || status === STATUS.FORWARDED_TO_REO) return { ok: false, reason: 'The anonymity check is locked once the proposal is closed' };
  return { ok: true };
};

/** True when `attested` (a multipart form field) is the literal 'true' — the proponent ticked the anonymity attestation. */
const isAnonymityAttested = (attested) => attested === 'true' || attested === true;

const GATEWAY_LABELS = Object.freeze({
  status: 'Proposal approved by the technical review',
  panel: 'Three evaluators recommended Approval in the final round',
  files: 'Every evaluator attached the assessment form and action sheet',
  revisions: 'Every revision cross-checked against its action sheet',
  certificate: 'Certificate of Technical Review approved',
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
    { key: 'certificate', label: GATEWAY_LABELS.certificate, ok: Boolean(hasClearance), detail: hasClearance ? 'Approved in Document checks' : 'Proponent uploads the issued certificate; check it in Document checks' },
  ];
  return { ok: status === STATUS.APPROVED && items.every((item) => item.ok), items };
};

// ---- Flow 7.1 invitation response, 7.3 Action Sheet, 7.4–7.5 clarifications ----

const DECLINE_REASONS = Object.freeze(['CONFLICT_OF_INTEREST', 'UNAVAILABLE', 'OUTSIDE_EXPERTISE', 'OTHER']);
const MAX_DECLINE_NOTE = 2000;
const MAX_CLARIFICATION = 2000;
const MAX_ACTION_SHEET_COMMENT = 7000;
const MAX_OTHER_COMMENTS = 5000;

/** An evaluator may accept or decline while the review is open, the seat has not accepted, and nothing was submitted from it. */
const canRespondToInvitation = ({ proposalStatus, acceptedAt, submissionCount }) => {
  if (isClosed(proposalStatus)) return { ok: false, reason: 'The review is closed' };
  if (acceptedAt) return { ok: false, reason: 'You have already accepted this invitation' };
  if (submissionCount > 0) return { ok: false, reason: 'You have already submitted an evaluation' };
  return { ok: true };
};

// ---- Evaluator NDA gate: an accepted seat uploads a signed NDA scan; RPDU verifies it before the manuscript is released ----

const NDA_STATE = Object.freeze({
  NOT_REQUIRED: 'NOT_REQUIRED',
  REQUIRED: 'REQUIRED',
  PENDING_CHECK: 'PENDING_CHECK',
  REJECTED: 'REJECTED',
  VERIFIED: 'VERIFIED',
});
// Stored as nda_file_url on seats accepted before the gate existed; they count as VERIFIED.
const NDA_WAIVED_SENTINEL = 'waived:predates-nda-gate';
const MAX_NDA_NOTE = 2000;
const NDA_CHECK_OUTCOMES = Object.freeze(['VERIFIED', 'REJECTED']);

/** Derives a seat's NDA state from its delivery mode, acceptance, uploaded scan, and RPDU's last check outcome. */
const ndaStateFor = ({ deliveryMode = 'PORTAL', acceptedAt, ndaFileUrl, ndaCheckOutcome } = {}) => {
  if (deliveryMode !== 'EMAIL_ONLY' && !acceptedAt) return NDA_STATE.NOT_REQUIRED;
  if (!ndaFileUrl) return NDA_STATE.REQUIRED;
  if (ndaCheckOutcome === 'VERIFIED') return NDA_STATE.VERIFIED;
  if (ndaCheckOutcome === 'REJECTED') return NDA_STATE.REJECTED;
  return NDA_STATE.PENDING_CHECK;
};

/** An evaluator may upload (or replace) the NDA on an accepted seat of an open review until RPDU verifies it. */
const canUploadNda = ({ proposalStatus, acceptedAt, ndaState }) => {
  if (isClosed(proposalStatus)) return { ok: false, reason: 'The review is closed' };
  if (!acceptedAt) return { ok: false, reason: 'Accept the invitation before uploading the NDA' };
  if (ndaState === NDA_STATE.VERIFIED) return { ok: false, reason: 'The NDA was already verified' };
  return { ok: true };
};

/** A portal evaluator may report that they sent their signed NDA by email while the seat awaits an NDA upload. */
const canReportNdaEmailed = ({ proposalStatus, acceptedAt, ndaState }) => {
  if (isClosed(proposalStatus)) return { ok: false, reason: 'The review is closed' };
  if (!acceptedAt) return { ok: false, reason: 'Accept the invitation before reporting your NDA' };
  if (ndaState === NDA_STATE.VERIFIED) return { ok: false, reason: 'The NDA was already verified' };
  if (ndaState === NDA_STATE.PENDING_CHECK) return { ok: false, reason: 'A signed NDA is already awaiting RPDU verification' };
  return { ok: true };
};

/** RPDU Staff/Head may upload a signed NDA received by email for any open seat whose NDA is not yet verified. */
const canRecordEmailedNda = ({ proposalStatus, ndaState }) => {
  if (isClosed(proposalStatus)) return { ok: false, reason: 'The review is closed' };
  if (ndaState === NDA_STATE.VERIFIED) return { ok: false, reason: 'The NDA was already verified' };
  return { ok: true };
};

/** RPDU may verify or reject an NDA only while an uploaded scan awaits checking on an open proposal. */
const canCheckNda = ({ proposalStatus, ndaState }) => {
  if (isClosed(proposalStatus)) return { ok: false, reason: 'The review is closed' };
  if (ndaState === NDA_STATE.VERIFIED) return { ok: false, reason: 'The NDA was already verified' };
  if (ndaState === NDA_STATE.REJECTED) return { ok: false, reason: 'The evaluator must re-upload the NDA before it can be checked again' };
  if (ndaState !== NDA_STATE.PENDING_CHECK) return { ok: false, reason: 'No NDA has been uploaded for this seat' };
  return { ok: true };
};

/** The manuscript is released to an evaluator only on an accepted seat with a verified NDA. */
const canViewManuscript = ({ acceptedAt, ndaState }) => Boolean(acceptedAt) && ndaState === NDA_STATE.VERIFIED;

/** RPDU's NDA check: outcome VERIFIED or REJECTED; a rejection needs a reason; the note is trimmed and capped. */
const validateNdaCheckInput = ({ outcome, note } = {}) => {
  const errors = [];
  const text = trimmed(note);
  if (!NDA_CHECK_OUTCOMES.includes(outcome)) errors.push('Outcome must be VERIFIED or REJECTED');
  else if (outcome === 'REJECTED' && !text) errors.push('Give the evaluator a reason for the rejection');
  if (text.length > MAX_NDA_NOTE) errors.push(`Note must be at most ${MAX_NDA_NOTE.toLocaleString('en-US')} characters`);
  return errors.length === 0 ? { ok: true, value: { outcome, note: text } } : { ok: false, errors };
};

const onOpenRevisionRound = ({ status, round, currentRound }) => status === STATUS.REVISION_REQUESTED && Number(round) === Number(currentRound);
const canBuildActionSheet = (facts) => (onOpenRevisionRound(facts) ? { ok: true } : { ok: false, reason: 'The action sheet can be built only while a revision is requested for this round' });
const canPostClarification = (facts) => (onOpenRevisionRound(facts) ? { ok: true } : { ok: false, reason: 'Clarifications are open only while a revision is requested for this round' });

/** Seeds the Proposal Action Sheet from a round's evaluations (`[{ blindLabel, checklist, remarks }]`): one consolidated comment per point. */
const buildActionSheetSeed = (evaluations) => {
  const list = Array.isArray(evaluations) ? evaluations : [];
  const points = {};
  for (const point of ASSESSMENT_POINTS) {
    const lines = [];
    for (const evaluation of list) {
      const entry = evaluation?.checklist && typeof evaluation.checklist === 'object' ? evaluation.checklist[point.id] : null;
      if (!entry || typeof entry !== 'object') continue;
      const comment = trimmed(entry.comment);
      const pageRef = trimmed(entry.pageRef);
      if (entry.present === 'NA') lines.push(`${evaluation.blindLabel}: marked N/A${comment ? ` — ${comment}` : ''}`);
      else if (comment) lines.push(`${evaluation.blindLabel}${pageRef ? ` (${pageRef})` : ''}: ${comment}`);
    }
    points[point.id] = lines.join('\n\n');
  }
  const otherComments = list.filter((e) => trimmed(e?.remarks)).map((e) => `${e.blindLabel}: ${trimmed(e.remarks)}`).join('\n\n');
  return { points, otherComments };
};

/** Per-point consolidated comments: keeps only known point ids (all 19, '' when absent), trims, and caps each at MAX_ACTION_SHEET_COMMENT. */
const validatePoints = (points) => {
  const errors = [];
  const value = {};
  const source = points && typeof points === 'object' && !Array.isArray(points) ? points : {};
  for (const point of ASSESSMENT_POINTS) {
    const text = trimmed(source[point.id]);
    if (text.length > MAX_ACTION_SHEET_COMMENT) errors.push(`Comment for "${point.label}" must be at most ${MAX_ACTION_SHEET_COMMENT} characters`);
    value[point.id] = text;
  }
  const known = new Set(ASSESSMENT_POINTS.map((point) => point.id));
  const unknown = Object.keys(source).filter((id) => !known.has(id));
  return { errors, value, unknown };
};

/** Keeps only known point ids, trims, enforces lengths, and requires at least one comment. */
const validateActionSheetInput = ({ points, otherComments } = {}) => {
  const checked = validatePoints(points);
  const errors = [...checked.errors];
  const value = { points: checked.value, otherComments: trimmed(otherComments) };
  if (value.otherComments.length > MAX_OTHER_COMMENTS) errors.push(`Other comments must be at most ${MAX_OTHER_COMMENTS} characters`);
  if (!Object.values(value.points).some(Boolean) && !value.otherComments) errors.push('Write at least one comment before generating the action sheet');
  return { ok: errors.length === 0, errors, value };
};

// ---- Evaluation Summary: compiled by the RPDU Head while the round is AWAITING_SUMMARY; publishing applies the round outcome ----

const MAX_SUMMARY_REMARKS = 5000;
const MAX_COVER_NOTE = 2000;

/** The summary may be saved while the proposal awaits it, for the current round, until it is published. */
const canSaveSummary = ({ status, round, currentRound, published }) => {
  if (status !== STATUS.AWAITING_SUMMARY) return { ok: false, reason: 'The summary can be compiled only while the round awaits its summary' };
  if (Number(round) !== Number(currentRound)) return { ok: false, reason: 'Only the current round can be summarised' };
  if (published) return { ok: false, reason: 'This summary was already published' };
  return { ok: true };
};

/** Publishing needs everything saving does, plus a full panel of recommendations that resolves to an outcome. */
const canPublishSummary = ({ recommendations, ...facts }) => {
  const save = canSaveSummary(facts);
  if (!save.ok) return save;
  if (resolveRoundOutcome(Array.isArray(recommendations) ? recommendations : []) === null) return { ok: false, reason: 'All three evaluations are required before publishing' };
  return { ok: true };
};

/** Trims and caps the summary; keeps only non-empty known points, rejects unknown ids; the cover note is required only on publish. */
const validateSummaryInput = ({ points, remarks, coverNote } = {}, { forPublish = false } = {}) => {
  const checked = validatePoints(points);
  const errors = [...checked.errors];
  if (checked.unknown.length > 0) errors.push(`Unknown assessment point: ${checked.unknown.join(', ')}`);
  const value = {
    points: Object.fromEntries(Object.entries(checked.value).filter(([, text]) => text)),
    remarks: trimmed(remarks),
    coverNote: trimmed(coverNote),
  };
  if (value.remarks.length > MAX_SUMMARY_REMARKS) errors.push(`Overall remarks must be at most ${MAX_SUMMARY_REMARKS.toLocaleString('en-US')} characters`);
  if (value.coverNote.length > MAX_COVER_NOTE) errors.push(`Cover note must be at most ${MAX_COVER_NOTE.toLocaleString('en-US')} characters`);
  if (forPublish && !value.coverNote) errors.push('Write a cover note for the proponent before publishing');
  return errors.length === 0 ? { ok: true, value } : { ok: false, errors };
};

/** Seeds the Evaluation Summary from the round's evaluations, exactly as the action sheet is seeded. */
const buildSummarySeed = (evaluations) => {
  const seed = buildActionSheetSeed(evaluations);
  return { points: seed.points, remarks: seed.otherComments };
};

const validateDeclineInput = ({ reason, note } = {}) => {
  const errors = [];
  const text = trimmed(note);
  if (!DECLINE_REASONS.includes(reason)) errors.push('Choose a reason for declining');
  if (text.length > MAX_DECLINE_NOTE) errors.push(`Note must be at most ${MAX_DECLINE_NOTE} characters`);
  return { ok: errors.length === 0, errors, value: { reason, note: text } };
};

const validateClarificationBody = (body) => {
  const text = trimmed(body);
  if (!text) return { ok: false, errors: ['Write a message'], value: '' };
  if (text.length > MAX_CLARIFICATION) return { ok: false, errors: [`Messages must be at most ${MAX_CLARIFICATION} characters`], value: text };
  return { ok: true, errors: [], value: text };
};

/** Proponent messages in `round` posted after the last RPDU message in that round. `messages` are `[{ round, authorRole, createdAt }]`. */
const countAwaitingReply = (messages, round) => {
  const inRound = (messages || []).filter((m) => Number(m.round) === Number(round)).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  let count = 0;
  for (const m of inRound) count = m.authorRole === 'RPDU' ? 0 : count + 1;
  return count;
};

const isPlaceholderUrl = (url, supabaseUrl) => {
  if (!url || typeof url !== 'string') return true;
  return !url.startsWith(`${String(supabaseUrl || '').replace(/\/$/, '')}/storage/`);
};

/** A review round from a route parameter or body: a positive integer of at most six digits, else null. */
const parseRound = (value) => (/^[1-9][0-9]{0,5}$/.test(String(value ?? '')) ? Number(value) : null);

// Project duration: set once the technical review is over, editable until the contract is notarized.
const PROJECT_PERIOD_STATUSES = new Set([STATUS.APPROVED, STATUS.FORWARDED_TO_REO]);

/** RPDU may set the project period after the technical review, unless a period exists and the contract is notarized. */
const canSetProjectPeriod = ({ status, hasPeriod, contractNotarized }) => {
  if (!PROJECT_PERIOD_STATUSES.has(status)) return { ok: false, reason: 'The project period is set after the technical review' };
  if (hasPeriod && contractNotarized) return { ok: false, reason: 'The contract is notarized; the project period is locked' };
  return { ok: true };
};

/** Start date (YYYY-MM-DD) and whole months (number or numeric string, 1 to 60); returns the integer months and the end date. */
const validateProjectPeriodInput = ({ startDate, durationMonths } = {}) => {
  const errors = [];
  const start = trimmed(startDate);
  if (!isIsoDate(start)) errors.push('Start date must be a valid date (YYYY-MM-DD)');
  const raw = typeof durationMonths === 'number' ? String(durationMonths) : trimmed(durationMonths);
  const months = /^[0-9]{1,3}$/.test(raw) ? Number(raw) : NaN;
  if (!(months >= MIN_DURATION_MONTHS && months <= MAX_DURATION_MONTHS)) errors.push(`Duration must be a whole number of months between ${MIN_DURATION_MONTHS} and ${MAX_DURATION_MONTHS}`);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { startDate: start, durationMonths: months, endDate: projectPeriodEnd(start, months) } };
};

/** A detailed proposal row has a project period once `implementation_start` is set. */
const hasProjectPeriod = (row) => Boolean(row && row.implementation_start);

// Approved budget: RPDU records concept_proposals.proposed_budget with the AIHR verdict (aihrActions.logVerdict).
const APPROVED_BUDGET_MAX = 100000000;

/** Amount as a number or a plain numeric string (no thousands separators): positive, at most two decimals, at most APPROVED_BUDGET_MAX. */
const validateApprovedBudgetInput = ({ amount } = {}) => {
  const raw = typeof amount === 'number' ? String(amount) : trimmed(amount);
  const value = /^[0-9]+(\.[0-9]{1,2})?$/.test(raw) ? Number(raw) : NaN;
  if (!(value > 0)) return { ok: false, errors: ['Amount must be a positive number with at most two decimals'] };
  if (value > APPROVED_BUDGET_MAX) return { ok: false, errors: ['Amount must not exceed ₱100,000,000.00'] };
  return { ok: true, value: { amount: value } };
};

/** A detailed proposal row has an approved budget once its embedded concept's proposed_budget is above zero. */
const hasApprovedBudget = (row) => {
  const concept = Array.isArray(row?.concept) ? row.concept[0] : row?.concept;
  return Number(concept?.proposed_budget) > 0;
};

module.exports = {
  MAX_EVALUATORS_PER_PROPOSAL, INVITATION_TEMPLATE_CODE, ANONYMITY_ATTESTATION_LABEL, ANONYMITY_GATE_REASON, STATUS, ALLOWED_TRANSITIONS, RECOMMENDATIONS,
  REVIEW_STATUS_FOR_RECOMMENDATION, BLIND_LABELS, ASSESSMENT_GROUPS, ASSESSMENT_POINTS, PRESENCE_VALUES,
  MAX_PAGE_REF, MAX_COMMENT, MIN_JUSTIFICATION, MAX_JUSTIFICATION,
  DELIVERY_MODES, NDA_SOURCES, validateEmailOnlyEvaluator, canAssignEmailOnlyEvaluator,
  isTerminal, canTransition, canAssignEvaluator, canUnassign, statusAfterAssignment, statusAfterUnassignment,
  resolveRoundOutcome, normaliseChecklist, validateSubmission, canSubmitReview, canUploadRevision,
  blindLabelFor, blindCodeFor, isRoundClosed, isPlaceholderUrl,
  isClosed, canCheckRevision, canCheckAnonymity, isAnonymityAttested, canForwardToReo, GATEWAY_LABELS,
  DECLINE_REASONS, MAX_DECLINE_NOTE, MAX_CLARIFICATION, MAX_ACTION_SHEET_COMMENT, MAX_OTHER_COMMENTS,
  canRespondToInvitation, canBuildActionSheet, canPostClarification, buildActionSheetSeed,
  validateActionSheetInput, validateDeclineInput, validateClarificationBody, countAwaitingReply, parseRound,
  NDA_STATE, NDA_WAIVED_SENTINEL, MAX_NDA_NOTE, ndaStateFor, canUploadNda, canReportNdaEmailed, canRecordEmailedNda, canCheckNda, canViewManuscript, validateNdaCheckInput,
  MAX_SUMMARY_REMARKS, MAX_COVER_NOTE, canSaveSummary, canPublishSummary, validateSummaryInput, buildSummarySeed,
  canSetProjectPeriod, validateProjectPeriodInput, hasProjectPeriod,
  MAX_EMAIL_MESSAGE, SUBMISSION_SOURCES, canRecordEmailReview, parseEmailReceivedAt, validateEmailSubmission, resolveDisclosure,
  APPROVED_BUDGET_MAX, validateApprovedBudgetInput, hasApprovedBudget,
};
