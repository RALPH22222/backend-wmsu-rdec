const { test } = require('node:test');
const assert = require('node:assert/strict');

const { renderEnBancNotice } = require('../src/services/enBancNoticeTemplate');
const { CODES, renderLetter } = require('../src/services/letterTemplates');
const { dispatchEnBancNotice, retractEnBancNotice } = require('../src/services/enBancNotice');

const params = {
  title: 'A <b>', recipient: { first_name: 'Ana', last_name: 'Cruz' }, letterDate: '2026-10-15',
  deliberatedOn: '2026-10-10', note: 'Budget trimmed <script>', signatories: {},
};

test('renderEnBancNotice renders the qualified-for-implementation notice with escaped input', () => {
  const html = renderEnBancNotice(params);
  assert.match(html, /Ana Cruz/);
  assert.match(html, /A &lt;b&gt;/);
  assert.match(html, /qualified to proceed to technical review/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /October 10, 2026/);
  assert.match(html, /Research Project Development Unit/);
  assert.doesNotMatch(html, /John Alvarez|Roberto M. Bernardo|Joel G. Fernando/);
  assert.match(html, /Deliberation note/);
});

test('renderEnBancNotice omits the note paragraph without a note and never invents a deliberation date', () => {
  const html = renderEnBancNotice({ ...params, note: '', deliberatedOn: null });
  assert.doesNotMatch(html, /Deliberation note/);
  assert.doesNotMatch(html, /held on/);
  assert.match(html, /after the en banc deliberation, your proposal/);
});

test('renderEnBancNotice states the deliberation date when it was recorded', () => {
  const html = renderEnBancNotice(params);
  assert.match(html, /after the en banc deliberation held on October 10, 2026, your proposal/);
});

test('renderLetter delegates EN_BANC_NOTICE to the en banc template', () => {
  assert.equal(CODES.enBanc, 'EN_BANC_NOTICE');
  assert.equal(renderLetter({ templateCode: 'EN_BANC_NOTICE', ...params }), renderEnBancNotice({ templateCode: 'EN_BANC_NOTICE', ...params }));
});

// A chainable PostgREST stand-in: every call is recorded; terminal reads resolve from `responses[table]`.
const fakeDb = (responses = {}) => {
  const calls = [];
  const from = (table) => {
    const call = { table, ops: [] };
    calls.push(call);
    const builder = {};
    for (const op of ['select', 'eq', 'is', 'in', 'order', 'limit', 'update', 'insert', 'delete', 'upsert']) {
      builder[op] = (...args) => { call.ops.push([op, ...args]); return builder; };
    }
    const result = () => {
      const handler = responses[table];
      return typeof handler === 'function' ? handler(call) : (handler || { data: null, error: null });
    };
    builder.maybeSingle = () => { call.ops.push(['maybeSingle']); return Promise.resolve(result()); };
    builder.single = () => { call.ops.push(['single']); return Promise.resolve(result()); };
    builder.then = (resolve, reject) => Promise.resolve(result()).then(resolve, reject);
    return builder;
  };
  return { from, calls };
};

const proponent = { id: 'prop-1', first_name: 'Ana', middle_name: null, last_name: 'Cruz', suffix: null, email: 'ana@wmsu.edu.ph' };
const concept = { id: 'concept-1', title: 'Smart Flood Monitoring', proponent_id: 'prop-1' };
const decision = { deliberated_on: '2026-10-10', note: 'Proceed.' };

const lettersHandler = (existing = null) => (call) => {
  const kinds = call.ops.map(([op]) => op);
  if (kinds.includes('insert')) return { data: { id: 'letter-1', issued_at: '2026-10-15T00:00:00Z' }, error: null };
  if (kinds.includes('update')) return { data: { id: existing?.id || 'letter-1', issued_at: '2026-10-15T00:00:00Z' }, error: null };
  return { data: existing, error: null };
};

const opOf = (db, table, name) => db.calls.filter((c) => c.table === table).flatMap((c) => c.ops).filter(([op]) => op === name);

test('dispatchEnBancNotice issues a portal-only notice when email is not configured', async () => {
  const db = fakeDb({ users: { data: proponent, error: null }, official_letters: lettersHandler() });
  let sent = false;
  const result = await dispatchEnBancNotice(db, { concept, decision, actorId: 'rpdu-1' }, {
    emailConfigured: () => false, sendNotificationEmail: async () => { sent = true; return '<x>'; },
  });
  const [[, payload]] = opOf(db, 'official_letters', 'insert');
  assert.equal(payload.template_code, 'EN_BANC_NOTICE');
  assert.equal(payload.recipient_id, 'prop-1');
  assert.equal(payload.concept_proposal_id, 'concept-1');
  assert.equal(payload.issued_by, 'rpdu-1');
  assert.equal(payload.letter_date, '2026-10-10');
  assert.equal(payload.template_variables.dispatch.emailStatus, 'not_sent');
  assert.equal(payload.template_variables.outcome, 'APPROVED_FOR_IMPLEMENTATION');
  assert.match(payload.rendered_html, /qualified to proceed to technical review/);
  assert.equal(sent, false);
  assert.equal(result.letterId, 'letter-1');
  assert.equal(result.emailStatus, 'not_sent');
  assert.match(result.warning, /portal/);
});

test('dispatchEnBancNotice emails the notice once and records it as sent', async () => {
  const db = fakeDb({ users: { data: proponent, error: null }, official_letters: lettersHandler() });
  let mail;
  const result = await dispatchEnBancNotice(db, { concept, decision, actorId: 'rpdu-1' }, {
    emailConfigured: () => true, sendNotificationEmail: async (input) => { mail = input; return '<id>'; },
  });
  assert.equal(result.emailStatus, 'sent');
  assert.equal(result.warning, null);
  assert.deepEqual(mail.recipient, { name: 'Ana Cruz', email: 'ana@wmsu.edu.ph' });
  assert.match(mail.subject, /Qualified for technical review \| Smart Flood Monitoring/);
  assert.match(mail.text, /\/proponent\/letters\/letter-1\/preview/);
  assert.match(mail.html, /\/proponent\/letters\/letter-1\/preview/);
  assert.ok(mail.idempotencyKey);
  const updates = opOf(db, 'official_letters', 'update');
  const last = updates[updates.length - 1][1];
  assert.equal(last.template_variables.dispatch.emailStatus, 'sent');
  assert.equal(last.template_variables.dispatch.emailMessageId, '<id>');
  assert.equal(last.template_variables.dispatch.emailTo, 'ana@wmsu.edu.ph');
});

test('dispatchEnBancNotice records a failed email without failing the decision', async () => {
  const db = fakeDb({ users: { data: proponent, error: null }, official_letters: lettersHandler() });
  const result = await dispatchEnBancNotice(db, { concept, decision, actorId: 'rpdu-1' }, {
    emailConfigured: () => true, sendNotificationEmail: async () => { throw Object.assign(new Error('nope'), { code: 'DELIVERY_REJECTED' }); },
  });
  assert.equal(result.emailStatus, 'failed');
  assert.match(result.warning, /email/);
  const updates = opOf(db, 'official_letters', 'update');
  assert.equal(updates[updates.length - 1][1].template_variables.dispatch.emailStatus, 'failed');
});

test('dispatchEnBancNotice replaces an existing notice and does not email twice', async () => {
  const existing = { id: 'letter-9', template_variables: { dispatch: { emailStatus: 'sent', emailKey: 'k', emailTo: 'ana@wmsu.edu.ph' } } };
  const db = fakeDb({ users: { data: proponent, error: null }, official_letters: lettersHandler(existing) });
  let sent = false;
  const result = await dispatchEnBancNotice(db, { concept, decision, actorId: 'rpdu-1' }, {
    emailConfigured: () => true, sendNotificationEmail: async () => { sent = true; return '<x>'; },
  });
  assert.equal(sent, false);
  assert.equal(opOf(db, 'official_letters', 'insert').length, 0);
  assert.equal(opOf(db, 'official_letters', 'update')[0][1].template_variables.dispatch.emailStatus, 'sent');
  assert.deepEqual(result, { letterId: 'letter-9', emailStatus: 'sent', warning: null });
});

test('dispatchEnBancNotice fails with 503 when the letter cannot be written', async () => {
  const db = fakeDb({ users: { data: proponent, error: null }, official_letters: (call) => (call.ops.some(([op]) => op === 'insert') ? { data: null, error: { message: 'boom' } } : { data: null, error: null }) });
  await assert.rejects(dispatchEnBancNotice(db, { concept, decision, actorId: 'rpdu-1' }, { emailConfigured: () => false, sendNotificationEmail: async () => '' }), (error) => error.status === 503);
});

test('dispatchEnBancNotice warns instead of throwing when the proponent cannot be loaded', async () => {
  const db = fakeDb({ users: { data: null, error: { message: 'down' } }, official_letters: lettersHandler() });
  const result = await dispatchEnBancNotice(db, { concept, decision, actorId: 'rpdu-1' }, { emailConfigured: () => true, sendNotificationEmail: async () => '<x>' });
  assert.equal(result.letterId, null);
  assert.ok(result.warning);
  assert.equal(opOf(db, 'official_letters', 'insert').length, 0);
});

test('retractEnBancNotice preserves history by concept and template code and reports a sent email', async () => {
  const db = fakeDb({ official_letters: (call) => (call.ops.some(([op]) => op === 'update') ? { data: null, error: null } : { data: [{ id: 'letter-1', template_variables: { dispatch: { emailStatus: 'sent' } } }], error: null }) });
  const result = await retractEnBancNotice(db, 'concept-1');
  assert.deepEqual(result, { removed: true, emailWasSent: true });
  const del = db.calls.find((c) => c.ops.some(([op]) => op === 'update'));
  assert.deepEqual(del.ops.filter(([op]) => op === 'eq'), [['eq', 'concept_proposal_id', 'concept-1'], ['eq', 'template_code', 'EN_BANC_NOTICE']]);
});

test('retractEnBancNotice is a no-op when no notice exists', async () => {
  const db = fakeDb({ official_letters: { data: [], error: null } });
  assert.deepEqual(await retractEnBancNotice(db, 'concept-1'), { removed: false, emailWasSent: false });
  assert.equal(db.calls.some((c) => c.ops.some(([op]) => op === 'update')), false);
});

test('dispatchEnBancNotice refreshes issued_at when it replaces an existing notice, and selects only the id', async () => {
  const existing = { id: 'letter-9', template_variables: { dispatch: { emailStatus: 'sent', emailKey: 'k' } } };
  const db = fakeDb({ users: { data: proponent, error: null }, official_letters: lettersHandler(existing) });
  const before = Date.now();
  await dispatchEnBancNotice(db, { concept, decision, actorId: 'rpdu-1' }, { emailConfigured: () => false, sendNotificationEmail: async () => '' });
  const writeCall = db.calls.find((c) => c.table === 'official_letters' && c.ops.some(([op]) => op === 'update'));
  const fields = writeCall.ops.find(([op]) => op === 'update')[1];
  assert.ok(Date.parse(fields.issued_at) >= before - 1000, 'issued_at is the replacement time');
  assert.deepEqual(writeCall.ops.find(([op]) => op === 'select'), ['select', 'id']);
});

// ---- withdrawDecision ordering (the notice is retracted before the decision is deleted) ----

const { withdrawDecision } = require('../src/services/aihrActions');

const conceptRow = () => ({
  id: 'concept-1', title: 'Smart Flood Monitoring', proponent_id: 'prop-1', proponent: { id: 'prop-1' },
  screening: [{ decision: 'PASS', reviewed_at: '2026-09-10T00:00:00Z' }],
  aihr: [{ verdict: 'CONDITIONALLY_APPROVED' }],
  en_banc: [{ id: 'eb-1', outcome: 'APPROVED_FOR_IMPLEMENTATION', note: '', deliberated_on: '2026-10-10' }],
  detail: [{ id: 'd-1', status: 'PENDING_ASSIGNMENT', detailed_file_url: 'https://example.supabase.co/storage/v1/object/sign/proposals/d-1/m.pdf', reviews: [] }],
  letters: [],
});

const withdrawDb = ({ retractDelete = { data: null, error: null } } = {}) => fakeDb({
  concept_proposals: { data: conceptRow(), error: null },
  official_letters: (call) => (call.ops.some(([op]) => op === 'update') ? retractDelete : { data: [{ id: 'letter-1', template_variables: { dispatch: { emailStatus: 'not_sent' } } }], error: null }),
  en_banc_decisions: { data: null, error: null },
});
const indexOf = (db, table, op) => db.calls.findIndex((c) => c.table === table && c.ops.some(([name]) => name === op));

test('withdrawDecision retracts the notice before deleting the decision', async () => {
  process.env.SUPABASE_URL = 'https://example.supabase.co';
  const db = withdrawDb();
  await withdrawDecision(db, { conceptId: 'concept-1' });
  const retract = indexOf(db, 'official_letters', 'update');
  const remove = indexOf(db, 'en_banc_decisions', 'delete');
  assert.ok(retract >= 0 && remove >= 0);
  assert.ok(retract < remove, 'notice retracted first');
});

test('withdrawDecision keeps the decision when the notice cannot be retracted, so a retry can repair it', async () => {
  process.env.SUPABASE_URL = 'https://example.supabase.co';
  const db = withdrawDb({ retractDelete: { data: null, error: { message: 'down' } } });
  await assert.rejects(withdrawDecision(db, { conceptId: 'concept-1' }), (error) => error.status === 503);
  assert.equal(indexOf(db, 'en_banc_decisions', 'delete'), -1);
});
