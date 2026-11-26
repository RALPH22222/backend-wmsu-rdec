const { test } = require('node:test');
const assert = require('node:assert/strict');
const { toRpduProposal, toBlindReview, toProponentProposal, sortedReviews } = require('../src/services/pipelineQueries');

const person = (first, last, dept = 'CCS') => ({ id: `${first}-id`, first_name: first, middle_name: null, last_name: last, suffix: null, department_id: 1, departments: { name: dept } });
const submission = (round, recommendation, checklist = { objectives: { present: 'YES', pageRef: 'p. 2', comment: 'Clear.' } }) => ({ id: `s-${round}-${recommendation}`, round, checklist, remarks: 'Solid work overall, a few gaps.', recommendation, assessment_file_url: 'https://x/assess.pdf', action_sheet_url: 'https://x/sheet.pdf', submitted_at: '2026-10-10T00:00:00Z' });

const row = () => ({
  id: 'cf1090fd-2e6d-463d-97e7-0e2821f3ea67', concept_proposal_id: 'c-1', proponent_id: 'Ana-id',
  detailed_file_url: 'https://x/manuscript.pdf', submitted_at: '2026-10-08T13:23:33Z', updated_at: '2026-10-09T00:00:00Z',
  status: 'UNDER_REVIEW', current_round: 2,
  anonymity_attested_at: '2026-10-08T13:23:33Z', anonymity_checked_by: 'Rp-id', anonymity_checked_at: '2026-10-08T15:00:00Z',
  anonymity_checker: { first_name: 'Rhea', middle_name: null, last_name: 'Po', suffix: null },
  concept: { id: 'c-1', title: 'Smart Flood Monitoring', letters: [{ id: 'let-1', template_code: 'WMSU-RPDU-LET-003.00', reviewIds: ['r-b'] }] },
  proponent: person('Ana', 'Cruz', 'CCS'),
  reviews: [
    { id: 'r-b', evaluator_id: 'Ben-id', status: 'PENDING', assessment_file_url: null, action_sheet_url: null, accepted_at: '2026-10-09T00:00:02Z', created_at: '2026-10-09T00:00:02Z', updated_at: '2026-10-09T00:00:02Z', evaluator: person('Ben', 'Lim', 'CAS'), submissions: [submission(1, 'MAJOR_MODIFICATIONS')] },
    { id: 'r-a', nda_file_url: 'https://x/nda.pdf', nda_uploaded_at: '2026-10-09T01:00:00Z', nda_checked_at: '2026-10-09T02:00:00Z', nda_checked_by: 'Rp-id', nda_check_outcome: 'VERIFIED', nda_check_note: '', nda_checker: { first_name: 'Rhea', middle_name: null, last_name: 'Po', suffix: null }, evaluator_id: 'Amy-id', status: 'APPROVED', assessment_file_url: 'https://x/a.pdf', action_sheet_url: 'https://x/as.pdf', accepted_at: '2026-10-09T00:00:01Z', created_at: '2026-10-09T00:00:01Z', updated_at: '2026-10-10T00:00:00Z', evaluator: person('Amy', 'Tan', 'CCS'), submissions: [submission(1, 'APPROVAL'), submission(2, 'APPROVAL', null)] },
    { id: 'r-c', nda_file_url: 'https://x/nda.pdf', nda_uploaded_at: '2026-10-09T01:00:00Z', nda_checked_at: '2026-10-09T02:00:00Z', nda_checked_by: 'Rp-id', nda_check_outcome: 'VERIFIED', nda_check_note: '', nda_checker: { first_name: 'Rhea', middle_name: null, last_name: 'Po', suffix: null }, evaluator_id: 'Cid-id', status: 'PENDING', assessment_file_url: null, action_sheet_url: null, accepted_at: '2026-10-09T00:00:03Z', created_at: '2026-10-09T00:00:03Z', updated_at: '2026-10-09T00:00:03Z', evaluator: person('Cid', 'Reyes', 'CAS'), submissions: [submission(1, 'MAJOR_MODIFICATIONS')] },
  ],
  revisions: [{ id: 'v-1', revision_number: 1, revised_file_url: 'https://x/rev1.pdf', revision_history_file_url: 'https://x/hist1.pdf', proponent_notes: 'Addressed sampling.', submitted_at: '2026-10-09T12:00:00Z', anonymity_attested_at: '2026-10-09T12:00:00Z',
    action_sheet_file_url: 'https://x/sheet1.pdf', checked_by: 'Rp-id', checked_at: '2026-10-10T08:00:00Z', check_note: 'All points answered.',
    checker: { first_name: 'Rhea', middle_name: null, last_name: 'Po', suffix: null } }],
  clearance: [],
  summaries: [],
  history: [
    { id: 'h-1', status: 'PENDING_ASSIGNMENT', round: 1, note: 'Submitted', changed_by: 'Ana-id', changed_at: '2026-10-08T13:23:33Z', actor: { role: 'PROPONENT', first_name: 'Ana', last_name: 'Cruz' } },
    { id: 'h-2', status: 'UNDER_REVIEW', round: 1, note: 'Panel complete', changed_by: 'Rp-id', changed_at: '2026-10-09T00:00:03Z', actor: { role: 'RPDU', first_name: 'Rhea', last_name: 'Po' } },
  ],
});

// Seat B with a verified NDA, for the tests that need its manuscript or canSubmit.
const verifiedB = () => {
  const r = row();
  const { nda_file_url, nda_uploaded_at, nda_checked_at, nda_checked_by, nda_check_outcome, nda_check_note, nda_checker } = r.reviews[1];
  Object.assign(r.reviews[0], { nda_file_url, nda_uploaded_at, nda_checked_at, nda_checked_by, nda_check_outcome, nda_check_note, nda_checker });
  return r;
};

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
  const out = toBlindReview(verifiedB(), 'r-b');
  assert.equal(out.id, 'r-b');
  assert.equal(out.blindLabel, 'Evaluator B');
  assert.equal(out.canSubmit, true, 'UNDER_REVIEW and no round-2 submission');
  assert.equal(toBlindReview(row(), 'r-a').canSubmit, false, 'already submitted round 2');
  const json = JSON.stringify(out);
  for (const banned of ['Ana', 'Cruz', 'proponent', 'concept', 'Amy', 'Cid', 'CCS', 'evaluator_id', 'changed_by', 'letters', 'LET-003', 'Rhea', 'checker', 'anonymity', 'attested', 'nda_checker', 'nda_']) {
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

test('anonymity record: RPDU sees the checker, the proponent only the latest attestation, evaluators nothing', () => {
  const rpdu = toRpduProposal(row());
  assert.deepEqual(rpdu.anonymity, { attestedAt: '2026-10-09T12:00:00Z', checkedAt: '2026-10-08T15:00:00Z', checkedBy: 'Rhea Po' }, 'the latest attestation is the revision\'s');
  const proponent = toProponentProposal(row());
  assert.deepEqual(proponent.anonymity, { attestedAt: '2026-10-09T12:00:00Z' });
  assert.equal('anonymity' in toBlindReview(row(), 'r-b'), false);
  assert.equal('anonymityAttestedAt' in toBlindReview(row(), 'r-b').revisions[0], false);

  const unchecked = { ...row(), anonymity_checked_by: null, anonymity_checked_at: null, anonymity_checker: null, anonymity_attested_at: null, revisions: [] };
  assert.deepEqual(toRpduProposal(unchecked).anonymity, { attestedAt: null, checkedAt: null, checkedBy: null }, 'legacy rows: nothing on file');
  assert.deepEqual(toProponentProposal(unchecked).anonymity, { attestedAt: null });
  const originalOnly = { ...unchecked, anonymity_attested_at: '2026-10-08T13:23:33Z', revisions: [{ ...row().revisions[0], anonymity_attested_at: null }] };
  assert.equal(toRpduProposal(originalOnly).anonymity.attestedAt, '2026-10-08T13:23:33Z', 'an unattested legacy revision does not hide the original attestation');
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
    assert.equal(toBlindReview(placeholder, 'r-a').manuscriptUrl, null);
    const real = 'https://x/storage/v1/object/sign/proposals/m.pdf';
    const stored = { ...row(), detailed_file_url: real };
    assert.equal(toRpduProposal(stored).manuscriptUrl, real);
    assert.equal(toBlindReview(stored, 'r-a').manuscriptUrl, real);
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
  const blind = toBlindReview(row(), 'r-a');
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
  assert.deepEqual(eligibleConcepts.map((c) => c.id), ['a', 'b', 'c', 'd'], 'screening PASS unlocks upload before AIHR; placeholder counts as none');
  assert.deepEqual(pendingConcepts.map((c) => [c.id, c.stage]), [['f', 'AIHR_FAILED']]);
  assert.equal(eligibleConcepts[0].screenedAt, '2026-10-01T00:00:00Z');
  assert.equal(eligibleConcepts[0].noticeLetterId, null);
});

test('splitConcepts links the en banc notice addressed to the proponent', () => {
  process.env.SUPABASE_URL = 'https://example.supabase.co';
  const letters = [
    { id: 'n-other', template_code: 'EN_BANC_NOTICE', recipient_id: 'someone-else' },
    { id: 'inv', template_code: 'WMSU-RPDU-LET-001.01', recipient_id: 'me' },
    { id: 'n-mine', template_code: 'EN_BANC_NOTICE', recipient_id: 'me' },
  ];
  const concept = { id: 'c', title: 'Concept c', screening: { decision: 'PASS', reviewed_at: null }, aihr: { verdict: 'CONDITIONALLY_APPROVED' }, en_banc: { outcome: 'APPROVED_FOR_IMPLEMENTATION' }, detail: null, letters };
  assert.equal(splitConcepts([concept], 'me').eligibleConcepts[0].noticeLetterId, 'n-mine');
  assert.equal(splitConcepts([{ ...concept, letters: [letters[0]] }], 'me').eligibleConcepts[0].noticeLetterId, null);
});

// ---- Flow 7.1 invitation response, 7.3 Action Sheet, 7.4–7.5 clarifications ----

const flowRow = () => {
  const base = { ...row(), status: 'REVISION_REQUESTED', current_round: 2 };
  base.reviews = base.reviews.map((review) => ({ ...review, submissions: [...review.submissions.filter((s) => s.round === 1), submission(2, 'MINOR_MODIFICATIONS', { objectives: { present: 'YES', pageRef: 'p. 4', comment: `Fix from ${review.id}` } })] }));
  base.declines = [{ id: 'd-1', evaluator_id: 'Dan-id', reason: 'CONFLICT_OF_INTEREST', note: 'Co-author', declined_at: '2026-10-09T00:00:00Z', evaluator: { first_name: 'Dan', middle_name: null, last_name: 'Uy', suffix: null } }];
  base.action_sheets = [{ id: 'as-1', round: 1, points: { objectives: 'Evaluator A (p. 2): Clear.' }, other_comments: 'Overall fine.', file_url: 'https://x/as-round-1.docx', prepared_at: '2026-10-09T06:00:00Z', updated_at: '2026-10-09T07:00:00Z', preparer: { first_name: 'Rhea', middle_name: null, last_name: 'Po', suffix: null } }];
  base.clarifications = [
    { id: 'm-2', round: 2, author_id: 'Rp-id', body: 'Use the FR-009.01 template.', created_at: '2026-10-11T00:00:00Z', author: { role: 'RPDU', first_name: 'Rhea', middle_name: null, last_name: 'Po', suffix: null } },
    { id: 'm-1', round: 2, author_id: 'Ana-id', body: 'Which template for the history?', created_at: '2026-10-10T00:00:00Z', author: { role: 'PROPONENT', first_name: 'Ana', middle_name: null, last_name: 'Cruz', suffix: null } },
    { id: 'm-3', round: 2, author_id: 'Ana-id', body: 'Thanks, and the budget?', created_at: '2026-10-12T00:00:00Z', author: { role: 'PROPONENT', first_name: 'Ana', middle_name: null, last_name: 'Cruz', suffix: null } },
  ];
  return base;
};

test('toRpduProposal exposes declines, action sheets, the seed and the clarification thread with names', () => {
  const out = toRpduProposal(flowRow());
  assert.equal(out.panel[0].acceptedAt, '2026-10-09T00:00:01Z');
  assert.deepEqual(out.declines, [{ id: 'd-1', evaluatorId: 'Dan-id', evaluatorName: 'Dan Uy', reason: 'CONFLICT_OF_INTEREST', note: 'Co-author', declinedAt: '2026-10-09T00:00:00Z' }]);
  assert.deepEqual(out.actionSheets, [{ round: 1, points: { objectives: 'Evaluator A (p. 2): Clear.' }, otherComments: 'Overall fine.', fileUrl: 'https://x/as-round-1.docx', preparedBy: 'Rhea Po', preparedAt: '2026-10-09T06:00:00Z', updatedAt: '2026-10-09T07:00:00Z' }]);
  assert.equal(out.canBuildActionSheet, true);
  assert.equal(out.actionSheetSeed.round, 2);
  assert.equal(out.actionSheetSeed.points.objectives, 'Evaluator A (p. 4): Fix from r-a\n\nEvaluator B (p. 4): Fix from r-b\n\nEvaluator C (p. 4): Fix from r-c');
  assert.match(out.actionSheetSeed.otherComments, /^Evaluator A: Solid work/);
  assert.deepEqual(out.clarifications.map((c) => [c.id, c.authorRole, c.authorName]), [['m-1', 'PROPONENT', 'Ana Cruz'], ['m-2', 'RPDU', 'Rhea Po'], ['m-3', 'PROPONENT', 'Ana Cruz']]);
  assert.equal(out.canClarify, true);
  assert.equal(out.awaitingReply, 1);
});

test('toRpduProposal closes the builder and thread outside an open revision round', () => {
  const out = toRpduProposal({ ...flowRow(), status: 'UNDER_REVIEW', current_round: 3 });
  assert.equal(out.canBuildActionSheet, false);
  assert.equal(out.actionSheetSeed, null);
  assert.equal(out.canClarify, false);
  assert.equal(out.awaitingReply, 0, 'no messages in round 3');
  const bare = toRpduProposal(row());
  assert.deepEqual([bare.declines, bare.actionSheets, bare.clarifications], [[], [], []]);
});

test('toProponentProposal exposes action sheet files and an anonymous thread', () => {
  const out = toProponentProposal(flowRow());
  assert.deepEqual(out.actionSheets, [{ round: 1, fileUrl: 'https://x/as-round-1.docx', preparedAt: '2026-10-09T07:00:00Z' }]);
  assert.equal(out.clarifications.length, 3);
  for (const message of out.clarifications) assert.equal('authorName' in message, false);
  assert.deepEqual(out.clarifications.map((c) => c.authorRole), ['PROPONENT', 'RPDU', 'PROPONENT']);
  assert.equal(out.canClarify, true);
  const json = JSON.stringify(out);
  for (const banned of ['Rhea', 'Dan', 'declines', 'CONFLICT_OF_INTEREST', 'preparedBy', '"points"']) assert.equal(json.includes(banned), false, `proponent view leaked "${banned}"`);
});

test('toBlindReview carries the invitation state and nothing from the thread, sheets or declines', () => {
  const accepted = toBlindReview(flowRow(), 'r-b');
  for (const key of ['declines', 'clarifications', 'actionSheets', 'actionSheetSeed', 'canClarify', 'awaitingReply']) assert.equal(key in accepted, false, `blind review has "${key}"`);
  assert.deepEqual(accepted.invitation, { acceptedAt: '2026-10-09T00:00:02Z', canRespond: false, letterId: 'let-1' });
  const json = JSON.stringify(accepted);
  for (const banned of ['Dan', 'Co-author', 'FR-009.01', 'budget', 'as-round-1']) assert.equal(json.includes(banned), false, `blind review leaked "${banned}"`);

  const fresh = row();
  fresh.reviews = fresh.reviews.map((review) => (review.id === 'r-c' ? { ...review, accepted_at: null, submissions: [] } : review));
  const pending = toBlindReview(fresh, 'r-c');
  assert.deepEqual(pending.invitation, { acceptedAt: null, canRespond: true, letterId: null });
  assert.equal(pending.canSubmit, false, 'not accepted yet');
  const submittedNotAccepted = toBlindReview({ ...row(), reviews: row().reviews.map((r) => ({ ...r, accepted_at: null })) }, 'r-b');
  assert.equal(submittedNotAccepted.invitation.canRespond, false, 'a seat with a submission cannot respond');
});

test('clarification authorRole comes from the proposal owner, not the author\'s current users.role', () => {
  const base = flowRow();
  base.clarifications = [
    { id: 'm-1', round: 2, author_id: 'Ana-id', body: 'Q', created_at: '2026-10-10T00:00:00Z', author: { role: 'RPDU', first_name: 'Ana', middle_name: null, last_name: 'Cruz', suffix: null } },
    { id: 'm-2', round: 2, author_id: 'Rp-id', body: 'A', created_at: '2026-10-11T00:00:00Z', author: null },
  ];
  assert.deepEqual(toRpduProposal(base).clarifications.map((c) => [c.id, c.authorRole]), [['m-1', 'PROPONENT'], ['m-2', 'RPDU']]);
  assert.deepEqual(toProponentProposal(base).clarifications.map((c) => c.authorRole), ['PROPONENT', 'RPDU']);
});

// ---- Evaluator NDA gate: files are withheld from a seat until RPDU verifies its NDA ----

test('toBlindReview withholds the manuscript and revision files until the NDA is verified', () => {
  const locked = toBlindReview(row(), 'r-b'); // r-b: accepted, nda_file_url null
  assert.equal(locked.nda.state, 'REQUIRED');
  assert.equal(locked.nda.canUpload, true);
  assert.equal(locked.manuscriptUrl, null);
  assert.deepEqual(locked.revisions.map((r) => [r.revisedFileUrl, r.actionSheetFileUrl, r.revisionHistoryFileUrl]), [[null, null, null]]);
  assert.equal(locked.canSubmit, false);
  const open = toBlindReview(row(), 'r-a'); // r-a: VERIFIED
  assert.equal(open.nda.state, 'VERIFIED');
  assert.equal(open.revisions[0].revisedFileUrl, 'https://x/rev1.pdf');
  // manuscriptUrlOf hides URLs outside `${SUPABASE_URL}/storage/`, so the manuscript check needs a stored URL.
  const previous = process.env.SUPABASE_URL;
  process.env.SUPABASE_URL = 'https://x';
  try {
    const stored = { ...row(), detailed_file_url: 'https://x/storage/v1/object/sign/proposals/manuscript.pdf' };
    assert.equal(toBlindReview(stored, 'r-a').manuscriptUrl, 'https://x/storage/v1/object/sign/proposals/manuscript.pdf');
    assert.equal(toBlindReview(stored, 'r-b').manuscriptUrl, null, 'withheld even when stored');
  } finally {
    if (previous === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = previous;
  }
});

test('toBlindReview maps the waived sentinel to a verified seat with no file', () => {
  const r = row(); r.reviews[1].nda_file_url = 'waived:predates-nda-gate'; r.reviews[1].nda_check_outcome = 'VERIFIED';
  const out = toBlindReview(r, 'r-a');
  assert.equal(out.nda.state, 'VERIFIED'); assert.equal(out.nda.fileUrl, null);
  assert.equal(JSON.stringify(out).includes('waived:'), false);
  const seat = toRpduProposal(r).panel.find((s) => s.id === 'r-a');
  assert.equal(seat.nda.state, 'VERIFIED'); assert.equal(seat.nda.fileUrl, null);
  assert.equal(JSON.stringify(toRpduProposal(r)).includes('waived:'), false);
});

test('toBlindReview shows the rejection note only when rejected and never the checker', () => {
  const r = row(); Object.assign(r.reviews[0], { nda_file_url: 'https://x/nda.pdf', nda_check_outcome: 'REJECTED', nda_check_note: 'Unsigned.', nda_checked_by: 'Rp-id', nda_checker: { first_name: 'Rhea', last_name: 'Po' } });
  const out = toBlindReview(r, 'r-b');
  assert.equal(out.nda.state, 'REJECTED'); assert.equal(out.nda.note, 'Unsigned.');
  assert.equal(JSON.stringify(out).includes('Rhea'), false);
  const stale = row(); Object.assign(stale.reviews[1], { nda_check_note: 'Old note.' });
  assert.equal(toBlindReview(stale, 'r-a').nda.note, '', 'a verified seat never carries a note');
});

test('toRpduProposal exposes NDA state, checker and canCheck per seat', () => {
  const r = row(); Object.assign(r.reviews[0], { nda_file_url: 'https://x/nda.pdf', nda_uploaded_at: '2026-11-08T01:00:00Z' });
  const seat = toRpduProposal(r).panel.find((s) => s.id === 'r-b');
  assert.equal(seat.nda.state, 'PENDING_CHECK'); assert.equal(seat.nda.canCheck, true); assert.equal(seat.nda.fileUrl, 'https://x/nda.pdf');
  const verified = toRpduProposal(row()).panel.find((s) => s.id === 'r-a');
  assert.equal(verified.nda.checkedBy, 'Rhea Po'); assert.equal(verified.nda.canCheck, false);
});

test('toProponentProposal carries no NDA fields', () => {
  assert.equal(JSON.stringify(toProponentProposal(row())).includes('"nda"'), false);
});

// ---- Evaluation Summary ----

test('proponent: a published summary releases the round; raw feedback stays only for legacy rounds', () => {
  const r = row(); r.status = 'REVISION_REQUESTED'; r.current_round = 2;
  r.summaries = [{ id: 'sum-2', round: 2, outcome: 'REVISION_REQUESTED', points: { objectives: 'Tighten.' }, remarks: 'Overall fine.', cover_note: 'Please address the sampling plan.', file_url: 'https://x/summary-2.docx', prepared_by: 'Rp-id', updated_at: '2026-11-08T01:00:00Z', published_by: 'Rp-id', published_at: '2026-11-08T02:00:00Z', publisher: { first_name: 'Rhea', last_name: 'Po' } }];
  const out = toProponentProposal(r);
  assert.deepEqual(out.summaries.map((s) => s.round), [2]);
  assert.deepEqual(out.summaries[0].recommendations.map((x) => x.blindLabel), ['Evaluator A', 'Evaluator B', 'Evaluator C']);
  assert.equal(out.summaries[0].coverNote, 'Please address the sampling plan.');
  assert.deepEqual(out.feedback.map((f) => f.round), [1], 'round 1 closed before summaries existed → legacy raw feedback; round 2 has a summary → no raw feedback');
  assert.equal(JSON.stringify(out).includes('Rhea'), false);
});

test('proponent: nothing about the current round leaks while AWAITING_SUMMARY', () => {
  const r = row(); r.status = 'AWAITING_SUMMARY'; r.current_round = 2;
  r.summaries = [{ id: 'd', round: 2, outcome: null, points: {}, remarks: '', cover_note: '', file_url: null, prepared_by: 'Rp-id', updated_at: 't', published_by: null, published_at: null, publisher: null }];
  const out = toProponentProposal(r);
  assert.equal(out.summaries.length, 0, 'drafts are invisible');
  assert.deepEqual(out.feedback.map((f) => f.round), [1]);
  assert.equal(out.canUploadRevision, false);
  assert.equal(out.status, 'AWAITING_SUMMARY');
});

test('rpdu: seed, computed outcome and flags while AWAITING_SUMMARY', () => {
  const r = row(); r.status = 'AWAITING_SUMMARY'; r.current_round = 1; r.summaries = [];
  const out = toRpduProposal(r);
  assert.equal(out.computedOutcome, 'REVISION_REQUESTED');
  assert.equal(out.canSaveSummary, true); assert.equal(out.canPublishSummary, true);
  assert.equal(out.summarySeed.round, 1); assert.ok(out.summarySeed.points.objectives.includes('Evaluator'));
});

test('rpdu: summaries list drafts and published rows; no seed once a row exists; nulls outside AWAITING_SUMMARY', () => {
  const r = row(); r.status = 'AWAITING_SUMMARY'; r.current_round = 1;
  r.summaries = [{ id: 'd', round: 1, outcome: null, points: { objectives: 'x' }, remarks: 'r', cover_note: 'c', file_url: null, prepared_by: 'Rp-id', updated_at: 't', published_by: null, published_at: null, publisher: null }];
  const out = toRpduProposal(r);
  assert.equal(out.summarySeed, null);
  assert.equal(out.summaries.length, 1);
  assert.equal(out.summaries[0].isPublished, false);
  assert.equal(out.summaries[0].publishedBy, null);
  assert.deepEqual(out.summaries[0].recommendations.map((x) => x.recommendation), ['APPROVAL', 'MAJOR_MODIFICATIONS', 'MAJOR_MODIFICATIONS']);
  const open = toRpduProposal(row());
  assert.equal(open.computedOutcome, null);
  assert.equal(open.canSaveSummary, false);
  assert.equal(open.canPublishSummary, false);
  assert.equal(open.summarySeed, null);
  assert.deepEqual(open.summaries, []);
});

test('blind review carries no summaries', () => {
  const r = row(); r.summaries = [{ id: 'x', round: 1, published_at: 't', cover_note: 'secret' }];
  assert.equal('summaries' in toBlindReview(r, 'r-a'), false);
  assert.equal(JSON.stringify(toBlindReview(r, 'r-a')).includes('secret'), false);
});

test('project period: RPDU sees the full period with the setter, the proponent the dates only, the evaluator nothing', () => {
  const r = { ...row(), status: 'APPROVED', implementation_start: '2027-01-15', duration_months: 12, implementation_end: '2028-01-14',
    duration_set_by: 'Rp-id', duration_set_at: '2026-11-08T03:00:00Z', duration_setter: { first_name: 'Rhea', middle_name: null, last_name: 'Po', suffix: null },
    contract: { id: 'psc-1', is_notarized: false } };
  const rpdu = toRpduProposal(r);
  assert.deepEqual(rpdu.projectPeriod, { startDate: '2027-01-15', durationMonths: 12, endDate: '2028-01-14', setBy: 'Rhea Po', setAt: '2026-11-08T03:00:00Z' });
  assert.equal(rpdu.canSetProjectPeriod, true);
  assert.equal(rpdu.contractNotarized, false);
  assert.deepEqual(toProponentProposal(r).projectPeriod, { startDate: '2027-01-15', durationMonths: 12, endDate: '2028-01-14' });
  assert.equal('projectPeriod' in toBlindReview(r, 'r-a'), false);
  assert.equal(JSON.stringify(toBlindReview(r, 'r-a')).includes('2027-01-15'), false);
  const locked = toRpduProposal({ ...r, contract: [{ id: 'psc-1', is_notarized: true }] });
  assert.equal(locked.contractNotarized, true);
  assert.equal(locked.canSetProjectPeriod, false);
});

test('project period: none yet is null; a legacy notarized contract without a period can still be set; open review cannot', () => {
  const legacy = toRpduProposal({ ...row(), status: 'FORWARDED_TO_REO', contract: { id: 'psc-1', is_notarized: true } });
  assert.equal(legacy.projectPeriod, null);
  assert.equal(legacy.contractNotarized, true);
  assert.equal(legacy.canSetProjectPeriod, true);
  const open = toRpduProposal(row()); // UNDER_REVIEW, no contract key at all
  assert.equal(open.projectPeriod, null);
  assert.equal(open.contractNotarized, false);
  assert.equal(open.canSetProjectPeriod, false);
  assert.equal(toProponentProposal(row()).projectPeriod, null);
  const external = toRpduProposal({ ...row(), status: 'APPROVED', concept_proposal_id: null, external_funding_request_id: 'x' });
  assert.equal(external.canSetProjectPeriod, false);
});

test('toRpduProposal exposes concept researchAgendas with legacy fallback while blind reviews omit them', () => {
  const multi = row();
  multi.concept.research_agendas = ['Artificial Intelligence & Digital Transformation', 'Food Security'];
  assert.deepEqual(toRpduProposal(multi).researchAgendas, ['Artificial Intelligence & Digital Transformation', 'Food Security']);
  assert.equal('researchAgendas' in toBlindReview(multi, 'r-a'), false);

  const legacy = row();
  legacy.concept.research_agenda = 'Disaster Risk Management';
  assert.deepEqual(toRpduProposal(legacy).researchAgendas, ['Disaster Risk Management']);
});

test('toRpduProposal flags deactivated portal evaluators on panel seats without leaking account status to blind or proponent views', () => {
  const sample = row();
  sample.reviews[0].evaluator = { ...sample.reviews[0].evaluator, is_temporary_evaluator: false, evaluator_closes_at: '2020-01-01T00:00:00Z' };
  sample.reviews[1].evaluator = { ...sample.reviews[1].evaluator, is_temporary_evaluator: true, evaluator_closes_at: '2020-01-01T00:00:00Z' };
  sample.reviews[2] = { ...sample.reviews[2], delivery_mode: 'EMAIL_ONLY', evaluator_id: null, evaluator: null, external_evaluator_name: 'Dr. Email', external_evaluator_email: 'doc@example.com' };

  const rpdu = toRpduProposal(sample);
  const byId = new Map(rpdu.panel.map((s) => [s.id, s]));
  assert.equal(byId.get('r-b').evaluatorAccountStatus, 'DEACTIVATED');
  assert.equal(byId.get('r-b').evaluatorDeactivated, true);
  assert.equal(byId.get('r-a').evaluatorAccountStatus, 'CLOSED');
  assert.equal(byId.get('r-a').evaluatorDeactivated, true);
  assert.equal(byId.get('r-c').evaluatorAccountStatus, null);
  assert.equal(byId.get('r-c').evaluatorDeactivated, false);

  assert.equal(JSON.stringify(toBlindReview(sample, 'r-a')).includes('evaluatorDeactivated'), false);
  assert.equal(JSON.stringify(toProponentProposal(sample)).includes('evaluatorDeactivated'), false);
});
