const { test } = require('node:test');
const assert = require('node:assert/strict');
const rules = require('../src/services/pipelineRules');

const proposal = (overrides = {}) => ({ status: 'PENDING_ASSIGNMENT', proponentId: 'p-1', proponentDepartmentId: 3, ...overrides });
const evaluator = (overrides = {}) => ({ id: 'e-1', role: 'EVALUATOR', departmentId: 7, ...overrides });
const fullChecklist = (overrides = {}) => Object.fromEntries(rules.ASSESSMENT_POINTS.map((point) => [point.id, { present: 'YES', pageRef: 'p. 3, par. 2', comment: '', ...(overrides[point.id] || {}) }]));

test('transitions follow the state machine', () => {
  assert.equal(rules.canTransition('PENDING_ASSIGNMENT', 'UNDER_REVIEW'), true);
  assert.equal(rules.canTransition('UNDER_REVIEW', 'PENDING_ASSIGNMENT'), true);
  assert.equal(rules.canTransition('UNDER_REVIEW', 'APPROVED'), true);
  assert.equal(rules.canTransition('REVISION_REQUESTED', 'UNDER_REVIEW'), true);
  assert.equal(rules.canTransition('REVISION_REQUESTED', 'APPROVED'), false);
  assert.equal(rules.canTransition('APPROVED', 'UNDER_REVIEW'), false);
  assert.equal(rules.canTransition('REJECTED', 'UNDER_REVIEW'), false);
  assert.equal(rules.isTerminal('APPROVED'), true);
  assert.equal(rules.isTerminal('UNDER_REVIEW'), false);
});

test('canAssignEvaluator checks rules in order with reason text', () => {
  const ok = rules.canAssignEvaluator({ proposal: proposal(), reviews: [], candidate: evaluator() });
  assert.deepEqual(ok, { ok: true });

  assert.equal(rules.canAssignEvaluator({ proposal: proposal({ status: 'APPROVED' }), reviews: [], candidate: evaluator() }).reason, 'Assignment is closed');
  const full = [{ evaluatorId: 'a' }, { evaluatorId: 'b' }, { evaluatorId: 'c' }];
  assert.equal(rules.canAssignEvaluator({ proposal: proposal(), reviews: full, candidate: evaluator() }).reason, 'Maximum of 3 evaluators already assigned');
  assert.equal(rules.canAssignEvaluator({ proposal: proposal(), reviews: [], candidate: evaluator({ role: 'PROPONENT' }) }).reason, 'User is not an evaluator');
  assert.equal(rules.canAssignEvaluator({ proposal: proposal(), reviews: [{ evaluatorId: 'e-1' }], candidate: evaluator() }).reason, 'Already assigned to this proposal');
  assert.equal(rules.canAssignEvaluator({ proposal: proposal(), reviews: [], candidate: evaluator({ id: 'p-1' }) }).reason, 'Conflict of interest: evaluator is the proponent');
  assert.equal(rules.canAssignEvaluator({ proposal: proposal({ manuscriptSubmitted: false }), reviews: [], candidate: evaluator() }).reason, 'The detailed proposal has not been submitted yet');
  assert.deepEqual(rules.canAssignEvaluator({ proposal: proposal({ manuscriptSubmitted: true }), reviews: [], candidate: evaluator() }), { ok: true });
});

test('canAssignEvaluator warns on same department without blocking', () => {
  const result = rules.canAssignEvaluator({ proposal: proposal(), reviews: [], candidate: evaluator({ departmentId: 3 }) });
  assert.equal(result.ok, true);
  assert.equal(result.warning, 'Same department as the proponent — consider an external reviewer');
});

test('statusAfterAssignment opens review on the third seat only', () => {
  assert.equal(rules.statusAfterAssignment('PENDING_ASSIGNMENT', 2), 'PENDING_ASSIGNMENT');
  assert.equal(rules.statusAfterAssignment('PENDING_ASSIGNMENT', 3), 'UNDER_REVIEW');
  assert.equal(rules.statusAfterAssignment('REVISION_REQUESTED', 3), 'REVISION_REQUESTED');
});

test('statusAfterUnassignment reopens assignment when a panel shrinks', () => {
  assert.equal(rules.statusAfterUnassignment('UNDER_REVIEW', 2), 'PENDING_ASSIGNMENT');
  assert.equal(rules.statusAfterUnassignment('UNDER_REVIEW', 3), 'UNDER_REVIEW');
  assert.equal(rules.statusAfterUnassignment('PENDING_ASSIGNMENT', 1), 'PENDING_ASSIGNMENT');
});

test('canUnassign blocks after a submission or an issued invitation', () => {
  assert.deepEqual(rules.canUnassign({ proposalStatus: 'UNDER_REVIEW', submissionCount: 0, invitationIssued: false }), { ok: true });
  assert.equal(rules.canUnassign({ proposalStatus: 'UNDER_REVIEW', submissionCount: 1, invitationIssued: false }).reason, 'This evaluator has already submitted an evaluation');
  assert.equal(rules.canUnassign({ proposalStatus: 'UNDER_REVIEW', submissionCount: 0, invitationIssued: true }).reason, 'An invitation letter has already been issued to this evaluator');
  assert.equal(rules.canUnassign({ proposalStatus: 'APPROVED', submissionCount: 0, invitationIssued: false }).reason, 'Assignment is closed');
});

test('assessment points mirror the Proposal Assessment Form', () => {
  assert.deepEqual(rules.ASSESSMENT_GROUPS.map((g) => g.id), ['SCIENTIFIC_DESIGN', 'SIGNIFICANCE_AND_CONDUCT', 'FINANCIAL_ASPECT', 'ETHICAL_CONSIDERATIONS']);
  assert.deepEqual(rules.ASSESSMENT_POINTS.map((p) => p.id), [
    'objectives', 'literature_review', 'research_design', 'sampling_design', 'sample_size', 'statistical_analysis_plan', 'data_analysis_plan',
    'inclusion_criteria', 'exclusion_criteria', 'withdrawal_criteria',
    'significance', 'end_users', 'expected_output', 'duration', 'study_plan',
    'budget_reasonableness', 'availability',
    'ethical_acceptability', 'reoc_clearance',
  ]);
  const groupIds = new Set(rules.ASSESSMENT_GROUPS.map((g) => g.id));
  for (const point of rules.ASSESSMENT_POINTS) {
    assert.ok(groupIds.has(point.group), `${point.id} has a known group`);
    assert.ok(point.label && point.description, `${point.id} has label and description`);
  }
  assert.deepEqual(rules.RECOMMENDATIONS, ['APPROVAL', 'MINOR_MODIFICATIONS', 'MAJOR_MODIFICATIONS', 'DISAPPROVAL']);
  assert.deepEqual(rules.REVIEW_STATUS_FOR_RECOMMENDATION, { APPROVAL: 'APPROVED', MINOR_MODIFICATIONS: 'REVISION_REQUESTED', MAJOR_MODIFICATIONS: 'REVISION_REQUESTED', DISAPPROVAL: 'REJECTED' });
});

test('resolveRoundOutcome waits for the full panel and uses the four actions', () => {
  assert.equal(rules.resolveRoundOutcome(['APPROVAL', 'APPROVAL']), null);
  assert.equal(rules.resolveRoundOutcome(['APPROVAL', 'APPROVAL', 'APPROVAL']), 'APPROVED');
  assert.equal(rules.resolveRoundOutcome(['DISAPPROVAL', 'DISAPPROVAL', 'APPROVAL']), 'REJECTED');
  assert.equal(rules.resolveRoundOutcome(['DISAPPROVAL', 'MINOR_MODIFICATIONS', 'MINOR_MODIFICATIONS']), 'REVISION_REQUESTED');
  assert.equal(rules.resolveRoundOutcome(['MAJOR_MODIFICATIONS', 'APPROVAL', 'APPROVAL']), 'REVISION_REQUESTED');
  assert.equal(rules.resolveRoundOutcome(['MINOR_MODIFICATIONS', 'APPROVAL', 'APPROVAL']), 'REVISION_REQUESTED');
});

test('normaliseChecklist parses JSON, drops unknown keys, trims strings, rejects non-objects', () => {
  const raw = JSON.stringify({ objectives: { present: 'YES', pageRef: '  p. 2 ', comment: ' fine ' }, bogus: { present: 'YES' }, sample_size: 'not-an-object' });
  assert.deepEqual(rules.normaliseChecklist(raw), { objectives: { present: 'YES', pageRef: 'p. 2', comment: 'fine' } });
  assert.deepEqual(rules.normaliseChecklist({ reoc_clearance: { present: 'NA' } }), { reoc_clearance: { present: 'NA', pageRef: '', comment: '' } });
  assert.deepEqual(rules.normaliseChecklist({ duration: { present: 'NA', pageRef: 'p. 4', comment: 'n/a here' } }), { duration: { present: 'NA', pageRef: '', comment: 'n/a here' } });
  assert.equal(rules.normaliseChecklist('{not json'), null);
  assert.equal(rules.normaliseChecklist(null), null);
  assert.equal(rules.normaliseChecklist([1, 2]), null);
  assert.equal(rules.normaliseChecklist(42), null);
});

test('validateSubmission lists every problem in spec order', () => {
  const good = { recommendation: 'MINOR_MODIFICATIONS', checklist: fullChecklist(), remarks: 'The methodology section needs a sampling frame.', hasAssessmentFile: true, hasActionSheetFile: true };
  assert.deepEqual(rules.validateSubmission(good), { ok: true, errors: [] });

  const bad = rules.validateSubmission({ recommendation: 'BOGUS', checklist: { objectives: { present: 'YES', pageRef: '   ' } }, remarks: 'short', hasAssessmentFile: false, hasActionSheetFile: false });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.errors, [
    'Choose a recommended action',
    'Answer every assessment point (YES or N/A)',
    'Give the page and paragraph for every point marked YES',
    'Justification must be between 20 and 5000 characters',
    'Attach the assessment form',
    'Attach the action sheet',
  ]);

  assert.deepEqual(rules.validateSubmission({ ...good, checklist: fullChecklist({ reoc_clearance: { present: 'NA', pageRef: '' } }) }), { ok: true, errors: [] }, 'N/A needs no page reference');
  assert.deepEqual(rules.validateSubmission({ ...good, checklist: fullChecklist({ objectives: { present: 'MAYBE' } }) }).errors, ['Answer every assessment point (YES or N/A)']);
  assert.deepEqual(rules.validateSubmission({ ...good, checklist: fullChecklist({ duration: { pageRef: 'x'.repeat(101) } }) }).errors, ['Page references must be at most 100 characters']);
  assert.deepEqual(rules.validateSubmission({ ...good, checklist: fullChecklist({ duration: { comment: 'y'.repeat(2001) } }) }).errors, ['Comments must be at most 2000 characters']);
  assert.deepEqual(rules.validateSubmission({ ...good, checklist: null }).errors, ['Answer every assessment point (YES or N/A)']);
  assert.deepEqual(rules.validateSubmission({ ...good, remarks: 'z'.repeat(5001) }).errors, ['Justification must be between 20 and 5000 characters']);
});

test('canSubmitReview and canUploadRevision gate on status', () => {
  assert.deepEqual(rules.canSubmitReview({ proposalStatus: 'UNDER_REVIEW', hasSubmissionThisRound: false }), { ok: true });
  assert.equal(rules.canSubmitReview({ proposalStatus: 'UNDER_REVIEW', hasSubmissionThisRound: true }).reason, 'You have already submitted an evaluation for this round');
  assert.equal(rules.canSubmitReview({ proposalStatus: 'REVISION_REQUESTED', hasSubmissionThisRound: false }).reason, 'Evaluation is closed for this round');
  assert.deepEqual(rules.canUploadRevision('REVISION_REQUESTED'), { ok: true });
  assert.equal(rules.canUploadRevision('UNDER_REVIEW').reason, 'A revision can only be uploaded while one is requested');
});

test('blind helpers hide identity', () => {
  assert.equal(rules.blindLabelFor(0), 'Evaluator A');
  assert.equal(rules.blindLabelFor(2), 'Evaluator C');
  assert.equal(rules.blindCodeFor({ id: 'cf1090fd-2e6d-463d-97e7-0e2821f3ea67', submitted_at: '2026-10-08T13:23:33.493Z' }), 'TR-2026-CF1090');
});

test('isRoundClosed and isPlaceholderUrl', () => {
  assert.equal(rules.isRoundClosed('UNDER_REVIEW', 2, 2), false);
  assert.equal(rules.isRoundClosed('UNDER_REVIEW', 1, 2), true);
  assert.equal(rules.isRoundClosed('REVISION_REQUESTED', 1, 1), true);
  assert.equal(rules.isRoundClosed('APPROVED', 3, 3), true);
  assert.equal(rules.isRoundClosed('PENDING_ASSIGNMENT', 1, 1), false);
  assert.equal(rules.isRoundClosed('PENDING_ASSIGNMENT', 1, 2), true);
  const base = 'https://pirqttlfwbdxgudobhzr.supabase.co';
  assert.equal(rules.isPlaceholderUrl('https://wmsu-rdec.ph/proposals/x/detailed.pdf', base), true);
  assert.equal(rules.isPlaceholderUrl(`${base}/storage/v1/object/sign/proposals/x/manuscript-1.pdf?token=abc`, base), false);
  assert.equal(rules.isPlaceholderUrl('', base), true);
});
