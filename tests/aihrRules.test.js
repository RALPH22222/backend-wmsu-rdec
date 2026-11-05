const { test } = require('node:test');
const assert = require('node:assert/strict');
const rules = require('../src/services/aihrRules');
const invitation = { event_date: '2020-01-01', recipients: [{ status: 'sent', sentAt: '2019-12-01T00:00:00Z', messageId: 'message' }] };

test('manual 3.4 collects detailed proposals before AIHR, then gates technical review', () => {
  const facts = { screeningDecision: 'PASS', verdict: null, outcome: null, detailedSubmitted: false };
  assert.equal(rules.stageFor(facts), 'AWAITING_DETAILED');
  assert.equal(rules.isClearedForDetailedSubmission(facts), true);
  assert.equal(rules.isClearedForTechnicalReview(facts), false);
  assert.equal(rules.canLogVerdict(facts).ok, false);
  const received = { ...facts, detailedSubmitted: true, invitation };
  assert.equal(rules.stageFor(received), 'AWAITING_AIHR');
  assert.equal(rules.canLogVerdict(received).ok, true);
  const conditional = { ...received, verdict: 'CONDITIONALLY_APPROVED' };
  assert.equal(rules.stageFor(conditional), 'QUEUED_FOR_EN_BANC');
  assert.equal(rules.canDeliberate(conditional).ok, true);
  assert.equal(rules.isClearedForTechnicalReview(conditional), false);
  const institutional = { ...conditional, fundingClassification: 'INSTITUTIONAL', outcome: 'APPROVED_FOR_IMPLEMENTATION' };
  for (const cleared of [{ ...received, verdict: 'PASS' }, institutional]) {
    assert.equal(rules.stageFor(cleared), 'CLEARED');
    assert.equal(rules.isClearedForTechnicalReview(cleared), true);
    assert.equal(rules.stageFor({ ...cleared, technicalStarted: true }), 'DETAILED_SUBMITTED');
  }
  assert.equal(rules.stageFor({ ...received, verdict: 'FAIL' }), 'AIHR_FAILED');
  assert.equal(rules.stageFor({ ...conditional, fundingClassification: 'OUTSOURCE' }), 'OUTSOURCED');
  assert.equal(rules.canDeliberate({ ...conditional, fundingClassification: 'OUTSOURCE' }).ok, false);
  assert.equal(rules.isClearedForTechnicalReview({ ...conditional, fundingClassification: 'OUTSOURCE' }), false);
  assert.equal(rules.stageFor({ ...conditional, outcome: 'NOT_APPROVED' }), 'NOT_APPROVED');
  assert.equal(rules.isClearedForDetailedSubmission({ ...facts, verdict: 'FAIL' }), false);
  assert.equal(rules.isClearedForDetailedSubmission({ ...facts, outcome: 'NOT_APPROVED' }), false);
  assert.equal(rules.stageFor({ ...facts, screeningDecision: 'FAIL' }), null);
  assert.equal(rules.isClearedForDetailedSubmission({ ...facts, screeningDecision: 'FAIL' }), false);
  assert.equal(rules.isClearedForTechnicalReview({ ...facts, screeningDecision: 'FAIL', verdict: 'PASS' }), false);
});

test('AIHR edits are locked by technical work or an en banc decision, not by detailed upload', () => {
  const facts = { screeningDecision: 'PASS', detailedSubmitted: true, hasDecision: false, verdict: 'CONDITIONALLY_APPROVED', invitation };
  assert.equal(rules.canLogVerdict(facts).ok, true);
  assert.equal(rules.canDeliberate(facts).ok, true);
  assert.equal(rules.canLogVerdict({ ...facts, technicalStarted: true }).ok, false);
  assert.equal(rules.canDeliberate({ ...facts, technicalStarted: true }).ok, false);
  assert.equal(rules.canLogVerdict({ ...facts, hasDecision: true }).ok, false);
  assert.equal(rules.canLogVerdict({ ...facts, screeningDecision: 'FAIL' }).ok, false);
  assert.equal(rules.canDeliberate({ ...facts, verdict: 'PASS' }).ok, false);
  assert.equal(rules.canDeliberate({ ...facts, detailedSubmitted: false }).ok, false);
});

test('validateVerdictInput returns every error in order, parses the score, and warns around 70 points', () => {
  const good = rules.validateVerdictInput({ verdict: 'CONDITIONALLY_APPROVED', fundingClassification: 'INSTITUTIONAL', score: '82.5', presentedOn: '2026-10-20', remarks: 'Strong presentation.', hasFile: true });
  assert.deepEqual(good, { ok: true, errors: [], warning: null, score: 82.5 });
  assert.deepEqual(rules.validateVerdictInput({ verdict: 'CONDITIONALLY_APPROVED', fundingClassification: 'INSTITUTIONAL', score: '', presentedOn: '', remarks: '', hasFile: true }).score, null, 'empty score is null');
  const bad = rules.validateVerdictInput({ verdict: 'MAYBE', score: '101', presentedOn: '20/10/2026', remarks: 'x'.repeat(5001), hasFile: false });
  assert.deepEqual(bad.errors, [
    'Choose an AIHR verdict',
    'Score must be a number from 0 to 100',
    'Presentation date must be a valid date (YYYY-MM-DD)',
    'Remarks must be at most 5000 characters',
    'Attach the AIHR result summary (WMSU-RPDU-FR-003.00)',
  ]);
  assert.equal(bad.ok, false);
  assert.equal(rules.validateVerdictInput({ verdict: 'CONDITIONALLY_APPROVED', fundingClassification: 'INSTITUTIONAL', score: 'abc', presentedOn: null, remarks: null, hasFile: true }).errors[0], 'Score must be a number from 0 to 100');
  assert.equal(rules.validateVerdictInput({ verdict: 'CONDITIONALLY_APPROVED', fundingClassification: 'INSTITUTIONAL', score: '-1', presentedOn: null, remarks: null, hasFile: true }).errors[0], 'Score must be a number from 0 to 100');
  assert.equal(rules.validateVerdictInput({ verdict: 'CONDITIONALLY_APPROVED', fundingClassification: 'INSTITUTIONAL', score: '2026-13-45', presentedOn: '2026-13-45', remarks: '', hasFile: true }).errors.includes('Presentation date must be a valid date (YYYY-MM-DD)'), true);
  assert.equal(rules.validateVerdictInput({ verdict: 'CONDITIONALLY_APPROVED', fundingClassification: 'OUTSOURCE', score: '65', presentedOn: null, remarks: '', hasFile: true }).warning, 'Score is below the 70-point qualifying mark of WMSU-RPDU-GU-001.00');
  assert.equal(rules.validateVerdictInput({ verdict: 'FAIL', score: '70', presentedOn: null, remarks: '', hasFile: true }).warning, 'Score meets the 70-point qualifying mark but the verdict is Fail');
  assert.equal(rules.validateVerdictInput({ verdict: 'FAIL', score: '40', presentedOn: null, remarks: '', hasFile: true }).warning, null);
  assert.equal(rules.validateVerdictInput({ verdict: 'CONDITIONALLY_APPROVED', fundingClassification: null, score: '', presentedOn: null, remarks: '', hasFile: true }).errors.includes('Choose Institutional or Outsource for a conditionally approved proposal'), true);
  assert.equal(rules.validateVerdictInput({ verdict: 'FAIL', fundingClassification: 'OUTSOURCE', score: '', presentedOn: null, remarks: '', hasFile: true }).errors.includes('Failed proposals cannot have a funding classification'), true);
  assert.equal(rules.validateVerdictInput({ verdict: 'CONDITIONALLY_APPROVED', fundingClassification: 'INSTITUTIONAL', score: '', presentedOn: null, remarks: '', hasFile: true }).warning, null, 'no score, no warning');
});

test('validateDeliberationInput returns every error in order', () => {
  assert.deepEqual(rules.validateDeliberationInput({ outcome: 'NOT_APPROVED', note: 'Budget exceeds the ceiling.', deliberatedOn: '2026-11-03' }), { ok: true, errors: [] });
  assert.deepEqual(rules.validateDeliberationInput({ outcome: 'APPROVED_FOR_IMPLEMENTATION', note: '', deliberatedOn: '' }), { ok: true, errors: [] });
  assert.deepEqual(rules.validateDeliberationInput({ outcome: 'YES', note: 'y'.repeat(5001), deliberatedOn: 'soon' }).errors, [
    'Choose an en banc outcome',
    'Note must be at most 5000 characters',
    'Deliberation date must be a valid date (YYYY-MM-DD)',
  ]);
});

test('vocabulary constants', () => {
  assert.deepEqual(rules.VERDICTS, ['CONDITIONALLY_APPROVED', 'FAIL']);
  assert.deepEqual(rules.FUNDING_CLASSIFICATIONS, ['INSTITUTIONAL', 'OUTSOURCE']);
  assert.deepEqual(rules.OUTCOMES, ['APPROVED_FOR_IMPLEMENTATION', 'NOT_APPROVED']);
  assert.deepEqual(Object.keys(rules.STAGES), ['AWAITING_DETAILED', 'AWAITING_AIHR', 'AIHR_FAILED', 'OUTSOURCED', 'QUEUED_FOR_EN_BANC', 'NOT_APPROVED', 'CLEARED', 'DETAILED_SUBMITTED']);
  assert.equal(rules.QUALIFYING_SCORE, 70);
});
