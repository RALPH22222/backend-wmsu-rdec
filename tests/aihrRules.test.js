const { test } = require('node:test');
const assert = require('node:assert/strict');
const rules = require('../src/services/aihrRules');

test('stageFor derives the AIHR stage from screening, verdict, outcome and submission', () => {
  const s = (over) => rules.stageFor({ screeningDecision: 'PASS', verdict: null, outcome: null, detailedSubmitted: false, ...over });
  assert.equal(rules.stageFor({ screeningDecision: 'FAIL', verdict: 'PASS', outcome: null, detailedSubmitted: false }), null, 'only PASS-screened concepts have a stage');
  assert.equal(rules.stageFor({ screeningDecision: null, verdict: null, outcome: null, detailedSubmitted: false }), null);
  assert.equal(s({}), 'AWAITING_AIHR');
  assert.equal(s({ verdict: 'FAIL' }), 'AIHR_FAILED');
  assert.equal(s({ verdict: 'CONDITIONALLY_APPROVED' }), 'QUEUED_FOR_EN_BANC');
  assert.equal(s({ verdict: 'CONDITIONALLY_APPROVED', outcome: 'NOT_APPROVED' }), 'NOT_APPROVED');
  assert.equal(s({ verdict: 'CONDITIONALLY_APPROVED', outcome: 'APPROVED_FOR_IMPLEMENTATION' }), 'CLEARED');
  assert.equal(s({ verdict: 'PASS' }), 'CLEARED');
  assert.equal(s({ verdict: 'PASS', detailedSubmitted: true }), 'DETAILED_SUBMITTED');
  assert.equal(s({ detailedSubmitted: true }), 'DETAILED_SUBMITTED', 'a submitted detailed proposal wins over a missing verdict');
  assert.equal(s({ verdict: 'FAIL', detailedSubmitted: true }), 'DETAILED_SUBMITTED');
  assert.equal(s({ verdict: 'CONDITIONALLY_APPROVED', detailedSubmitted: true }), 'DETAILED_SUBMITTED');
  assert.equal(rules.isClearedForDetailedSubmission({ screeningDecision: 'PASS', verdict: null, outcome: null, detailedSubmitted: true }), true);
  assert.equal(rules.isClearedForDetailedSubmission({ screeningDecision: 'PASS', verdict: 'PASS', outcome: null, detailedSubmitted: false }), true);
  assert.equal(rules.isClearedForDetailedSubmission({ screeningDecision: 'PASS', verdict: 'CONDITIONALLY_APPROVED', outcome: null, detailedSubmitted: false }), false);
  assert.equal(rules.isClearedForDetailedSubmission({ screeningDecision: 'PASS', verdict: null, outcome: null, detailedSubmitted: false }), false);
  assert.equal(rules.isClearedForDetailedSubmission({ screeningDecision: 'FAIL', verdict: 'PASS', outcome: null, detailedSubmitted: false }), false);
});

test('canLogVerdict and canDeliberate refuse with the documented reasons in order', () => {
  assert.deepEqual(rules.canLogVerdict({ screeningDecision: 'PASS', hasDecision: false, detailedSubmitted: false }), { ok: true });
  assert.equal(rules.canLogVerdict({ screeningDecision: 'FAIL', hasDecision: false, detailedSubmitted: false }).reason, 'Only concepts that passed preliminary screening can be logged');
  assert.equal(rules.canLogVerdict({ screeningDecision: 'PASS', hasDecision: true, detailedSubmitted: true }).reason, 'The detailed proposal has already been submitted');
  assert.equal(rules.canLogVerdict({ screeningDecision: 'PASS', hasDecision: true, detailedSubmitted: false }).reason, 'Withdraw the en banc decision before changing the verdict');
  assert.deepEqual(rules.canDeliberate({ verdict: 'CONDITIONALLY_APPROVED', detailedSubmitted: false }), { ok: true });
  assert.equal(rules.canDeliberate({ verdict: 'PASS', detailedSubmitted: false }).reason, 'Only conditionally approved proposals go to en banc deliberation');
  assert.equal(rules.canDeliberate({ verdict: null, detailedSubmitted: false }).reason, 'Only conditionally approved proposals go to en banc deliberation');
  assert.equal(rules.canDeliberate({ verdict: 'CONDITIONALLY_APPROVED', detailedSubmitted: true }).reason, 'The detailed proposal has already been submitted');
});

test('validateVerdictInput returns every error in order, parses the score, and warns around 70 points', () => {
  const good = rules.validateVerdictInput({ verdict: 'PASS', score: '82.5', presentedOn: '2026-10-20', remarks: 'Strong presentation.', hasFile: true });
  assert.deepEqual(good, { ok: true, errors: [], warning: null, score: 82.5 });
  assert.deepEqual(rules.validateVerdictInput({ verdict: 'PASS', score: '', presentedOn: '', remarks: '', hasFile: true }).score, null, 'empty score is null');
  const bad = rules.validateVerdictInput({ verdict: 'MAYBE', score: '101', presentedOn: '20/10/2026', remarks: 'x'.repeat(5001), hasFile: false });
  assert.deepEqual(bad.errors, [
    'Choose an AIHR verdict',
    'Score must be a number from 0 to 100',
    'Presentation date must be a valid date (YYYY-MM-DD)',
    'Remarks must be at most 5000 characters',
    'Attach the AIHR result summary (WMSU-RPDU-FR-003.00)',
  ]);
  assert.equal(bad.ok, false);
  assert.equal(rules.validateVerdictInput({ verdict: 'PASS', score: 'abc', presentedOn: null, remarks: null, hasFile: true }).errors[0], 'Score must be a number from 0 to 100');
  assert.equal(rules.validateVerdictInput({ verdict: 'PASS', score: '-1', presentedOn: null, remarks: null, hasFile: true }).errors[0], 'Score must be a number from 0 to 100');
  assert.equal(rules.validateVerdictInput({ verdict: 'PASS', score: '2026-13-45', presentedOn: '2026-13-45', remarks: '', hasFile: true }).errors.includes('Presentation date must be a valid date (YYYY-MM-DD)'), true);
  assert.equal(rules.validateVerdictInput({ verdict: 'CONDITIONALLY_APPROVED', score: '65', presentedOn: null, remarks: '', hasFile: true }).warning, 'Score is below the 70-point qualifying mark of WMSU-RPDU-GU-001.00');
  assert.equal(rules.validateVerdictInput({ verdict: 'FAIL', score: '70', presentedOn: null, remarks: '', hasFile: true }).warning, 'Score meets the 70-point qualifying mark but the verdict is Fail');
  assert.equal(rules.validateVerdictInput({ verdict: 'FAIL', score: '40', presentedOn: null, remarks: '', hasFile: true }).warning, null);
  assert.equal(rules.validateVerdictInput({ verdict: 'PASS', score: '', presentedOn: null, remarks: '', hasFile: true }).warning, null, 'no score, no warning');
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
  assert.deepEqual(rules.VERDICTS, ['PASS', 'CONDITIONALLY_APPROVED', 'FAIL']);
  assert.deepEqual(rules.OUTCOMES, ['APPROVED_FOR_IMPLEMENTATION', 'NOT_APPROVED']);
  assert.deepEqual(Object.keys(rules.STAGES), ['AWAITING_AIHR', 'AIHR_FAILED', 'QUEUED_FOR_EN_BANC', 'NOT_APPROVED', 'CLEARED', 'DETAILED_SUBMITTED']);
  assert.equal(rules.QUALIFYING_SCORE, 70);
});
