const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.SUPABASE_URL = 'https://example.supabase.co';
const queries = require('../src/services/aihrQueries');
const rules = require('../src/services/aihrRules');
const { validateInvitation, renderInvitation, saveInvitation, sendInvitationRecipient, dispatchInvitation } = require('../src/services/aihrInvitation');
const { logVerdict } = require('../src/services/aihrActions');
const { localDate } = require('../src/utils/callWindow');

const payload = () => ({ eventDate: localDate(new Date()), eventTime: '09:30', venue: 'Research hall', recipients: [{ name: 'Invited evaluator', email: 'reviewer@example.org' }] });
const accepted = { name: 'Evaluator', email: 'reviewer@example.org', status: 'sent', sentAt: '2026-11-01T00:00:00Z', messageId: 'accepted-message' };

test('verdict gate rejects missing/partial/unconfirmed dispatch and opens at midnight Manila on the event date', () => {
  const facts = { screeningDecision: 'PASS', detailedSubmitted: true };
  for (const status of ['not_sent', 'sending', 'failed', 'uncertain']) {
    assert.equal(rules.canLogVerdict({ ...facts, invitation: { event_date: '2026-11-03', recipients: [accepted, { ...accepted, status }] } }).ok, false);
  }
  assert.equal(rules.canLogVerdict(facts).ok, false);
  assert.equal(rules.canLogVerdict({ ...facts, invitation: { event_date: '2026-11-03', recipients: [] } }).ok, false);
  const ready = { ...facts, invitation: { event_date: '2026-11-03', recipients: [accepted] } };
  assert.equal(rules.canLogVerdict(ready, new Date('2026-11-02T15:59:59Z')).ok, false);
  assert.equal(rules.canLogVerdict(ready, new Date('2026-11-02T16:00:00Z')).ok, true);
  assert.equal(rules.canLogVerdict(ready, new Date('2026-11-05T00:00:00Z')).ok, true);
  assert.equal(rules.canLogVerdict({ ...ready, hasDecision: true }).ok, false);
  assert.equal(rules.canLogVerdict({ ...ready, technicalStarted: true }).ok, false);
  assert.equal(rules.invitationGate({ ...ready.invitation, recipients: [{ ...accepted, messageId: null }] }).ok, false);
});

test('draft validation rejects duplicates, invalid dates and forged delivery evidence; email escapes user content', () => {
  const body = payload();
  body.recipients[0].status = 'sent'; body.recipients[0].messageId = 'forged';
  const result = validateInvitation(body);
  assert.equal(result.recipients[0].status, 'not_sent');
  assert.equal(result.recipients[0].messageId, null);
  for (const change of [{ eventDate: '2026-02-30' }, { eventDate: '2000-01-01' }, { eventTime: '24:00' }, { venue: '' }, { recipients: [] }, { recipients: [body.recipients[0], body.recipients[0]] }, { recipients: [{ name: 'A', email: 'a@example.org\nBcc: other@example.org' }] }]) {
    assert.throws(() => validateInvitation({ ...body, ...change }), { status: 400 });
  }
  const previousFrontendUrl = process.env.FRONTEND_URL;
  delete process.env.FRONTEND_URL;
  const email = renderInvitation('<script>Title</script>', result, { name: '<Invitee>' });
  assert.match(email.html, /&lt;script&gt;/); assert.doesNotMatch(email.html, /<script>/);
  assert.match(email.text, /Asia\/Manila/); assert.match(email.text, /outside the system/);
  for (const content of [email.text, email.html]) {
    assert.match(content, /accept the invitation to confirm attendance or request a proxy/);
    assert.match(content, /Template-RPDU_AIHR\.pptx/);
    assert.doesNotMatch(content, /placeholder/i);
    assert.doesNotMatch(content, /declin/i);
  }
  process.env.FRONTEND_URL = 'https://rdec.wmsu.edu.ph/';
  const emailWithLink = renderInvitation('Study', result, { name: 'Proponent' });
  assert.match(emailWithLink.text, /https:\/\/rdec\.wmsu\.edu\.ph\/Template-RPDU_AIHR\.pptx/);
  if (previousFrontendUrl === undefined) delete process.env.FRONTEND_URL;
  else process.env.FRONTEND_URL = previousFrontendUrl;
});

function fixture(t, initial = true) {
  let stored = initial ? { concept_proposal_id: 'concept', title: 'Study', ...validateInvitation(payload()), version: 'v1' } : null;
  let failCompletion = false;
  const row = () => ({ id: 'concept', title: 'Study', proponent: { id: 'owner', first_name: 'Registered', last_name: 'Proponent', email: 'reviewer@example.org' }, screening: { decision: 'PASS' }, detail: { id: 'detail', status: 'PENDING_ASSIGNMENT', detailed_file_url: 'https://example.supabase.co/storage/v1/object/sign/proposals/manuscript.pdf' }, invitation: structuredClone(stored) });
  t.mock.method(queries, 'loadAihrConcept', async () => row());
  const db = { from(table) {
    assert.equal(table, 'aihr_invitations');
    let changes, expected, insert;
    const q = { update(v) { changes = v; return q; }, insert(v) { changes = v; insert = true; return q; }, eq(k, v) { if (k === 'version') expected = v; return q; }, select: () => q,
      async maybeSingle() {
        if (insert && stored) return { error: { code: '23505' } };
        if (!insert && expected !== stored?.version) return { data: null };
        if (failCompletion && changes.recipients.some((r) => r.status === 'sent')) return { error: { message: 'offline' } };
        stored = { ...stored, ...changes }; return { data: structuredClone(stored) };
      }, single() { return q.maybeSingle(); } };
    return q;
  } };
  return { db, row, get: () => structuredClone(stored), failCompletion: () => { failCompletion = true; } };
}

const input = (f) => ({ conceptId: 'concept', actorId: 'staff', body: { recipientEmail: 'reviewer@example.org', expectedVersion: f.get().version } });

test('one dispatch request saves event details and sends to the registered proponent without a separate draft action', async (t) => {
  const f = fixture(t, false); let sends = 0;
  const deps = { emailConfigured: () => true, sendNotificationEmail: async ({ recipient }) => { sends++; assert.equal(recipient.email, 'reviewer@example.org'); return 'accepted'; } };
  const result = await dispatchInvitation(f.db, { conceptId: 'concept', actorId: 'staff', body: payload() }, deps);
  assert.equal(result.invitation.recipients[0].status, 'sent');
  assert.equal(result.invitation.event_time, '09:30');
  assert.equal(sends, 1);
  await assert.rejects(dispatchInvitation(f.db, { conceptId: 'concept', actorId: 'staff', body: { ...payload(), expectedVersion: f.get().version } }, deps), { status: 409 });
  assert.equal(sends, 1);
});

test('direct dispatch preserves unsent details after unavailable SMTP and rejects invalid schedules without sending', async (t) => {
  const f = fixture(t, false); let sends = 0;
  const args = { conceptId: 'concept', actorId: 'staff', body: payload() };
  const deps = { emailConfigured: () => true, sendNotificationEmail: async () => { sends++; return 'accepted'; } };
  await assert.rejects(dispatchInvitation(f.db, { ...args, body: { ...payload(), eventTime: '24:00' } }, deps), { status: 400 });
  assert.equal(f.get(), null); assert.equal(sends, 0);
  await assert.rejects(dispatchInvitation(f.db, args, { emailConfigured: () => false }), { status: 503 });
  assert.equal(f.get().recipients[0].status, 'not_sent');
  await dispatchInvitation(f.db, { ...args, body: { ...payload(), expectedVersion: f.get().version } }, deps);
  assert.equal(sends, 1); assert.equal(f.get().recipients[0].status, 'sent');
});

test('save is separate from sending; stale draft saves fail and accepted invitation details cannot change', async (t) => {
  const f = fixture(t, false);
  await saveInvitation(f.db, { conceptId: 'concept', actorId: 'staff', body: payload() });
  assert.equal(f.get().recipients[0].status, 'not_sent');
  assert.equal(f.get().proponent_id, 'owner');
  assert.equal(f.get().recipients[0].name, 'Registered Proponent');
  await assert.rejects(saveInvitation(f.db, { conceptId: 'concept', actorId: 'staff', body: { ...payload(), expectedVersion: 'stale' } }), { status: 409 });
  await sendInvitationRecipient(f.db, input(f), { emailConfigured: () => true, sendNotificationEmail: async () => 'message' });
  await assert.rejects(saveInvitation(f.db, { conceptId: 'concept', actorId: 'staff', body: { ...payload(), expectedVersion: f.get().version } }), { status: 409 });
});

test('concurrent send requests produce one email; retrying a confirmed recipient does not resend', async (t) => {
  const f = fixture(t); let sends = 0;
  const deps = { emailConfigured: () => true, sendNotificationEmail: async () => { sends++; return 'message'; } };
  const request = input(f);
  const results = await Promise.allSettled([sendInvitationRecipient(f.db, request, deps), sendInvitationRecipient(f.db, request, deps)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(sends, 1); assert.equal(f.get().recipients[0].status, 'sent');
  await sendInvitationRecipient(f.db, input(f), deps);
  assert.equal(sends, 1);
});

test('failed mail can retry; uncertain or unpersisted acceptance cannot resend or unlock verdicts', async (t) => {
  const f = fixture(t);
  await assert.rejects(sendInvitationRecipient(f.db, input(f), { emailConfigured: () => false }), { status: 503 });
  assert.equal(f.get().recipients[0].status, 'not_sent');
  await sendInvitationRecipient(f.db, input(f), { emailConfigured: () => true, sendNotificationEmail: async () => { throw Object.assign(new Error(), { code: 'DELIVERY_REJECTED' }); } });
  assert.equal(f.get().recipients[0].status, 'failed');
  await sendInvitationRecipient(f.db, input(f), { emailConfigured: () => true, sendNotificationEmail: async () => { throw new Error('timeout'); } });
  assert.equal(f.get().recipients[0].status, 'uncertain');
  await assert.rejects(sendInvitationRecipient(f.db, input(f), { emailConfigured: () => true }), { status: 409 });
  assert.equal(rules.canLogVerdict(queries.factsOf(f.row())).ok, false);
});

test('accepted email with a failed status write leaves sending reserved, preventing duplicate delivery', async (t) => {
  const f = fixture(t); f.failCompletion(); let sends = 0;
  const deps = { emailConfigured: () => true, sendNotificationEmail: async () => { sends++; return 'message'; } };
  await assert.rejects(sendInvitationRecipient(f.db, input(f), deps), { status: 503 });
  await assert.rejects(sendInvitationRecipient(f.db, input(f), deps), { status: 409 });
  assert.equal(sends, 1); assert.equal(f.get().recipients[0].status, 'sending');
  assert.equal(rules.canLogVerdict(queries.factsOf(f.row())).ok, false);
});

test('direct verdict action rejects missing or future invitation before storage or database writes', async (t) => {
  const f = fixture(t);
  const attempt = () => logVerdict(f.db, { conceptId: 'concept', actorId: 'staff', body: { verdict: 'PASS', presentedOn: '2000-01-01' }, file: {} });
  await assert.rejects(attempt(), { status: 409 });
  const row = f.row(); row.invitation = { event_date: '2999-01-01', recipients: [accepted] };
  t.mock.method(queries, 'loadAihrConcept', async () => row);
  await assert.rejects(attempt(), { status: 409 });
  row.invitation.event_date = '2000-01-02';
  await assert.rejects(attempt(), { status: 400 });
});
