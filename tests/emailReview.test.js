const { test } = require('node:test');
const assert = require('node:assert/strict');

const rules = require('../src/services/pipelineRules');
const queries = require('../src/services/pipelineQueries');
const outcomeEmail = require('../src/services/outcomeEmail');

const NOW = Date.parse('2026-11-17T04:00:00Z');
const valid = { recommendation: 'MINOR_MODIFICATIONS', remarks: 'Sampling plan needs a power computation.', emailMessage: ' Hello, attached is my review. ', emailReceivedAt: '2026-11-16', hasAssessmentFile: true };

test('canRecordEmailReview: requires open round, verified NDA, and an empty seat', () => {
  assert.equal(rules.canRecordEmailReview({ proposalStatus: 'UNDER_REVIEW', hasSubmissionThisRound: false, ndaState: 'VERIFIED' }).ok, true);
  assert.equal(rules.canRecordEmailReview({ proposalStatus: 'UNDER_REVIEW', hasSubmissionThisRound: false, ndaState: 'REQUIRED' }).ok, false);
  assert.equal(rules.canRecordEmailReview({ proposalStatus: 'UNDER_REVIEW', hasSubmissionThisRound: false, ndaState: 'PENDING_CHECK' }).ok, false);
  assert.equal(rules.canRecordEmailReview({ proposalStatus: 'UNDER_REVIEW', hasSubmissionThisRound: false, ndaState: 'REJECTED' }).ok, false);
  assert.equal(rules.canRecordEmailReview({ proposalStatus: 'UNDER_REVIEW', hasSubmissionThisRound: true, ndaState: 'VERIFIED' }).ok, false);
  for (const status of ['PENDING_ASSIGNMENT', 'AWAITING_SUMMARY', 'REVISION_REQUESTED', 'APPROVED', 'REJECTED']) {
    assert.equal(rules.canRecordEmailReview({ proposalStatus: status, hasSubmissionThisRound: false, ndaState: 'VERIFIED' }).ok, false, status);
  }
});

test('email-only evaluator validation, NDA state, and emailed-NDA gates', () => {
  assert.equal(rules.validateEmailOnlyEvaluator({ name: 'Dr. Ana Cruz', email: 'ANA@Example.org', affiliation: 'DOST' }).ok, true);
  assert.equal(rules.validateEmailOnlyEvaluator({ name: 'A', email: 'bad-email' }).ok, false);
  assert.equal(rules.ndaStateFor({ deliveryMode: 'EMAIL_ONLY', acceptedAt: null, ndaFileUrl: null }), 'REQUIRED');
  assert.equal(rules.ndaStateFor({ deliveryMode: 'EMAIL_ONLY', acceptedAt: null, ndaFileUrl: 'https://x/nda.pdf', ndaCheckOutcome: null }), 'PENDING_CHECK');
  assert.equal(rules.ndaStateFor({ deliveryMode: 'EMAIL_ONLY', acceptedAt: null, ndaFileUrl: 'https://x/nda.pdf', ndaCheckOutcome: 'VERIFIED' }), 'VERIFIED');
  assert.equal(rules.canReportNdaEmailed({ proposalStatus: 'UNDER_REVIEW', acceptedAt: 't', ndaState: 'REQUIRED' }).ok, true);
  assert.equal(rules.canReportNdaEmailed({ proposalStatus: 'UNDER_REVIEW', acceptedAt: 't', ndaState: 'VERIFIED' }).ok, false);
  assert.equal(rules.canRecordEmailedNda({ proposalStatus: 'UNDER_REVIEW', ndaState: 'REQUIRED' }).ok, true);
  assert.equal(rules.canRecordEmailedNda({ proposalStatus: 'UNDER_REVIEW', ndaState: 'VERIFIED' }).ok, false);
});

test('validateEmailSubmission: trims, normalises the received date, and requires the attachment', () => {
  const ok = rules.validateEmailSubmission(valid, NOW);
  assert.equal(ok.ok, true);
  assert.equal(ok.value.emailMessage, 'Hello, attached is my review.');
  assert.equal(ok.value.emailReceivedAt, '2026-11-15T16:00:00.000Z', 'date-only is read as the start of that day in Manila');
  assert.equal(rules.validateEmailSubmission({ ...valid, emailMessage: '   ' }, NOW).value.emailMessage, null);
  assert.equal(rules.validateEmailSubmission({ ...valid, hasAssessmentFile: false }, NOW).ok, false);
  assert.equal(rules.validateEmailSubmission({ ...valid, recommendation: 'MAYBE' }, NOW).ok, false);
  assert.equal(rules.validateEmailSubmission({ ...valid, remarks: 'too short' }, NOW).ok, false);
  assert.equal(rules.validateEmailSubmission({ ...valid, remarks: 'x'.repeat(5001) }, NOW).ok, false);
  assert.equal(rules.validateEmailSubmission({ ...valid, emailMessage: 'x'.repeat(20001) }, NOW).ok, false);
});

test('validateEmailSubmission: the received time is required and cannot be in the future', () => {
  assert.equal(rules.validateEmailSubmission({ ...valid, emailReceivedAt: '' }, NOW).ok, false);
  assert.equal(rules.validateEmailSubmission({ ...valid, emailReceivedAt: 'last Tuesday' }, NOW).ok, false);
  assert.equal(rules.validateEmailSubmission({ ...valid, emailReceivedAt: '2026-11-18' }, NOW).ok, false);
  assert.equal(rules.validateEmailSubmission({ ...valid, emailReceivedAt: '2026-11-17T13:00' }, NOW).ok, false, '13:00 Manila is after 04:00Z');
  assert.equal(rules.validateEmailSubmission({ ...valid, emailReceivedAt: '2026-11-17T11:30' }, NOW).ok, true);
  assert.equal(rules.validateEmailSubmission({ ...valid, emailReceivedAt: '2026-11-17T03:00:00Z' }, NOW).ok, true);
});

test('resolveDisclosure: both choices are forced off without an e-mailed evaluation', () => {
  assert.deepEqual(rules.resolveDisclosure({ includeEvaluatorMessages: true, includeReviewAttachments: 'true' }, { hasEmailEvaluations: true }), { includeEvaluatorMessages: true, includeReviewAttachments: true });
  assert.deepEqual(rules.resolveDisclosure({ includeEvaluatorMessages: true, includeReviewAttachments: true }, { hasEmailEvaluations: false }), { includeEvaluatorMessages: false, includeReviewAttachments: false });
  assert.deepEqual(rules.resolveDisclosure({}, { hasEmailEvaluations: true }), { includeEvaluatorMessages: false, includeReviewAttachments: false });
  assert.deepEqual(rules.resolveDisclosure({ includeEvaluatorMessages: 'yes' }, { hasEmailEvaluations: true }).includeEvaluatorMessages, false);
});

// ---- query shaping ----

const person = (first) => ({ first_name: first, middle_name: null, last_name: 'Doe', suffix: null });
const seat = (id, created, submissions) => ({
  id, evaluator_id: `ev-${id}`, created_at: created, status: 'PENDING', accepted_at: 't',
  nda_file_url: 'https://x/nda.pdf', nda_check_outcome: 'VERIFIED',
  evaluator: person(id), submissions,
});
const emailSub = { id: 's1', round: 1, checklist: {}, remarks: 'Needs a stronger design.', recommendation: 'MAJOR_MODIFICATIONS', assessment_file_url: 'https://x/a.pdf', action_sheet_url: 'https://x/a.pdf', submitted_at: 't', source: 'EMAIL', email_message: 'Please see attached.', email_received_at: '2026-11-16T01:00:00Z', recorded_by: 'rp-1', recorder: person('Rhea') };
const portalSub = { ...emailSub, id: 's2', source: 'PORTAL', email_message: null, email_received_at: null, recorded_by: null, recorder: null, checklist: { objectives: { present: 'YES', pageRef: '1', comment: 'ok' } } };
const baseRow = (summary) => ({
  id: 'p-1', status: 'REVISION_REQUESTED', current_round: 2, proponent_id: 'prop-1', submitted_at: '2026-10-01T00:00:00Z',
  concept: { title: 'T', screening: { decision: 'PASS' }, aihr: { verdict: 'PASS' }, en_banc: null, letters: [] }, proponent: person('Pia'),
  reviews: [seat('a', '2026-10-02T00:00:00Z', [emailSub]), seat('b', '2026-10-03T00:00:00Z', [portalSub]), seat('c', '2026-10-04T00:00:00Z', [])],
  revisions: [], history: [], summaries: [summary],
});
const summary = (extra) => ({ id: 'sum-1', round: 1, outcome: 'REVISION_REQUESTED', points: {}, remarks: '', cover_note: 'Note', file_url: null, prepared_by: 'rp-1', updated_at: 't', published_by: 'rp-1', published_at: '2026-11-17T01:00:00Z', include_evaluator_messages: false, include_review_attachments: false, email_status: 'SENT', emailed_at: '2026-11-17T01:00:05Z', email_error: null, ...extra });

test('rpdu view exposes the e-mail source, message, received time and recorder; the proponent and evaluator do not', () => {
  const row = baseRow(summary({}));
  const rpdu = queries.toRpduProposal(row);
  const sub = rpdu.panel[0].submissions[0];
  assert.deepEqual([sub.source, sub.emailMessage, sub.emailReceivedAt, sub.recordedBy], ['EMAIL', 'Please see attached.', '2026-11-16T01:00:00Z', 'Rhea Doe']);
  assert.equal(rpdu.panel[1].submissions[0].source, 'PORTAL');
  const blind = queries.toBlindReview(row, 'a');
  assert.equal(blind.submissions[0].source, 'EMAIL');
  assert.equal('emailMessage' in blind.submissions[0], false);
  assert.equal('recordedBy' in blind.submissions[0], false);
  const proponent = queries.toProponentProposal(row);
  assert.equal(JSON.stringify(proponent).includes('Please see attached.'), false);
  assert.equal(JSON.stringify(proponent).includes('Rhea'), false);
  assert.equal(proponent.feedback.every((f) => f.evaluations.every((e) => e.blindLabel !== 'Evaluator A')), true, 'e-mailed evaluations never appear as raw feedback');
});

test('proponent receives e-mailed messages and attachments only when the Head included them on a published summary', () => {
  const none = queries.toProponentProposal(baseRow(summary({}))).summaries[0];
  assert.deepEqual([none.evaluatorMessages, none.reviewAttachments], [[], []]);
  const both = queries.toProponentProposal(baseRow(summary({ include_evaluator_messages: true, include_review_attachments: true }))).summaries[0];
  assert.deepEqual(both.evaluatorMessages, [{ blindLabel: 'Evaluator A', message: 'Please see attached.', receivedAt: '2026-11-16T01:00:00Z' }]);
  assert.deepEqual(both.reviewAttachments, [{ blindLabel: 'Evaluator A', fileUrl: 'https://x/a.pdf' }]);
  const onlyFiles = queries.toProponentProposal(baseRow(summary({ include_review_attachments: true }))).summaries[0];
  assert.deepEqual(onlyFiles.evaluatorMessages, []);
  assert.equal(onlyFiles.reviewAttachments.length, 1);
  assert.equal(JSON.stringify(both).includes('Doe'), false, 'no evaluator names');
});

test('rpdu summaries carry the delivery state, the choices and whether the round has e-mailed evaluations', () => {
  const s = queries.toRpduProposal(baseRow(summary({ email_status: 'FAILED', email_error: 'Email could not be sent.', include_review_attachments: true }))).summaries[0];
  assert.deepEqual([s.emailStatus, s.emailError, s.includeReviewAttachments, s.includeEvaluatorMessages, s.hasEmailEvaluations], ['FAILED', 'Email could not be sent.', true, false, true]);
});

test('rpdu seats say whether an e-mailed evaluation can be recorded (requires verified NDA)', () => {
  const row = baseRow(summary({}));
  row.status = 'UNDER_REVIEW'; row.current_round = 1; row.summaries = [];
  const panel = queries.toRpduProposal(row).panel;
  assert.deepEqual(panel.map((s) => s.canRecordEmail), [false, false, true]);

  row.reviews[2].nda_check_outcome = null;
  assert.equal(queries.toRpduProposal(row).panel[2].canRecordEmail, false);
});

// ---- the outcome e-mail ----

const emailInput = { name: 'Pia Doe', title: 'Rice study', code: 'TR-2026-ABC123', round: 1, outcome: 'REVISION_REQUESTED', coverNote: 'Please revise.', remarks: 'Overall fine.', points: { objectives: 'Tighten the objectives.' }, link: 'http://localhost:5173/proponent/revisions' };

test('buildOutcomeEmail: outcome label, note, merged comments; no original messages unless supplied', () => {
  const mail = outcomeEmail.buildOutcomeEmail(emailInput);
  assert.match(mail.subject, /Revision needed/);
  assert.match(mail.text, /Please revise\./);
  assert.match(mail.text, /Tighten the objectives\./);
  assert.doesNotMatch(mail.text, /Original evaluator messages/);
  assert.match(outcomeEmail.buildOutcomeEmail({ ...emailInput, outcome: 'APPROVED' }).subject, /Approved/);
  assert.match(outcomeEmail.buildOutcomeEmail({ ...emailInput, outcome: 'REJECTED' }).subject, /Not approved/);
});

test('buildOutcomeEmail: quotes original messages under blind labels, escapes HTML, notes skipped attachments', () => {
  const mail = outcomeEmail.buildOutcomeEmail({
    ...emailInput, coverNote: '<b>x</b>', evaluatorMessages: [{ blindLabel: 'Evaluator A', message: 'Line one\nLine <two>', receivedAt: '2026-11-16T01:00:00Z' }],
    attached: ['Evaluator A'], skipped: ['Evaluator B'],
  });
  assert.match(mail.text, /Evaluator A/);
  assert.match(mail.text, /> Line one\n> Line <two>/);
  assert.match(mail.text, /could not be attached/);
  assert.doesNotMatch(mail.html, /<b>x<\/b>/);
  assert.match(mail.html, /Line &lt;two&gt;/);
});

const emailer = (configured, sent) => ({ emailConfigured: () => configured, sendNotificationEmail: async (args) => { sent.push(args); return 'id-1'; } });
const proponentDb = (rows = {}) => ({
  from: (table) => {
    const b = {};
    for (const op of ['select', 'eq', 'update']) b[op] = () => b;
    b.maybeSingle = () => Promise.resolve({ data: table === 'users' ? (rows.user ?? { id: 'prop-1', first_name: 'Pia', last_name: 'Doe', email: 'pia@example.com' }) : null, error: null });
    b.then = (resolve, reject) => Promise.resolve({ data: [], error: null }).then(resolve, reject);
    return b;
  },
});
const emailed = [{ blindLabel: 'Evaluator A', message: 'Hi', receivedAt: null, fileUrl: 'https://x/a.pdf' }];
const sumRow = { id: 'sum-1', round: 1, outcome: 'APPROVED', cover_note: 'Done', remarks: '', points: {}, include_evaluator_messages: true, include_review_attachments: true };

test('sendOutcomeEmail: sends with attachments named by blind label; a missing file is skipped, never fatal', async () => {
  const sent = [];
  const download = async () => ({ buffer: Buffer.from('pdf'), extension: '.pdf' });
  const ok = await outcomeEmail.sendOutcomeEmail(proponentDb(), { row: { id: 'p-1', proponent_id: 'prop-1' }, summary: sumRow, emailed, blindCode: 'TR-1', title: 'T' }, emailer(true, sent), download);
  assert.equal(ok.status, 'SENT');
  assert.equal(sent[0].attachments[0].filename, 'Evaluator-A-review.pdf');
  assert.match(sent[0].text, /Hi/);
  const sent2 = [];
  const skipped = await outcomeEmail.sendOutcomeEmail(proponentDb(), { row: { id: 'p-1', proponent_id: 'prop-1' }, summary: sumRow, emailed, blindCode: 'TR-1', title: 'T' }, emailer(true, sent2), async () => null);
  assert.equal(skipped.status, 'SENT');
  assert.equal(sent2[0].attachments.length, 0);
  assert.match(sent2[0].text, /could not be attached/);
});

test('sendOutcomeEmail: not configured, no address and transport failures are reported, never thrown', async () => {
  const sent = [];
  const input = { row: { id: 'p-1', proponent_id: 'prop-1' }, summary: sumRow, emailed, blindCode: 'TR-1', title: 'T' };
  assert.equal((await outcomeEmail.sendOutcomeEmail(proponentDb(), input, emailer(false, sent))).status, 'NOT_CONFIGURED');
  assert.equal(sent.length, 0);
  const noAddress = await outcomeEmail.sendOutcomeEmail(proponentDb({ user: { id: 'prop-1', email: '' } }), input, emailer(true, sent));
  assert.equal(noAddress.status, 'FAILED');
  const boom = { emailConfigured: () => true, sendNotificationEmail: async () => { throw Object.assign(new Error('smtp down'), { code: 'DELIVERY_UNCERTAIN' }); } };
  const failed = await outcomeEmail.sendOutcomeEmail(proponentDb(), input, boom);
  assert.deepEqual([failed.status, failed.error], ['FAILED', 'Email delivery could not be confirmed.']);
});

test('collectAttachments: stops at the total size cap', async () => {
  const big = Buffer.alloc(9 * 1024 * 1024);
  const result = await outcomeEmail.collectAttachments(null, [
    { blindLabel: 'Evaluator A', fileUrl: 'u1' }, { blindLabel: 'Evaluator B', fileUrl: 'u2' },
  ], async () => ({ buffer: big, extension: '.docx' }));
  assert.deepEqual(result.attached, ['Evaluator A']);
  assert.deepEqual(result.skipped, ['Evaluator B']);
});
