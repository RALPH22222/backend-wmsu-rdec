const { test } = require('node:test');
const assert = require('node:assert/strict');
const rules = require('../src/services/pipelineRules');

const proposal = (overrides = {}) => ({ status: 'PENDING_ASSIGNMENT', proponentId: 'p-1', proponentDepartmentId: 3, ...overrides });
const evaluator = (overrides = {}) => ({ id: 'e-1', role: 'EVALUATOR', departmentId: 7, ...overrides });
const scores = (value) => Object.fromEntries(rules.EVALUATION_CRITERIA.map((c) => [c.id, value]));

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

test('resolveRoundOutcome waits for the full panel', () => {
  assert.equal(rules.resolveRoundOutcome(['APPROVE', 'APPROVE']), null);
  assert.equal(rules.resolveRoundOutcome(['APPROVE', 'APPROVE', 'APPROVE']), 'APPROVED');
  assert.equal(rules.resolveRoundOutcome(['REJECT', 'REJECT', 'APPROVE']), 'REJECTED');
  assert.equal(rules.resolveRoundOutcome(['REJECT', 'APPROVE', 'APPROVE']), 'REVISION_REQUESTED');
  assert.equal(rules.resolveRoundOutcome(['REVISE', 'APPROVE', 'APPROVE']), 'REVISION_REQUESTED');
});

test('computeTotalScore weights criteria to 100 with one decimal', () => {
  assert.equal(rules.computeTotalScore(scores(10)), 100);
  assert.equal(rules.computeTotalScore(scores(1)), 10);
  assert.equal(rules.computeTotalScore({ ...scores(5), methodology: 7 }), 55);
  assert.equal(rules.computeTotalScore({ ...scores(7), budget: 8 }), 71);
});

test('validateSubmission lists every problem', () => {
  const good = { recommendation: 'REVISE', scores: scores(6), remarks: 'The methodology section needs a sampling frame.', hasAssessmentFile: true, hasActionSheetFile: true };
  assert.deepEqual(rules.validateSubmission(good), { ok: true, errors: [] });
  const bad = rules.validateSubmission({ recommendation: 'MAYBE', scores: { relevance: 11 }, remarks: 'short', hasAssessmentFile: false, hasActionSheetFile: false });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.includes('Choose a recommendation'));
  assert.ok(bad.errors.includes('Score every criterion from 1 to 10'));
  assert.ok(bad.errors.includes('Remarks must be between 20 and 5000 characters'));
  assert.ok(bad.errors.includes('Attach the assessment form'));
  assert.ok(bad.errors.includes('Attach the action sheet'));
  assert.equal(rules.validateSubmission({ ...good, scores: { ...scores(6), budget: 5.5 } }).ok, false);
});

test('canSubmitReview and canUploadRevision gate on status', () => {
  assert.deepEqual(rules.canSubmitReview({ proposalStatus: 'UNDER_REVIEW', hasSubmissionThisRound: false }), { ok: true });
  assert.equal(rules.canSubmitReview({ proposalStatus: 'UNDER_REVIEW', hasSubmissionThisRound: true }).reason, 'You have already submitted an evaluation for this round');
  assert.equal(rules.canSubmitReview({ proposalStatus: 'REVISION_REQUESTED', hasSubmissionThisRound: false }).reason, 'Scoring is closed for this round');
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
