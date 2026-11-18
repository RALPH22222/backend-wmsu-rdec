const { test } = require('node:test');
const assert = require('node:assert/strict');
const rules = require('../src/services/pipelineRules');

const proposal = (overrides = {}) => ({ status: 'PENDING_ASSIGNMENT', proponentId: 'p-1', proponentDepartmentId: 3, ...overrides });
const evaluator = (overrides = {}) => ({ id: 'e-1', role: 'EVALUATOR', departmentId: 7, ...overrides });
const fullChecklist = (overrides = {}) => Object.fromEntries(rules.ASSESSMENT_POINTS.map((point) => [point.id, { present: 'YES', pageRef: 'p. 3, par. 2', comment: '', ...(overrides[point.id] || {}) }]));

test('transitions follow the state machine', () => {
  assert.equal(rules.canTransition('PENDING_ASSIGNMENT', 'UNDER_REVIEW'), true);
  assert.equal(rules.canTransition('UNDER_REVIEW', 'PENDING_ASSIGNMENT'), true);
  assert.equal(rules.canTransition('UNDER_REVIEW', 'AWAITING_SUMMARY'), true);
  assert.equal(rules.canTransition('AWAITING_SUMMARY', 'APPROVED'), true);
  assert.equal(rules.canTransition('REVISION_REQUESTED', 'UNDER_REVIEW'), true);
  assert.equal(rules.canTransition('REVISION_REQUESTED', 'APPROVED'), false);
  assert.equal(rules.canTransition('APPROVED', 'UNDER_REVIEW'), false);
  assert.equal(rules.canTransition('REJECTED', 'UNDER_REVIEW'), false);
  assert.equal(rules.isTerminal('REJECTED'), true);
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

test('canAssignEvaluator refuses the third seat until RPDU recorded the manuscript anonymity check', () => {
  const two = [{ evaluatorId: 'a' }, { evaluatorId: 'b' }];
  const unchecked = rules.canAssignEvaluator({ proposal: proposal(), reviews: two, candidate: evaluator() });
  assert.equal(unchecked.ok, false);
  assert.equal(unchecked.reason, rules.ANONYMITY_GATE_REASON);
  assert.equal(rules.canAssignEvaluator({ proposal: proposal({ anonymityChecked: false }), reviews: two, candidate: evaluator() }).reason, rules.ANONYMITY_GATE_REASON);
  assert.deepEqual(rules.canAssignEvaluator({ proposal: proposal({ anonymityChecked: true }), reviews: two, candidate: evaluator() }), { ok: true });
  // The first two seats never wait on the check, so RPDU can line up the panel while the file is read.
  assert.deepEqual(rules.canAssignEvaluator({ proposal: proposal(), reviews: [], candidate: evaluator() }), { ok: true });
  assert.deepEqual(rules.canAssignEvaluator({ proposal: proposal(), reviews: [{ evaluatorId: 'a' }], candidate: evaluator() }), { ok: true });
  // Proposal-level refusals keep precedence over the gate; candidate refusals still surface once the gate passes.
  assert.equal(rules.canAssignEvaluator({ proposal: proposal({ status: 'APPROVED' }), reviews: two, candidate: evaluator() }).reason, 'Assignment is closed');
  assert.equal(rules.canAssignEvaluator({ proposal: proposal({ manuscriptSubmitted: false }), reviews: two, candidate: evaluator() }).reason, 'The detailed proposal has not been submitted yet');
  assert.equal(rules.canAssignEvaluator({ proposal: proposal({ anonymityChecked: true }), reviews: two, candidate: evaluator({ id: 'a' }) }).reason, 'Already assigned to this proposal');
  assert.equal(rules.canAssignEvaluator({ proposal: proposal({ anonymityChecked: true }), reviews: [...two, { evaluatorId: 'c' }], candidate: evaluator() }).reason, 'Maximum of 3 evaluators already assigned');
});

test('canCheckAnonymity needs a manuscript and an open proposal; the attestation must be the literal true', () => {
  assert.deepEqual(rules.canCheckAnonymity({ status: 'PENDING_ASSIGNMENT', manuscriptSubmitted: true }), { ok: true });
  assert.deepEqual(rules.canCheckAnonymity({ status: 'UNDER_REVIEW', manuscriptSubmitted: true }), { ok: true });
  assert.deepEqual(rules.canCheckAnonymity({ status: 'APPROVED', manuscriptSubmitted: true }), { ok: true });
  assert.equal(rules.canCheckAnonymity({ status: 'PENDING_ASSIGNMENT', manuscriptSubmitted: false }).reason, 'The detailed proposal has not been submitted yet');
  assert.equal(rules.canCheckAnonymity({ status: 'REJECTED', manuscriptSubmitted: true }).reason, 'The anonymity check is locked once the proposal is closed');
  assert.equal(rules.canCheckAnonymity({ status: 'FORWARDED_TO_REO', manuscriptSubmitted: true }).reason, 'The anonymity check is locked once the proposal is closed');
  assert.equal(rules.isAnonymityAttested('true'), true);
  assert.equal(rules.isAnonymityAttested(true), true);
  for (const value of ['false', 'TRUE', '1', 'on', '', undefined, null, 0, 1, {}]) assert.equal(rules.isAnonymityAttested(value), false, String(value));
  assert.match(rules.ANONYMITY_ATTESTATION_LABEL, /no proponent names, college, or acknowledgements/);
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
  assert.deepEqual(rules.canSubmitReview({ proposalStatus: 'UNDER_REVIEW', hasSubmissionThisRound: false, accepted: true, ndaVerified: true }), { ok: true });
  assert.equal(rules.canSubmitReview({ proposalStatus: 'UNDER_REVIEW', hasSubmissionThisRound: true, accepted: true, ndaVerified: true }).reason, 'You have already submitted an evaluation for this round');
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

test('FORWARDED_TO_REO is reachable only from APPROVED and closes everything', () => {
  assert.equal(rules.canTransition('APPROVED', 'FORWARDED_TO_REO'), true);
  assert.equal(rules.canTransition('UNDER_REVIEW', 'FORWARDED_TO_REO'), false);
  assert.equal(rules.canTransition('FORWARDED_TO_REO', 'APPROVED'), false);
  assert.equal(rules.isTerminal('FORWARDED_TO_REO'), true);
  assert.equal(rules.isTerminal('APPROVED'), false, 'APPROVED now has one outgoing transition');
  for (const status of ['APPROVED', 'REJECTED', 'FORWARDED_TO_REO', 'OUTSOURCED']) assert.equal(rules.isClosed(status), true, status);
  for (const status of ['PENDING_ASSIGNMENT', 'UNDER_REVIEW', 'REVISION_REQUESTED']) assert.equal(rules.isClosed(status), false, status);
  assert.equal(rules.canAssignEvaluator({ proposal: proposal({ status: 'APPROVED' }), reviews: [], candidate: evaluator() }).reason, 'Assignment is closed');
  assert.equal(rules.canAssignEvaluator({ proposal: proposal({ status: 'FORWARDED_TO_REO' }), reviews: [], candidate: evaluator() }).reason, 'Assignment is closed');
  assert.equal(rules.canUnassign({ proposalStatus: 'APPROVED', submissionCount: 0, invitationIssued: false }).reason, 'Assignment is closed');
  assert.equal(rules.isRoundClosed('FORWARDED_TO_REO', 2, 2), true);
  assert.equal(rules.isTerminal('OUTSOURCED'), true);
  assert.deepEqual(rules.canCheckRevision('UNDER_REVIEW'), { ok: true });
  assert.deepEqual(rules.canCheckRevision('APPROVED'), { ok: true });
  assert.equal(rules.canCheckRevision('REJECTED').reason, 'Revision checks are locked once the proposal is closed');
  assert.equal(rules.canCheckRevision('FORWARDED_TO_REO').reason, 'Revision checks are locked once the proposal is closed');
});

test('canForwardToReo evaluates the five gateway items', () => {
  const seat = (recommendation, files = true) => ({ assessmentFileUrl: files ? 'https://x/a.pdf' : null, actionSheetUrl: files ? 'https://x/s.pdf' : null, submissions: [{ round: 1, recommendation: 'MAJOR_MODIFICATIONS' }, { round: 2, recommendation }] });
  const ready = rules.canForwardToReo({ status: 'APPROVED', currentRound: 2, reviews: [seat('APPROVAL'), seat('APPROVAL'), seat('APPROVAL')], revisions: [{ checkedAt: '2026-10-12T00:00:00Z' }], hasClearance: true });
  assert.equal(ready.ok, true);
  assert.deepEqual(ready.items.map((i) => i.key), ['status', 'panel', 'files', 'revisions', 'certificate']);
  assert.deepEqual(ready.items.map((i) => i.label), [
    'Proposal approved by the technical review',
    'Three evaluators recommended Approval in the final round',
    'Every evaluator attached the assessment form and action sheet',
    'Every revision cross-checked against its action sheet',
    'Certificate of Technical Review approved',
  ]);

  const notApproved = rules.canForwardToReo({ status: 'UNDER_REVIEW', currentRound: 2, reviews: [seat('APPROVAL'), seat('APPROVAL'), seat('APPROVAL')], revisions: [], hasClearance: true });
  assert.equal(notApproved.ok, false);
  assert.equal(notApproved.items[0].ok, false);

  const splitPanel = rules.canForwardToReo({ status: 'APPROVED', currentRound: 2, reviews: [seat('APPROVAL'), seat('MINOR_MODIFICATIONS'), seat('APPROVAL')], revisions: [], hasClearance: true });
  assert.equal(splitPanel.items[1].ok, false);
  assert.equal(splitPanel.items[1].detail, '2 of 3 approvals in round 2');

  const missingFile = rules.canForwardToReo({ status: 'APPROVED', currentRound: 2, reviews: [seat('APPROVAL'), seat('APPROVAL', false), seat('APPROVAL')], revisions: [], hasClearance: true });
  assert.equal(missingFile.items[2].ok, false);
  assert.equal(missingFile.items[2].detail, '2 of 3 evaluators with both files');

  const unchecked = rules.canForwardToReo({ status: 'APPROVED', currentRound: 3, reviews: [seat('APPROVAL'), seat('APPROVAL'), seat('APPROVAL')].map((s) => ({ ...s, submissions: [{ round: 3, recommendation: 'APPROVAL' }] })), revisions: [{ checkedAt: '2026-10-12T00:00:00Z' }, { checkedAt: null }], hasClearance: true });
  assert.equal(unchecked.ok, false);
  assert.equal(unchecked.items[3].ok, false);
  assert.equal(unchecked.items[3].detail, '1 of 2 revisions not yet cross-checked');

  const roundOne = rules.canForwardToReo({ status: 'APPROVED', currentRound: 1, reviews: [seat('APPROVAL'), seat('APPROVAL'), seat('APPROVAL')].map((s) => ({ ...s, submissions: [{ round: 1, recommendation: 'APPROVAL' }] })), revisions: [], hasClearance: false });
  assert.equal(roundOne.items[3].ok, true);
  assert.equal(roundOne.items[3].detail, 'No revisions were requested');
  assert.equal(roundOne.items[4].ok, false);
  assert.equal(roundOne.items[4].detail, 'Proponent uploads the issued certificate; check it in Document checks');
  assert.equal(roundOne.ok, false);

  const forwarded = rules.canForwardToReo({ status: 'FORWARDED_TO_REO', currentRound: 2, reviews: [seat('APPROVAL'), seat('APPROVAL'), seat('APPROVAL')], revisions: [{ checkedAt: 'x' }], hasClearance: true });
  assert.equal(forwarded.items[0].ok, true);
  assert.equal(forwarded.items[0].detail, 'Already forwarded');
  assert.equal(forwarded.ok, false, 'cannot forward twice');

  const twoSeats = rules.canForwardToReo({ status: 'APPROVED', currentRound: 1, reviews: [seat('APPROVAL'), seat('APPROVAL')].map((s) => ({ ...s, submissions: [{ round: 1, recommendation: 'APPROVAL' }] })), revisions: [], hasClearance: true });
  assert.equal(twoSeats.items[1].ok, false, 'a panel of two never passes');
});

// ---- Flow 7.1 invitation response, 7.3 Action Sheet, 7.4–7.5 clarifications ----

test('canRespondToInvitation', () => {
  assert.equal(rules.canRespondToInvitation({ proposalStatus: 'UNDER_REVIEW', acceptedAt: null, submissionCount: 0 }).ok, true);
  assert.equal(rules.canRespondToInvitation({ proposalStatus: 'PENDING_ASSIGNMENT', acceptedAt: null, submissionCount: 0 }).ok, true);
  assert.equal(rules.canRespondToInvitation({ proposalStatus: 'UNDER_REVIEW', acceptedAt: '2026-10-15T00:00:00Z', submissionCount: 0 }).ok, false);
  assert.equal(rules.canRespondToInvitation({ proposalStatus: 'UNDER_REVIEW', acceptedAt: null, submissionCount: 1 }).ok, false);
  assert.equal(rules.canRespondToInvitation({ proposalStatus: 'APPROVED', acceptedAt: null, submissionCount: 0 }).ok, false);
});
test('canSubmitReview requires acceptance', () => {
  assert.equal(rules.canSubmitReview({ proposalStatus: 'UNDER_REVIEW', hasSubmissionThisRound: false, accepted: false }).ok, false);
  assert.match(rules.canSubmitReview({ proposalStatus: 'UNDER_REVIEW', hasSubmissionThisRound: false, accepted: false }).reason, /accept/i);
  assert.equal(rules.canSubmitReview({ proposalStatus: 'UNDER_REVIEW', hasSubmissionThisRound: false, accepted: true, ndaVerified: true }).ok, true);
});
test('canAssignEvaluator refuses an evaluator who declined', () => {
  const base = { proposal: { status: 'PENDING_ASSIGNMENT', proponentId: 'p', proponentDepartmentId: 1, manuscriptSubmitted: true }, reviews: [], candidate: { id: 'e', role: 'EVALUATOR', departmentId: 2 } };
  assert.equal(rules.canAssignEvaluator({ ...base, declinedEvaluatorIds: ['e'] }).ok, false);
  assert.equal(rules.canAssignEvaluator({ ...base, declinedEvaluatorIds: ['x'] }).ok, true);
  assert.equal(rules.canAssignEvaluator(base).ok, true); // param optional
});
test('canBuildActionSheet / canPostClarification only on the open revision round', () => {
  for (const fn of [rules.canBuildActionSheet, rules.canPostClarification]) {
    assert.equal(fn({ status: 'REVISION_REQUESTED', round: 2, currentRound: 2 }).ok, true);
    assert.equal(fn({ status: 'REVISION_REQUESTED', round: 1, currentRound: 2 }).ok, false);
    assert.equal(fn({ status: 'UNDER_REVIEW', round: 2, currentRound: 2 }).ok, false);
    assert.equal(fn({ status: 'APPROVED', round: 1, currentRound: 1 }).ok, false);
  }
});
test('buildActionSheetSeed consolidates per point with blind labels', () => {
  const seed = rules.buildActionSheetSeed([
    { blindLabel: 'Evaluator A', remarks: 'Solid.', checklist: { objectives: { present: 'YES', pageRef: 'p. 2', comment: 'Tighten objective 3' }, duration: { present: 'NA', pageRef: '', comment: '' } } },
    { blindLabel: 'Evaluator B', remarks: 'Needs work.', checklist: { objectives: { present: 'YES', pageRef: 'p. 2', comment: '' } } },
    { blindLabel: 'Evaluator C', remarks: 'Fine.', checklist: {} },
  ]);
  assert.equal(seed.points.objectives, 'Evaluator A (p. 2): Tighten objective 3');
  assert.equal(seed.points.duration, 'Evaluator A: marked N/A');
  assert.equal(seed.points.availability, '');
  assert.equal(Object.keys(seed.points).length, rules.ASSESSMENT_POINTS.length);
  assert.equal(seed.otherComments, 'Evaluator A: Solid.\n\nEvaluator B: Needs work.\n\nEvaluator C: Fine.');
});
test('buildActionSheetSeed tolerates empty and malformed checklists', () => {
  const seed = rules.buildActionSheetSeed([{ blindLabel: 'Evaluator A', remarks: '', checklist: {} }, { blindLabel: 'Evaluator B', remarks: 'x', checklist: null }]);
  assert.ok(Object.values(seed.points).every((v) => v === ''));
});
test('validateActionSheetInput', () => {
  assert.equal(rules.validateActionSheetInput({ points: {}, otherComments: '' }).ok, false);
  assert.equal(rules.validateActionSheetInput({ points: { objectives: ' ok ' , bogus: 'x' }, otherComments: '' }).ok, true);
  assert.deepEqual(rules.validateActionSheetInput({ points: { objectives: ' ok ', bogus: 'x' }, otherComments: '' }).value.points.objectives, 'ok');
  assert.equal('bogus' in rules.validateActionSheetInput({ points: { objectives: 'ok', bogus: 'x' }, otherComments: '' }).value.points, false);
  assert.equal(rules.validateActionSheetInput({ points: { objectives: 'x'.repeat(7000) }, otherComments: '' }).ok, true);
  assert.equal(rules.validateActionSheetInput({ points: { objectives: 'x'.repeat(7001) }, otherComments: '' }).ok, false);
  assert.equal(rules.validateActionSheetInput({ points: {}, otherComments: 'x'.repeat(5001) }).ok, false);
});
test('validateDeclineInput and validateClarificationBody', () => {
  assert.equal(rules.validateDeclineInput({ reason: 'CONFLICT_OF_INTEREST', note: '' }).ok, true);
  assert.equal(rules.validateDeclineInput({ reason: 'NOPE', note: '' }).ok, false);
  assert.equal(rules.validateDeclineInput({ reason: 'OTHER', note: 'x'.repeat(2001) }).ok, false);
  assert.equal(rules.validateClarificationBody('   ').ok, false);
  assert.equal(rules.validateClarificationBody('x'.repeat(2001)).ok, false);
  assert.equal(rules.validateClarificationBody(' hi ').value, 'hi');
});
test('countAwaitingReply', () => {
  const m = (round, authorRole, t) => ({ round, authorRole, createdAt: t });
  assert.equal(rules.countAwaitingReply([m(2, 'PROPONENT', '2026-01-01T00:00:00Z'), m(2, 'RPDU', '2026-01-02T00:00:00Z'), m(2, 'PROPONENT', '2026-01-03T00:00:00Z'), m(1, 'PROPONENT', '2026-01-04T00:00:00Z')], 2), 1);
  assert.equal(rules.countAwaitingReply([], 1), 0);
  assert.equal(rules.countAwaitingReply([m(1, 'PROPONENT', '2026-01-01T00:00:00Z'), m(1, 'PROPONENT', '2026-01-02T00:00:00Z')], 1), 2);
});

test('parseRound accepts positive integers up to six digits and rejects everything else', () => {
  assert.equal(rules.parseRound('1'), 1);
  assert.equal(rules.parseRound(2), 2);
  assert.equal(rules.parseRound('999999'), 999999);
  for (const bad of [undefined, null, '', '0', '-1', '1.5', 'abc', '01', '1000000', ' 1']) assert.equal(rules.parseRound(bad), null, String(bad));
});

test('ndaStateFor derives the five NDA states', () => {
  assert.equal(rules.ndaStateFor({ acceptedAt: null, ndaFileUrl: null, ndaCheckOutcome: null }), 'NOT_REQUIRED');
  assert.equal(rules.ndaStateFor({ acceptedAt: 't', ndaFileUrl: null, ndaCheckOutcome: null }), 'REQUIRED');
  assert.equal(rules.ndaStateFor({ acceptedAt: 't', ndaFileUrl: 'https://x/nda.pdf', ndaCheckOutcome: null }), 'PENDING_CHECK');
  assert.equal(rules.ndaStateFor({ acceptedAt: 't', ndaFileUrl: 'https://x/nda.pdf', ndaCheckOutcome: 'REJECTED' }), 'REJECTED');
  assert.equal(rules.ndaStateFor({ acceptedAt: 't', ndaFileUrl: 'https://x/nda.pdf', ndaCheckOutcome: 'VERIFIED' }), 'VERIFIED');
  assert.equal(rules.ndaStateFor({ acceptedAt: 't', ndaFileUrl: rules.NDA_WAIVED_SENTINEL, ndaCheckOutcome: 'VERIFIED' }), 'VERIFIED');
});

test('canUploadNda needs an accepted, open seat that is not yet verified', () => {
  assert.deepEqual(rules.canUploadNda({ proposalStatus: 'UNDER_REVIEW', acceptedAt: 't', ndaState: 'REQUIRED' }), { ok: true });
  assert.equal(rules.canUploadNda({ proposalStatus: 'UNDER_REVIEW', acceptedAt: 't', ndaState: 'PENDING_CHECK' }).ok, true);
  assert.equal(rules.canUploadNda({ proposalStatus: 'UNDER_REVIEW', acceptedAt: 't', ndaState: 'REJECTED' }).ok, true);
  assert.equal(rules.canUploadNda({ proposalStatus: 'APPROVED', acceptedAt: 't', ndaState: 'REQUIRED' }).reason, 'The review is closed');
  assert.equal(rules.canUploadNda({ proposalStatus: 'UNDER_REVIEW', acceptedAt: null, ndaState: 'NOT_REQUIRED' }).reason, 'Accept the invitation before uploading the NDA');
  assert.equal(rules.canUploadNda({ proposalStatus: 'UNDER_REVIEW', acceptedAt: 't', ndaState: 'VERIFIED' }).reason, 'The NDA was already verified');
});

test('canCheckNda only while a scan awaits checking on an open proposal', () => {
  assert.deepEqual(rules.canCheckNda({ proposalStatus: 'PENDING_ASSIGNMENT', ndaState: 'PENDING_CHECK' }), { ok: true });
  assert.equal(rules.canCheckNda({ proposalStatus: 'REJECTED', ndaState: 'PENDING_CHECK' }).reason, 'The review is closed');
  assert.equal(rules.canCheckNda({ proposalStatus: 'UNDER_REVIEW', ndaState: 'REQUIRED' }).reason, 'No NDA has been uploaded for this seat');
  assert.equal(rules.canCheckNda({ proposalStatus: 'UNDER_REVIEW', ndaState: 'REJECTED' }).reason, 'The evaluator must re-upload the NDA before it can be checked again');
  assert.equal(rules.canCheckNda({ proposalStatus: 'UNDER_REVIEW', ndaState: 'VERIFIED' }).reason, 'The NDA was already verified');
});

test('canViewManuscript requires acceptance and a verified NDA', () => {
  assert.equal(rules.canViewManuscript({ acceptedAt: 't', ndaState: 'VERIFIED' }), true);
  for (const ndaState of ['NOT_REQUIRED', 'REQUIRED', 'PENDING_CHECK', 'REJECTED']) assert.equal(rules.canViewManuscript({ acceptedAt: 't', ndaState }), false, ndaState);
  assert.equal(rules.canViewManuscript({ acceptedAt: null, ndaState: 'VERIFIED' }), false);
});

test('validateNdaCheckInput requires a note on rejection and caps length', () => {
  assert.deepEqual(rules.validateNdaCheckInput({ outcome: 'VERIFIED' }), { ok: true, value: { outcome: 'VERIFIED', note: '' } });
  assert.deepEqual(rules.validateNdaCheckInput({ outcome: 'REJECTED', note: '  Signature missing. ' }), { ok: true, value: { outcome: 'REJECTED', note: 'Signature missing.' } });
  assert.deepEqual(rules.validateNdaCheckInput({ outcome: 'REJECTED', note: '' }).errors, ['Give the evaluator a reason for the rejection']);
  assert.deepEqual(rules.validateNdaCheckInput({ outcome: 'MAYBE' }).errors, ['Outcome must be VERIFIED or REJECTED']);
  assert.deepEqual(rules.validateNdaCheckInput({ outcome: 'VERIFIED', note: 'x'.repeat(2001) }).errors, ['Note must be at most 2,000 characters']);
});

test('canSubmitReview refuses without a verified NDA', () => {
  assert.equal(rules.canSubmitReview({ proposalStatus: 'UNDER_REVIEW', hasSubmissionThisRound: false, accepted: true, ndaVerified: false }).reason, 'Your NDA must be verified by RPDU before you can evaluate');
  assert.deepEqual(rules.canSubmitReview({ proposalStatus: 'UNDER_REVIEW', hasSubmissionThisRound: false, accepted: true, ndaVerified: true }), { ok: true });
});

test('AWAITING_SUMMARY sits between review and the outcome', () => {
  assert.equal(rules.canTransition('UNDER_REVIEW', 'AWAITING_SUMMARY'), true);
  assert.equal(rules.canTransition('UNDER_REVIEW', 'APPROVED'), false);
  assert.equal(rules.canTransition('UNDER_REVIEW', 'REVISION_REQUESTED'), false);
  for (const next of ['REVISION_REQUESTED', 'APPROVED', 'REJECTED']) assert.equal(rules.canTransition('AWAITING_SUMMARY', next), true, next);
  assert.equal(rules.canTransition('AWAITING_SUMMARY', 'UNDER_REVIEW'), false);
  assert.equal(rules.canTransition('AWAITING_SUMMARY', 'PENDING_ASSIGNMENT'), false);
  assert.equal(rules.isClosed('AWAITING_SUMMARY'), false);
  assert.equal(rules.isRoundClosed('AWAITING_SUMMARY', 1, 1), false);
  assert.equal(rules.isTerminal('AWAITING_SUMMARY'), false);
});

test('canSaveSummary / canPublishSummary gate on status, round, publication and completeness', () => {
  const facts = { status: 'AWAITING_SUMMARY', round: 2, currentRound: 2, published: false };
  assert.deepEqual(rules.canSaveSummary(facts), { ok: true });
  assert.equal(rules.canSaveSummary({ ...facts, status: 'UNDER_REVIEW' }).reason, 'The summary can be compiled only while the round awaits its summary');
  assert.equal(rules.canSaveSummary({ ...facts, round: 1 }).reason, 'Only the current round can be summarised');
  assert.equal(rules.canSaveSummary({ ...facts, published: true }).reason, 'This summary was already published');
  assert.deepEqual(rules.canPublishSummary({ ...facts, recommendations: ['APPROVAL', 'APPROVAL', 'MINOR_MODIFICATIONS'] }), { ok: true });
  assert.equal(rules.canPublishSummary({ ...facts, recommendations: ['APPROVAL', 'APPROVAL'] }).reason, 'All three evaluations are required before publishing');
});

test('validateSummaryInput trims, caps and requires the cover note only on publish', () => {
  const ok = rules.validateSummaryInput({ points: { objectives: ' Clear. ' }, remarks: ' Fine ', coverNote: '' });
  assert.deepEqual(ok.value, { points: { objectives: 'Clear.' }, remarks: 'Fine', coverNote: '' });
  assert.deepEqual(rules.validateSummaryInput({ points: {}, remarks: '', coverNote: '' }, { forPublish: true }).errors, ['Write a cover note for the proponent before publishing']);
  assert.deepEqual(rules.validateSummaryInput({ points: {}, remarks: 'x'.repeat(5001), coverNote: 'x'.repeat(2001) }).errors, ['Overall remarks must be at most 5,000 characters', 'Cover note must be at most 2,000 characters']);
  assert.equal(rules.validateSummaryInput({ points: { bogus: 'x' } }).ok, false, 'unknown point id rejected like the action sheet');
});

test('buildSummarySeed reuses the action sheet seed', () => {
  const evaluations = [{ blindLabel: 'Evaluator A', checklist: { objectives: { present: 'YES', pageRef: 'p. 2', comment: 'Tighten.' } }, remarks: 'Solid.' }];
  const seed = rules.buildSummarySeed(evaluations);
  assert.equal(seed.points.objectives, rules.buildActionSheetSeed(evaluations).points.objectives);
  assert.equal(seed.remarks, rules.buildActionSheetSeed(evaluations).otherComments);
});

test('canSetProjectPeriod opens after the technical review and locks once the contract is notarized', () => {
  const STATUS_REASON = 'The project period is set after the technical review';
  const LOCK_REASON = 'The contract is notarized; the project period is locked';
  for (const status of ['APPROVED', 'FORWARDED_TO_REO']) {
    assert.deepEqual(rules.canSetProjectPeriod({ status, hasPeriod: false, contractNotarized: true }), { ok: true });
    assert.deepEqual(rules.canSetProjectPeriod({ status, hasPeriod: true, contractNotarized: false }), { ok: true });
    assert.deepEqual(rules.canSetProjectPeriod({ status, hasPeriod: false, contractNotarized: false }), { ok: true });
    assert.deepEqual(rules.canSetProjectPeriod({ status, hasPeriod: true, contractNotarized: true }), { ok: false, reason: LOCK_REASON });
  }
  for (const status of ['UNDER_REVIEW', 'AWAITING_SUMMARY', 'REJECTED']) {
    assert.deepEqual(rules.canSetProjectPeriod({ status, hasPeriod: false, contractNotarized: false }), { ok: false, reason: STATUS_REASON });
  }
});

test('validateProjectPeriodInput normalises months and computes the end date', () => {
  const DATE_ERROR = 'Start date must be a valid date (YYYY-MM-DD)';
  const MONTHS_ERROR = 'Duration must be a whole number of months between 1 and 60';
  assert.deepEqual(rules.validateProjectPeriodInput({ startDate: '2027-01-05', durationMonths: '12' }), { ok: true, value: { startDate: '2027-01-05', durationMonths: 12, endDate: '2028-01-04' } });
  assert.deepEqual(rules.validateProjectPeriodInput({ startDate: '2027-01-31', durationMonths: 1 }), { ok: true, value: { startDate: '2027-01-31', durationMonths: 1, endDate: '2027-02-27' } });
  assert.deepEqual(rules.validateProjectPeriodInput({ startDate: 'bad', durationMonths: 12 }), { ok: false, errors: [DATE_ERROR] });
  for (const durationMonths of [0, 61, '1.5', 1.5, '', 'abc', null, undefined, '0', '61']) {
    assert.deepEqual(rules.validateProjectPeriodInput({ startDate: '2027-01-05', durationMonths }), { ok: false, errors: [MONTHS_ERROR] }, String(durationMonths));
  }
  assert.deepEqual(rules.validateProjectPeriodInput({ startDate: 'bad', durationMonths: 0 }), { ok: false, errors: [DATE_ERROR, MONTHS_ERROR] });
  assert.deepEqual(rules.validateProjectPeriodInput(), { ok: false, errors: [DATE_ERROR, MONTHS_ERROR] });
});

test('hasProjectPeriod is true when implementation_start is set', () => {
  assert.equal(rules.hasProjectPeriod({ implementation_start: '2027-01-05' }), true);
  assert.equal(rules.hasProjectPeriod({ implementation_start: null }), false);
  assert.equal(rules.hasProjectPeriod({}), false);
  assert.equal(rules.hasProjectPeriod(null), false);
});
