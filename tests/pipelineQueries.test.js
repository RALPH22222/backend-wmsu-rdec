const { test } = require('node:test');
const assert = require('node:assert/strict');
const { toRpduProposal, toBlindReview, toProponentProposal, sortedReviews } = require('../src/services/pipelineQueries');

const person = (first, last, dept = 'CCS') => ({ id: `${first}-id`, first_name: first, middle_name: null, last_name: last, suffix: null, department_id: 1, departments: { name: dept } });
const submission = (round, recommendation, checklist = { objectives: { present: 'YES', pageRef: 'p. 2', comment: 'Clear.' } }) => ({ id: `s-${round}-${recommendation}`, round, checklist, remarks: 'Solid work overall, a few gaps.', recommendation, assessment_file_url: 'https://x/assess.pdf', action_sheet_url: 'https://x/sheet.pdf', submitted_at: '2026-10-10T00:00:00Z' });

const row = () => ({
  id: 'cf1090fd-2e6d-463d-97e7-0e2821f3ea67', concept_proposal_id: 'c-1', proponent_id: 'Ana-id',
  detailed_file_url: 'https://x/manuscript.pdf', submitted_at: '2026-10-08T13:23:33Z', updated_at: '2026-10-09T00:00:00Z',
  status: 'UNDER_REVIEW', current_round: 2,
  concept: { id: 'c-1', title: 'Smart Flood Monitoring', letters: [{ template_code: 'WMSU-RPDU-LET-003.00', reviewIds: ['r-b'] }] },
  proponent: person('Ana', 'Cruz', 'CCS'),
  reviews: [
    { id: 'r-b', evaluator_id: 'Ben-id', status: 'PENDING', assessment_file_url: null, action_sheet_url: null, created_at: '2026-10-09T00:00:02Z', updated_at: '2026-10-09T00:00:02Z', evaluator: person('Ben', 'Lim', 'CAS'), submissions: [submission(1, 'MAJOR_MODIFICATIONS')] },
    { id: 'r-a', evaluator_id: 'Amy-id', status: 'APPROVED', assessment_file_url: 'https://x/a.pdf', action_sheet_url: 'https://x/as.pdf', created_at: '2026-10-09T00:00:01Z', updated_at: '2026-10-10T00:00:00Z', evaluator: person('Amy', 'Tan', 'CCS'), submissions: [submission(1, 'APPROVAL'), submission(2, 'APPROVAL', null)] },
    { id: 'r-c', evaluator_id: 'Cid-id', status: 'PENDING', assessment_file_url: null, action_sheet_url: null, created_at: '2026-10-09T00:00:03Z', updated_at: '2026-10-09T00:00:03Z', evaluator: person('Cid', 'Reyes', 'CAS'), submissions: [submission(1, 'MAJOR_MODIFICATIONS')] },
  ],
  revisions: [{ id: 'v-1', revision_number: 1, revised_file_url: 'https://x/rev1.pdf', revision_history_file_url: 'https://x/hist1.pdf', proponent_notes: 'Addressed sampling.', submitted_at: '2026-10-09T12:00:00Z',
    action_sheet_file_url: 'https://x/sheet1.pdf', checked_by: 'Rp-id', checked_at: '2026-10-10T08:00:00Z', check_note: 'All points answered.',
    checker: { first_name: 'Rhea', middle_name: null, last_name: 'Po', suffix: null } }],
  clearance: [],
  history: [
    { id: 'h-1', status: 'PENDING_ASSIGNMENT', round: 1, note: 'Submitted', changed_by: 'Ana-id', changed_at: '2026-10-08T13:23:33Z', actor: { role: 'PROPONENT', first_name: 'Ana', last_name: 'Cruz' } },
    { id: 'h-2', status: 'UNDER_REVIEW', round: 1, note: 'Panel complete', changed_by: 'Rp-id', changed_at: '2026-10-09T00:00:03Z', actor: { role: 'RPDU', first_name: 'Rhea', last_name: 'Po' } },
  ],
});

test('sortedReviews orders by created_at then id and labels A/B/C', () => {
  const sorted = sortedReviews(row());
  assert.deepEqual(sorted.map((r) => r.id), ['r-a', 'r-b', 'r-c']);
  assert.deepEqual(sorted.map((r) => r.blindLabel), ['Evaluator A', 'Evaluator B', 'Evaluator C']);
});

test('toRpduProposal exposes names, panel, rounds and history', () => {
  const out = toRpduProposal(row());
  assert.equal(out.code, 'TR-2026-CF1090');
  assert.equal(out.title, 'Smart Flood Monitoring');
  assert.equal(out.proponent.name, 'Ana Cruz');
  assert.equal(out.panel[0].evaluatorName, 'Amy Tan');
  assert.equal(out.panel[0].blindLabel, 'Evaluator A');
  assert.equal(out.panel[0].canRemove, false, 'has submissions');
  assert.equal(out.panel[0].submissions.length, 2);
  assert.deepEqual(out.panel[0].submissions[0].checklist, { objectives: { present: 'YES', pageRef: 'p. 2', comment: 'Clear.' } });
  assert.deepEqual(out.panel[0].submissions[1].checklist, {}, 'a null checklist column becomes an empty object');
  assert.equal('totalScore' in out.panel[0].submissions[0], false);
  assert.equal('scores' in out.panel[0].submissions[0], false);
  assert.equal(out.revisions[0].notes, 'Addressed sampling.');
  assert.equal(out.history[1].changedBy, 'Rhea Po');
});

test('toBlindReview strips every identity field and marks canSubmit', () => {
  const out = toBlindReview(row(), 'r-b');
  assert.equal(out.id, 'r-b');
  assert.equal(out.blindLabel, 'Evaluator B');
  assert.equal(out.canSubmit, true, 'UNDER_REVIEW and no round-2 submission');
  assert.equal(toBlindReview(row(), 'r-a').canSubmit, false, 'already submitted round 2');
  const json = JSON.stringify(out);
  for (const banned of ['Ana', 'Cruz', 'proponent', 'concept', 'Amy', 'Cid', 'CCS', 'evaluator_id', 'changed_by', 'letters', 'LET-003', 'Rhea', 'checker']) {
    assert.equal(json.includes(banned), false, `blind review leaked "${banned}"`);
  }
  assert.equal(out.submissions.length, 1);
  assert.equal(out.revisions[0].revisionNumber, 1);
  assert.equal(out.history[0].status, 'PENDING_ASSIGNMENT');
});

test('toProponentProposal releases only closed rounds, labelled by seat', () => {
  const out = toProponentProposal(row());
  assert.equal(out.canUploadRevision, false);
  assert.equal(out.feedback.length, 1, 'round 1 is closed, round 2 is open');
  assert.equal(out.feedback[0].round, 1);
  assert.deepEqual(out.feedback[0].evaluations.map((e) => e.blindLabel), ['Evaluator A', 'Evaluator B', 'Evaluator C']);
  assert.deepEqual(out.feedback[0].evaluations.map((e) => e.recommendation), ['APPROVAL', 'MAJOR_MODIFICATIONS', 'MAJOR_MODIFICATIONS']);
  assert.deepEqual(out.feedback[0].evaluations[0].checklist, { objectives: { present: 'YES', pageRef: 'p. 2', comment: 'Clear.' } });
  assert.equal('totalScore' in out.feedback[0].evaluations[0], false);
  const json = JSON.stringify(out);
  for (const banned of ['Amy', 'Ben', 'Cid', 'Tan', 'evaluatorName', 'assessmentFileUrl', 'evaluator_id', 'letters', 'LET-003']) {
    assert.equal(json.includes(banned), false, `proponent view leaked "${banned}"`);
  }
  assert.equal(out.history[0].actorRole, 'You');
  assert.equal(out.history[1].actorRole, 'RPDU');
});

test('toProponentProposal releases the current round once it is closed', () => {
  const closed = { ...row(), status: 'REVISION_REQUESTED', current_round: 2 };
  assert.equal(toProponentProposal(closed).feedback.length, 2, 'rounds 1 and 2 are both closed now');
  assert.equal(toProponentProposal(closed).canUploadRevision, true);
});

test('toRpduProposal blocks removal once an invitation letter is issued', () => {
  const fixture = row();
  fixture.reviews = fixture.reviews.map((review) => (review.id === 'r-a' ? review : { ...review, submissions: [] }));
  const out = toRpduProposal(fixture);
  assert.deepEqual(out.panel.map((seat) => seat.id), ['r-a', 'r-b', 'r-c']);
  assert.equal(out.panel[1].canRemove, false, 'seat B has an issued invitation');
  assert.equal(out.panel[2].canRemove, true, 'seat C has neither submissions nor an invitation');
});

test('toProponentProposal withholds an open round after an unassignment', () => {
  const fixture = { ...row(), status: 'PENDING_ASSIGNMENT', current_round: 1 };
  fixture.reviews = fixture.reviews.map((review) => ({ ...review, submissions: review.submissions.filter((s) => s.round === 1) }));
  const out = toProponentProposal(fixture);
  assert.equal(out.feedback.length, 0, 'round 1 is still open while the panel is refilled');
});

test('placeholder manuscript URLs are hidden; storage URLs pass through', () => {
  const previous = process.env.SUPABASE_URL;
  process.env.SUPABASE_URL = 'https://x';
  try {
    const placeholder = { ...row(), detailed_file_url: 'https://wmsu-rdec.ph/proposals/x/detailed.pdf' };
    assert.equal(toRpduProposal(placeholder).manuscriptUrl, null);
    assert.equal(toBlindReview(placeholder, 'r-b').manuscriptUrl, null);
    const real = 'https://x/storage/v1/object/sign/proposals/m.pdf';
    const stored = { ...row(), detailed_file_url: real };
    assert.equal(toRpduProposal(stored).manuscriptUrl, real);
    assert.equal(toBlindReview(stored, 'r-b').manuscriptUrl, real);
  } finally {
    if (previous === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = previous;
  }
});

test('toRpduProposal exposes the revision action sheet, the cross-check, the clearance and the gateway', () => {
  const out = toRpduProposal(row());
  assert.equal(out.revisions[0].actionSheetFileUrl, 'https://x/sheet1.pdf');
  assert.deepEqual(out.revisions[0].check, { checkedBy: 'Rhea Po', checkedAt: '2026-10-10T08:00:00Z', note: 'All points answered.' });
  assert.equal(out.clearance, null);
  assert.equal(out.gateway.ok, false, 'UNDER_REVIEW');
  assert.deepEqual(out.gateway.items.map((i) => i.key), ['status', 'panel', 'files', 'revisions', 'certificate']);
  const cleared = { ...row(), clearance: [{ id: 'tc-1', issued_at: '2026-10-11T00:00:00Z' }] };
  assert.deepEqual(toRpduProposal(cleared).clearance, { issuedAt: '2026-10-11T00:00:00Z' });
  const legacy = { ...row(), revisions: [{ ...row().revisions[0], action_sheet_file_url: null, checked_by: null, checked_at: null, check_note: null, checker: null }] };
  assert.equal(toRpduProposal(legacy).revisions[0].actionSheetFileUrl, null);
  assert.equal(toRpduProposal(legacy).revisions[0].check, null);
});

test('blind and proponent views carry the action sheet and the check date but never the checker', () => {
  const blind = toBlindReview(row(), 'r-b');
  assert.equal(blind.revisions[0].actionSheetFileUrl, 'https://x/sheet1.pdf');
  assert.deepEqual(blind.revisions[0].check, { checkedBy: null, checkedAt: '2026-10-10T08:00:00Z', note: '' });
  assert.equal(JSON.stringify(blind).includes('Rhea'), false);
  assert.equal(JSON.stringify(blind).includes('All points answered'), false);
  const mine = toProponentProposal(row());
  assert.deepEqual(mine.revisions[0].check, { checkedBy: null, checkedAt: '2026-10-10T08:00:00Z', note: '' });
  assert.equal(JSON.stringify(mine).includes('Rhea'), false);
});

const { splitConcepts } = require('../src/services/pipelineQueries');
test('splitConcepts separates cleared concepts from pending ones by AIHR stage', () => {
  process.env.SUPABASE_URL = 'https://example.supabase.co';
  const concept = (id, aihr, enBanc, detail) => ({ id, title: `Concept ${id}`, screening: { decision: 'PASS', reviewed_at: '2026-10-01T00:00:00Z' }, aihr, en_banc: enBanc, detail });
  const { eligibleConcepts, pendingConcepts } = splitConcepts([
    concept('a', null, null, null),
    concept('b', { verdict: 'CONDITIONALLY_APPROVED' }, null, null),
    concept('c', { verdict: 'CONDITIONALLY_APPROVED' }, { outcome: 'APPROVED_FOR_IMPLEMENTATION' }, null),
    concept('d', { verdict: 'PASS' }, null, { id: 'dp', detailed_file_url: 'https://wmsu-rdec.ph/proposals/x' }),
    concept('e', { verdict: 'PASS' }, null, { id: 'dp2', detailed_file_url: 'https://example.supabase.co/storage/v1/object/sign/proposals/x' }),
    concept('f', { verdict: 'FAIL' }, null, null),
  ]);
  assert.deepEqual(eligibleConcepts.map((c) => c.id), ['c', 'd'], 'cleared and no real manuscript (placeholder counts as none)');
  assert.deepEqual(pendingConcepts.map((c) => [c.id, c.stage]), [['a', 'AWAITING_AIHR'], ['b', 'QUEUED_FOR_EN_BANC'], ['f', 'AIHR_FAILED']]);
  assert.equal(eligibleConcepts[0].screenedAt, '2026-10-01T00:00:00Z');
});
