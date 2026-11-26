const test = require('node:test');
const assert = require('node:assert/strict');
const { buildNotifications, listNotifications, markNotificationsRead, currentNotifications } = require('../src/services/notifications');

process.env.SUPABASE_URL = 'https://example.supabase.co';
const now = new Date('2026-11-09T04:00:00Z');
const context = { userId: 'owner', role: 'PROPONENT' };
const proposal = (overrides = {}) => ({
  id: 'concept', proponent_id: 'owner', call_id: 'call', title: 'Research proposal', submitted_at: '2026-11-01T00:00:00Z',
  screening: null, detail: null, invitation: null, aihr: null, ...overrides,
});
const detail = { detailed_file_url: `${process.env.SUPABASE_URL}/storage/v1/object/sign/proposals/manuscript.pdf`, submitted_at: '2026-11-03T00:00:00Z', status: 'PENDING_ASSIGNMENT' };
const invitation = (overrides = {}) => ({
  proponent_id: 'owner', round_number: 1, event_date: '2026-11-09', event_time: '14:00',
  recipients: [{ status: 'sent', sentAt: '2026-11-08T00:00:00Z', messageId: 'accepted' }], proxy_requests: [], ...overrides,
});
const passed = (overrides = {}) => proposal({ screening: { decision: 'PASS', reviewed_at: '2026-11-02T00:00:00Z' }, detail, ...overrides });
const feed = (rows, extra = {}) => buildNotifications({ proposals: rows, ...context, now, ...extra });
const has = (items, title) => items.some((item) => item.title.includes(title));

test('proponents see only their own submissions; evaluator feed reveals no proposal identities', () => {
  const rows = [proposal(), proposal({ id: 'foreign', proponent_id: 'someone-else' })];
  assert.equal(feed(rows).length, 1);
  assert.equal(feed(rows)[0].href, '/proponent/proposals/concept');
  assert.deepEqual(feed(rows, { role: 'EVALUATOR' }), []);
});

test('screening and real detailed receipt updates; placeholders remain outstanding tasks', () => {
  assert.ok(has(feed([passed()]), 'screening: Passed'));
  assert.ok(has(feed([passed()]), 'Detailed manuscript received'));
  const placeholder = feed([passed({ detail: { ...detail, detailed_file_url: 'https://placeholder.invalid' } })]);
  assert.ok(has(placeholder, 'Submit your detailed manuscript'));
  assert.equal(has(placeholder, 'Detailed manuscript received'), false);
  assert.equal(has(feed([proposal({ screening: { decision: 'FAIL', reviewed_at: '2026-11-02T00:00:00Z' } })]), 'Submit your detailed'), false);
});

test('call reminder respects Manila day boundaries, publication, and changed deadlines', () => {
  const call = { id: 'call', title: 'Open call', status: 'OPEN', start_date: '2026-11-01T00:00:00Z', end_date: '2026-11-09T00:00:00Z' };
  const items = feed([], { calls: [call] });
  const reminder = items.find((item) => item.title === 'Call deadline reminder');
  assert.equal(reminder.dueAt, '2026-11-09T15:59:59.999Z');
  assert.equal(has(feed([], { calls: [call], now: new Date('2026-11-09T16:00:00Z') }), 'deadline'), false);
  assert.deepEqual(feed([], { calls: [{ ...call, status: 'DRAFT' }] }), []);
  assert.equal(has(feed([], { calls: [{ ...call, end_date: '2026-11-11T00:00:00Z' }] }), 'deadline'), false);
  const tomorrow = feed([], { calls: [{ ...call, end_date: '2026-11-10T00:00:00Z' }], now: new Date('2026-11-10T04:00:00Z') });
  assert.notEqual(reminder.id, tomorrow.find((item) => item.title === 'Call deadline reminder').id);
});

test('invitation and reply reminders require accepted delivery and proponent binding', () => {
  const valid = feed([passed({ invitation: invitation() })]);
  assert.ok(has(valid, 'AIHR invitation received'));
  assert.ok(has(valid, 'AIHR reply deadline reminder'));
  for (const inv of [invitation({ proponent_id: 'other' }), invitation({ recipients: [{ status: 'failed' }] }), invitation({ recipients: [] })]) {
    assert.equal(has(feed([passed({ invitation: inv })]), 'AIHR invitation received'), false);
  }
  assert.equal(has(feed([passed({ invitation: invitation({ confirmed_at: now.toISOString() }) })]), 'reply deadline'), false);
  assert.equal(has(feed([passed({ invitation: invitation() })], { now: new Date('2026-11-10T00:00:00Z') }), 'reply deadline'), false);
});

test('new invitation round is unread independently of earlier delivery evidence changes', () => {
  const first = feed([passed({ invitation: invitation() })]).find((item) => item.title === 'AIHR invitation received');
  const updated = feed([passed({ invitation: invitation({ version: 'new-version' }) })]).find((item) => item.title === first.title);
  const next = feed([passed({ invitation: invitation({ round_number: 2 }) })]).find((item) => item.title === first.title);
  assert.equal(first.id, updated.id);
  assert.notEqual(first.id, next.id);
});

test('proxy decisions and staff tasks stay within the current round and close after a result', () => {
  const proxies = [
    { id: 'old', invitation_round: 1, status: 'APPROVED', decided_at: now.toISOString() },
    { id: 'new', invitation_round: 2, status: 'REJECTED', decided_at: now.toISOString() },
  ];
  const row = passed({ invitation: invitation({ round_number: 2, proxy_requests: proxies }) });
  assert.ok(has(feed([row]), 'proxy request rejected'));
  assert.equal(has(feed([row]), 'proxy request approved'), false);
  const pending = passed({ invitation: invitation({ proxy_requests: [{ id: 'pending', status: 'PENDING', requested_at: now.toISOString() }] }) });
  assert.ok(has(feed([pending], { role: 'ADMIN' }), 'awaiting decision'));
  const closed = feed([{ ...pending, aihr: { verdict: 'FAIL', logged_at: now.toISOString() } }], { role: 'ADMIN' });
  assert.equal(has(closed, 'awaiting decision'), false);
});

test('staff links and verdict reminders use the existing Manila date gate', () => {
  const row = passed({ invitation: invitation() });
  const staff = feed([row], { role: 'ADMIN' });
  assert.equal(staff.find((item) => item.title === 'AIHR outcome ready to record').href, '/admin/aihr');
  assert.equal(has(feed([row], { role: 'RPDU', now: new Date('2026-11-08T15:59:59Z') }), 'outcome ready'), false);
  assert.equal(has(feed([{ ...row, detail: { ...detail, technical_started_at: now.toISOString() } }], { role: 'RPDU' }), 'outcome ready'), false);
  assert.equal(has(feed([passed({ invitation: invitation({ recipients: [{ status: 'uncertain' }] }) })], { role: 'RPDU' }), 'outcome ready'), false);
});

test('AIHR results distinguish conditional approval from final approval and support legacy PASS', () => {
  for (const [verdict, label] of [['CONDITIONALLY_APPROVED', 'Conditionally approved'], ['FAIL', 'Failed'], ['PASS', 'Passed']]) {
    const items = feed([passed({ aihr: { verdict, logged_at: now.toISOString() } })]);
    assert.ok(has(items, `AIHR result: ${label}`));
    assert.equal(has(items, 'reply deadline'), false);
  }
});

// Query stand-in records ownership filters, pages, and idempotent read-receipt inserts.
function database(seed) {
  const tables = structuredClone(seed);
  const log = [];
  return { tables, log, from(table) {
    const filters = [];
    let range = [0, Infinity];
    const query = {
      select: () => query, order: () => query,
      eq: (field, value) => { filters.push([field, value]); return query; },
      range: (start, end) => { range = [start, end]; return query; },
      upsert: async (rows, options) => {
        log.push({ table, rows, options });
        for (const row of rows) {
          if (!(tables[table] || []).some((old) => old.user_id === row.user_id && old.notification_id === row.notification_id)) (tables[table] ||= []).push(row);
        }
        return { error: null };
      },
      then: (resolve, reject) => {
        log.push({ table, filters, range });
        return Promise.resolve({ data: (tables[table] || []).filter((row) => filters.every(([field, value]) => row[field] === value)).slice(range[0], range[1] + 1), error: null }).then(resolve, reject);
      },
    };
    return query;
  } };
}

test('read state persists per user and repeated mark-as-read does not replace the receipt', async () => {
  const db = database({ concept_proposals: [proposal(), proposal({ id: 'other', proponent_id: 'other' })] });
  const before = await listNotifications(db, context);
  assert.equal(before.unreadCount, 1);
  await markNotificationsRead(db, context, [before.items[0].id]);
  const saved = db.tables.notification_reads[0].read_at;
  await markNotificationsRead(db, context, [before.items[0].id]);
  assert.equal(db.tables.notification_reads[0].read_at, saved);
  assert.equal((await listNotifications(db, context)).unreadCount, 0);
  assert.equal((await listNotifications(db, { userId: 'other', role: 'PROPONENT' })).unreadCount, 1);
  assert.ok(db.log.some((entry) => entry.table === 'concept_proposals' && entry.filters?.some(([field, value]) => field === 'proponent_id' && value === 'owner')));
  assert.ok(db.log.some((entry) => entry.table === 'notification_reads' && entry.filters?.some(([field, value]) => field === 'user_id' && value === 'owner')));
});

test('malformed, oversized, and foreign notification writes are rejected without any insert', async () => {
  const db = database({ concept_proposals: [proposal({ proponent_id: 'other' })] });
  const foreignId = feed([proposal({ proponent_id: 'other' })], { userId: 'other' })[0].id;
  for (const ids of [null, [], ['bad'], Array(201).fill(foreignId)]) {
    await assert.rejects(markNotificationsRead(db, context, ids), { status: 400 });
  }
  await assert.rejects(markNotificationsRead(db, context, [foreignId]), { status: 409 });
  assert.equal(db.log.some((entry) => entry.rows), false);
});

test('all proposal and receipt pages contribute to unread counts beyond the Data API limit', async () => {
  const rows = Array.from({ length: 1001 }, (_, index) => proposal({ id: String(index) }));
  const ids = feed(rows).map((item) => item.id);
  const db = database({ concept_proposals: rows, notification_reads: ids.map((id) => ({ user_id: 'owner', notification_id: id, read_at: now.toISOString() })) });
  const result = await listNotifications(db, context);
  assert.equal(result.items.length, 1001);
  assert.equal(result.unreadCount, 0);
  assert.equal(db.log.filter((entry) => entry.table === 'concept_proposals').length, 3);
  assert.equal(db.log.filter((entry) => entry.table === 'notification_reads').length, 3);
});

test('evaluator requests query only own technical_reviews (never concept_proposals), and ineligible proponents do not query calls', async () => {
  const db = database({});
  assert.deepEqual(await currentNotifications(db, { role: 'EVALUATOR', userId: 'evaluator' }), []);
  assert.equal(db.log.some((entry) => entry.table === 'concept_proposals'), false);
  assert.equal(db.log.some((entry) => entry.table === 'call_for_proposals'), false);
  assert.ok(db.log.some((entry) => entry.table === 'technical_reviews' && entry.filters?.some(([field, value]) => field === 'evaluator_id' && value === 'evaluator')));
  await currentNotifications(db, context);
  assert.equal(db.log.some((entry) => entry.table === 'call_for_proposals'), false);
  assert.equal(db.log.some((entry) => entry.table === 'temporary_evaluator_email_invitations'), false);
});

test('evaluators receive double-blind notifications for assignments, NDAs, and open review rounds without leaking proponent identities', async () => {
  const mkReview = (overrides = {}) => ({
    id: 'rev-1',
    detailed_proposal_id: 'dp-1',
    evaluator_id: 'eval-1',
    status: 'PENDING',
    accepted_at: null,
    created_at: '2026-11-08T01:00:00Z',
    updated_at: '2026-11-08T01:00:00Z',
    nda_file_url: null,
    nda_uploaded_at: null,
    nda_reported_emailed_at: null,
    nda_checked_at: null,
    nda_check_outcome: null,
    submissions: [],
    proposal: {
      id: 'dp-1',
      status: 'UNDER_REVIEW',
      current_round: 1,
      submitted_at: '2026-11-05T00:00:00Z',
      updated_at: '2026-11-09T02:00:00Z',
      concept: { title: 'Coastal Mangrove Study' },
      external: null,
    },
    ...overrides,
  });

  // 1. Unaccepted invitation
  const invited = buildNotifications({ role: 'EVALUATOR', userId: 'eval-1', evaluatorReviews: [mkReview(), mkReview({ id: 'foreign', evaluator_id: 'other-eval' })], now });
  assert.equal(invited.length, 1);
  assert.equal(invited[0].title, 'New technical review assignment');
  assert.equal(invited[0].message, 'Coastal Mangrove Study');
  assert.equal(invited[0].href, '/evaluator/reviews/rev-1');

  // 2. Accepted, needs NDA
  const needsNda = buildNotifications({ role: 'EVALUATOR', userId: 'eval-1', evaluatorReviews: [mkReview({ accepted_at: '2026-11-08T02:00:00Z' })], now });
  assert.equal(needsNda.length, 1);
  assert.equal(needsNda[0].title, 'Upload signed NDA to unlock proposal');

  // 3. NDA rejected
  const ndaRejected = buildNotifications({
    role: 'EVALUATOR', userId: 'eval-1',
    evaluatorReviews: [mkReview({ accepted_at: '2026-11-08T02:00:00Z', nda_file_url: 'x', nda_check_outcome: 'REJECTED', nda_checked_at: '2026-11-08T04:00:00Z' })],
    now,
  });
  assert.equal(ndaRejected[0].title, 'NDA returned — upload a corrected copy');

  // 4. NDA verified, Round 1 ready; once submitted for Round 1, clears; Round 2 opens revision review notification
  const verifiedBase = { accepted_at: '2026-11-08T02:00:00Z', nda_file_url: 'x', nda_check_outcome: 'VERIFIED', nda_checked_at: '2026-11-08T05:00:00Z' };
  const readyR1 = buildNotifications({ role: 'EVALUATOR', userId: 'eval-1', evaluatorReviews: [mkReview(verifiedBase)], now });
  assert.equal(readyR1[0].title, 'Proposal ready for technical evaluation');

  const submittedR1 = buildNotifications({ role: 'EVALUATOR', userId: 'eval-1', evaluatorReviews: [mkReview({ ...verifiedBase, submissions: [{ round: 1, submitted_at: '2026-11-08T08:00:00Z' }] })], now });
  assert.deepEqual(submittedR1, []);

  const readyR2 = buildNotifications({
    role: 'EVALUATOR', userId: 'eval-1',
    evaluatorReviews: [mkReview({
      ...verifiedBase,
      submissions: [{ round: 1, submitted_at: '2026-11-08T08:00:00Z' }],
      proposal: { id: 'dp-1', status: 'UNDER_REVIEW', current_round: 2, updated_at: '2026-11-09T03:00:00Z', concept: null, external: { title: 'External Grant Study' } },
    })],
    now,
  });
  assert.equal(readyR2[0].title, 'Revised proposal ready for Round 2 review');
  assert.equal(readyR2[0].message, 'External Grant Study');

  // Persisted read receipts work for evaluators too
  const db = database({ technical_reviews: [mkReview()] });
  const listed = await listNotifications(db, { role: 'EVALUATOR', userId: 'eval-1' });
  assert.equal(listed.unreadCount, 1);
  await markNotificationsRead(db, { role: 'EVALUATOR', userId: 'eval-1' }, [listed.items[0].id]);
  assert.equal((await listNotifications(db, { role: 'EVALUATOR', userId: 'eval-1' })).unreadCount, 0);
});

test('Steps 5-11 notifications cover en banc, outsourced, external funding, technical review, LIB, PSC, inception, SO, and memos', () => {
  // Step 5: En Banc pending (staff) & decided (proponent) + Outsourced routing
  const awaitingEnBanc = passed({ aihr: { verdict: 'CONDITIONALLY_APPROVED', logged_at: '2026-11-04T00:00:00Z' } });
  assert.ok(has(feed([awaitingEnBanc], { role: 'RPDU' }), 'En banc deliberation pending'));

  const outsourced = passed({
    aihr: { verdict: 'CONDITIONALLY_APPROVED', logged_at: '2026-11-04T00:00:00Z' },
    detail: { ...detail, id: 'dp-out', status: 'OUTSOURCED', funding_classification: 'OUTSOURCE' },
  });
  assert.ok(has(feed([outsourced]), 'Routed for external funding endorsement'));
  assert.equal(feed([outsourced], { role: 'RPDU' }).find((i) => i.title.includes('Outsourced project')).href, '/rpdu/outsourced-projects/dp-out');

  const enBancApproved = passed({
    aihr: { verdict: 'CONDITIONALLY_APPROVED', logged_at: '2026-11-04T00:00:00Z' },
    en_banc: { outcome: 'APPROVED_FOR_IMPLEMENTATION', decided_at: '2026-11-05T00:00:00Z' },
    detail: { ...detail, id: 'dp-1', status: 'PENDING_ASSIGNMENT', current_round: 1, reviews: [] },
  });
  assert.ok(has(feed([enBancApproved]), 'En banc decision: Approved for implementation'));
  assert.equal(feed([enBancApproved], { role: 'RPDU' }).find((i) => i.title.includes('Assign evaluators')).href, '/rpdu/evaluations/dp-1/assign');

  // Step 6: External funding requests
  const extPending = { id: 'ext-1', proponent_id: 'owner', title: 'DOST Grant', status: 'SUBMITTED', submitted_at: '2026-11-05T00:00:00Z', cleared_at: null };
  assert.ok(has(feed([], { externalRequests: [extPending], role: 'RPDU' }), 'External funding request awaiting clearance'));
  assert.ok(has(feed([], { externalRequests: [extPending] }), 'External funding request submitted'));
  const extCleared = { ...extPending, cleared_at: '2026-11-06T00:00:00Z' };
  assert.ok(has(feed([], { externalRequests: [extCleared] }), 'External funding request cleared'));

  // Step 7: NDA check, AWAITING_SUMMARY, Revision requested/returned/check, Post-approval COTR & REO
  const techActive = passed({
    en_banc: { outcome: 'APPROVED_FOR_IMPLEMENTATION', decided_at: '2026-11-05T00:00:00Z' },
    detail: {
      ...detail,
      id: 'dp-7',
      status: 'AWAITING_SUMMARY',
      current_round: 1,
      updated_at: '2026-11-06T00:00:00Z',
      reviews: [{ id: 'r1', nda_file_url: 'nda.pdf', nda_uploaded_at: '2026-11-05T12:00:00Z', nda_checked_at: null }],
      revisions: [{ id: 'rev-1', revision_number: 1, submitted_at: '2026-11-06T01:00:00Z', checked_at: null, returned_at: null, corrected_at: null }],
      post_approval: [{ id: 'pa-1', kind: 'TECHNICAL_CERTIFICATE', version: 1, status: 'SUBMITTED', uploaded_at: '2026-11-07T00:00:00Z', checked_at: null }],
    },
  });
  const staffTech = feed([techActive], { role: 'RPDU' });
  assert.ok(has(staffTech, 'Evaluator NDA awaiting verification'));
  assert.ok(has(staffTech, 'All evaluations in — publish Round 1 summary'));
  assert.ok(has(staffTech, 'Revision 1 awaiting check'));
  assert.ok(has(staffTech, 'Certificate of Technical Review uploaded — awaiting check'));

  const propRevision = passed({
    en_banc: { outcome: 'APPROVED_FOR_IMPLEMENTATION', decided_at: '2026-11-05T00:00:00Z' },
    detail: {
      ...detail,
      id: 'dp-7b',
      status: 'REVISION_REQUESTED',
      current_round: 2,
      updated_at: '2026-11-06T00:00:00Z',
      revisions: [{ id: 'rev-2', revision_number: 1, submitted_at: '2026-11-06T01:00:00Z', checked_at: null, returned_at: '2026-11-06T03:00:00Z', corrected_at: null }],
      post_approval: [{ id: 'pa-2', kind: 'WORK_PLAN', version: 1, status: 'RETURNED', uploaded_at: '2026-11-07T00:00:00Z', checked_at: '2026-11-07T05:00:00Z' }],
    },
  });
  const propTech = feed([propRevision]);
  assert.ok(has(propTech, 'Revision requested (Round 2)'));
  assert.ok(has(propTech, 'Revision 1 returned for correction'));
  assert.ok(has(propTech, 'Research Work Plan: Returned for correction'));

  // Steps 8, 9, 10, 11: Clearance -> LIB -> PSC -> Inception -> SO -> Memo
  const clearedNoBudget = passed({
    en_banc: { outcome: 'APPROVED_FOR_IMPLEMENTATION', decided_at: '2026-11-05T00:00:00Z' },
    detail: { ...detail, id: 'dp-8', status: 'APPROVED', clearance: { id: 'c1', issued_at: '2026-11-07T00:00:00Z' } },
  });
  assert.ok(has(feed([clearedNoBudget]), 'Prepare your Line-Item Budget (LIB)'));
  assert.ok(has(feed([clearedNoBudget], { role: 'RPDU' }), 'ready to forward to REO'));

  const budgetPending = passed({
    detail: {
      ...detail, id: 'dp-8b', status: 'FORWARDED_TO_REO', updated_at: '2026-11-07T02:00:00Z',
      clearance: { id: 'c1', issued_at: '2026-11-07T00:00:00Z' },
      budget: { id: 'b1', is_approved: false, created_at: '2026-11-07T06:00:00Z' },
    },
  });
  assert.equal(feed([budgetPending], { role: 'RPDU' }).find((i) => i.title === 'Line-Item Budget awaiting review').href, '/rpdu/budgets/b1');
  assert.ok(has(feed([budgetPending]), 'Proposal forwarded to Research Ethics Office'));

  const contractPending = passed({
    detail: {
      ...detail, id: 'dp-9', status: 'FORWARDED_TO_REO', updated_at: '2026-11-07T02:00:00Z',
      clearance: { id: 'c1', issued_at: '2026-11-07T00:00:00Z' },
      budget: { id: 'b1', is_approved: true, created_at: '2026-11-07T06:00:00Z' },
      contract: { id: 'k1', is_notarized: false, created_at: '2026-11-08T00:00:00Z' },
    },
  });
  assert.ok(has(feed([contractPending]), 'Line-Item Budget approved'));
  assert.ok(has(feed([contractPending]), 'Professional Service Contract ready for signing'));
  assert.ok(has(feed([contractPending], { role: 'RPDU' }), 'Service contract awaiting signing & notarization'));

  const implAndMemo = passed({
    memos: [{ id: 'm1', memo_subject: 'Request for Designation and Approval of Line-Item Budget', created_at: '2026-11-09T01:00:00Z' }],
    detail: {
      ...detail, id: 'dp-10', status: 'FORWARDED_TO_REO', updated_at: '2026-11-07T02:00:00Z',
      clearance: { id: 'c1', issued_at: '2026-11-07T00:00:00Z' },
      budget: { id: 'b1', is_approved: true, created_at: '2026-11-07T06:00:00Z' },
      contract: { id: 'k1', is_notarized: true, created_at: '2026-11-08T00:00:00Z' },
      implementation: {
        id: 'imp-1', status: 'scheduled', inception_meeting_date: '2026-11-12T01:30:00Z', created_at: '2026-11-08T12:00:00Z',
        special_order_file_url: JSON.stringify({ specialOrderStatus: 'approved', specialOrderNumber: 'SO-2026-042' }),
      },
    },
  });
  const propFinal = feed([implAndMemo]);
  assert.ok(has(propFinal, 'Professional Service Contract notarized'));
  assert.ok(has(propFinal, 'Special Order SO-2026-042 approved'));
  assert.ok(has(propFinal, 'Inception meeting scheduled'));
  assert.equal(propFinal.find((i) => i.title.includes('Official memorandum')).href, '/proponent/memos/preview/m1');

  const soPending = passed({
    detail: {
      ...detail, id: 'dp-10b', status: 'FORWARDED_TO_REO', updated_at: '2026-11-07T02:00:00Z',
      clearance: { id: 'c1', issued_at: '2026-11-07T00:00:00Z' },
      budget: { id: 'b1', is_approved: true, created_at: '2026-11-07T06:00:00Z' },
      contract: { id: 'k1', is_notarized: true, created_at: '2026-11-08T00:00:00Z' },
      implementation: {
        id: 'imp-2', status: 'not_scheduled', inception_meeting_date: null, created_at: '2026-11-08T12:00:00Z',
        special_order_file_url: JSON.stringify({ specialOrderStatus: 'forwarded_to_op' }),
      },
    },
  });
  assert.ok(has(feed([soPending], { role: 'RPDU' }), 'Special Order awaiting OP approval'));
});

test('RPDU and Admin receive notifications only when invited evaluators finish account setup', async () => {
  const acceptedAt = '2026-11-18T05:30:00Z';
  const db = database({
    temporary_evaluator_email_invitations: [
      {
        id: 'inv-1',
        email: 'elena@gmail.com',
        accepted_at: acceptedAt,
        accepted_user: { first_name: 'Elena', middle_name: 'R.', last_name: 'Cruz' },
      },
      {
        id: 'inv-2',
        email: 'pending@gmail.com',
        accepted_at: null,
        accepted_user: null,
      },
    ],
  });

  const rpdu = await listNotifications(db, { userId: 'rpdu-1', role: 'RPDU' });
  assert.equal(rpdu.items.length, 1);
  assert.equal(rpdu.unreadCount, 1);
  assert.equal(rpdu.items[0].title, 'Evaluator invitation accepted');
  assert.match(rpdu.items[0].message, /Elena R\. Cruz \(elena@gmail\.com\)/);
  assert.equal(rpdu.items[0].href, '/rpdu?tab=evaluators');

  const admin = await listNotifications(db, { userId: 'admin-1', role: 'ADMIN' });
  assert.equal(admin.items.length, 1);
  assert.equal(admin.items[0].href, '/admin?tab=evaluators');

  await markNotificationsRead(db, { userId: 'rpdu-1', role: 'RPDU' }, [rpdu.items[0].id]);
  assert.equal((await listNotifications(db, { userId: 'rpdu-1', role: 'RPDU' })).unreadCount, 0);

  const proponent = await listNotifications(db, context);
  assert.equal(proponent.items.length, 0);
});
