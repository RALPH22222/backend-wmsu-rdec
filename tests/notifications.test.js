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

test('evaluator requests do not query proposal identities, and ineligible proponents do not query calls', async () => {
  const db = database({});
  assert.deepEqual(await currentNotifications(db, { role: 'EVALUATOR', userId: 'evaluator' }), []);
  assert.equal(db.log.length, 0);
  await currentNotifications(db, context);
  assert.equal(db.log.some((entry) => entry.table === 'call_for_proposals'), false);
  assert.equal(db.log.some((entry) => entry.table === 'temporary_evaluator_email_invitations'), false);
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
