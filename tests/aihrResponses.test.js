const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.SUPABASE_URL = 'https://example.supabase.co';
const { invitationResponse, safeHistory, replyToInvitation } = require('../src/services/aihrResponses');
const queries = require('../src/services/aihrQueries');
const { saveInvitation, sendInvitationRecipient } = require('../src/services/aihrInvitation');
const { requestProxy } = require('../src/services/aihrProxy');

const sent = () => ({ proponent_id: 'owner', version: 'version', round_number: 1, recipients: [{ status: 'sent', sentAt: '2026-11-08T05:40:00Z', messageId: 'accepted' }], proxy_requests: [] });
const concept = (extra = {}) => ({ id: 'concept', call_id: 'call', call: { title: 'Research call' }, title: 'Study', screening: { decision: 'PASS' }, proponent: { id: 'owner', first_name: 'Owner', email: 'owner@example.org' }, detail: { id: 'detail', status: 'PENDING_ASSIGNMENT', detailed_file_url: 'https://example.supabase.co/storage/v1/object/sign/proposals/manuscript.docx' }, ...extra });

test('reply window closes at exactly 48 hours; only unanswered or proxy cases may be invited again', () => {
  const invitation = sent();
  const before = new Date('2026-11-10T05:39:59.999Z');
  const deadline = new Date('2026-11-10T05:40:00Z');
  assert.deepEqual(invitationResponse(invitation, before), { round: 1, replyDeadline: deadline.toISOString(), status: 'AWAITING_REPLY', canReply: true, canReinvite: false });
  assert.equal(invitationResponse(invitation, deadline).status, 'NO_REPLY');
  assert.equal(invitationResponse(invitation, deadline).canReinvite, true);
  assert.equal(invitationResponse(invitation, deadline).canReply, false);
  for (const status of ['not_sent', 'failed', 'sending', 'uncertain']) {
    const state = invitationResponse({ ...invitation, recipients: [{ ...invitation.recipients[0], status }] }, deadline);
    assert.equal(state.canReinvite, false); assert.equal(state.canReply, false); assert.equal(state.replyDeadline, null);
  }
  for (const field of ['confirmed_at', 'declined_at']) {
    const state = invitationResponse({ ...invitation, [field]: before.toISOString() }, deadline);
    assert.equal(state.canReinvite, false); assert.equal(state.canReply, false);
  }
  for (const status of ['PENDING', 'APPROVED', 'REJECTED']) {
    const state = invitationResponse({ ...invitation, proxy_requests: [{ status, invitation_round: 1 }] }, deadline);
    assert.equal(state.status, `PROXY_${status}`); assert.equal(state.canReinvite, true);
  }
  assert.equal(invitationResponse({ ...invitation, round_number: 2, proxy_requests: [{ status: 'APPROVED', invitation_round: 1 }] }, before).canReply, true);
});

test('call readiness groups every passer by call and counts only real detailed manuscripts', async () => {
  const rows = [concept(), concept({ id: 'missing', detail: null }), concept({ id: 'other', call_id: 'other' })];
  const items = queries.toAihrConcepts(rows);
  assert.deepEqual(items[0].callReadiness, { passed: 2, submitted: 1, ready: false });
  assert.deepEqual(items[2].callReadiness, { passed: 1, submitted: 1, ready: true });
  const proxyHistory = queries.toAihrConcept(concept({ invitation: { ...sent(), round_number: 2, proxy_requests: [{ status: 'APPROVED', invitation_round: 1 }] } })).invitation;
  assert.equal(proxyHistory.proxy_requests.length, 0); assert.equal(proxyHistory.proxy_history.length, 1);
  let page = 0; const filters = [];
  const q = { select: () => q, eq(k, v) { filters.push([k,v]); return q; }, order: () => q, range: async () => ({ data: page++ ? [{ id: 'last', detail: null }] : Array.from({ length: 500 }, () => ({ detail: concept().detail })) }) };
  await assert.rejects(queries.assertCallReady({ from: () => q }, 'call'), { status: 409 });
  assert.equal(page, 2); assert.ok(filters.some(([k,v]) => k === 'call_id' && v === 'call'));
  q.range = async () => ({ data: [{ detail: concept().detail }] });
  await queries.assertCallReady({ from: () => q }, 'call');
  q.range = async () => ({ data: [] });
  await assert.rejects(queries.assertCallReady({ from: () => q }, 'call'), { status: 409 });
});

test('individual drafts remain allowed while bulk prepare and send check call readiness before writes or mail', async (t) => {
  t.mock.method(queries, 'loadAihrConcept', async () => concept());
  let checks = 0;
  t.mock.method(queries, 'assertCallReady', async () => { checks++; throw Object.assign(new Error('Missing manuscript'), { status: 409 }); });
  const args = { conceptId: 'concept', actorId: 'staff', body: { eventDate: '2999-01-01', eventTime: '10:00', venue: 'Hall' } };
  let writes = 0;
  const q = { insert(v) { writes++; return { select: () => ({ single: async () => ({ data: v }) }) }; } };
  await saveInvitation({ from: () => q }, args);
  assert.equal(checks, 0); assert.equal(writes, 1);
  await assert.rejects(saveInvitation({}, { ...args, body: { ...args.body, allPassers: true } }), { status: 409 });
  await assert.rejects(sendInvitationRecipient({}, { ...args, body: { allPassers: true } }, { sendNotificationEmail() { throw new Error('Unexpected mail'); } }), { status: 409 });
  assert.equal(checks, 2);
});

test('new invitation rounds require expiry, qualification, version matching and an atomic database action', async (t) => {
  const invitation = { ...sent(), recipients: [{ ...sent().recipients[0], sentAt: '2000-01-01T00:00:00Z' }] };
  t.mock.method(queries, 'loadAihrConcept', async () => concept({ invitation }));
  const args = { conceptId: 'concept', actorId: 'staff', body: { restart: true, expectedVersion: 'version', eventDate: '2999-01-01', eventTime: '10:00', venue: 'Hall' } };
  let parameters;
  const db = { rpc: async (name, p) => { assert.equal(name, 'rpdu_restart_aihr_invitation'); parameters = p; return { data: [{ round_number: 2 }] }; } };
  assert.equal((await saveInvitation(db, args)).round_number, 2); assert.equal(parameters.p_version, 'version');
  db.rpc = async () => ({ data: [] });
  await assert.rejects(saveInvitation(db, args), { status: 409 });
  await assert.rejects(saveInvitation(db, { ...args, body: { ...args.body, expectedVersion: 'stale' } }), { status: 409 });
  invitation.confirmed_at = '2000-01-01T01:00:00Z';
  await assert.rejects(saveInvitation(db, args), { status: 409 });
});

test('responses use authenticated ownership and version parameters; old history hides dispatch identities', async () => {
  let parameters;
  const db = { rpc: async (_, p) => { parameters = p; return { data: null }; } };
  const result = await replyToInvitation(db, { conceptId: 'concept', userId: 'authenticated', body: { response: 'CONFIRMED', expectedVersion: 'version', userId: 'forged' } });
  assert.deepEqual(result, { response: 'CONFIRMED' });
  assert.equal(parameters.p_user_id, 'authenticated'); assert.equal(parameters.p_response, 'CONFIRMED');
  await assert.rejects(replyToInvitation(db, { body: { response: 'APPROVED' } }), { status: 400 });
  await assert.rejects(replyToInvitation(db, { body: { response: 'CONFIRMED' } }), { status: 409 });
  assert.deepEqual(safeHistory({ history: [{ round_number: 1, event_date: '2026-11-08', recipients: [{ email: 'private@example.org' }], updated_by: 'staff' }] }), [{ round: 1, eventDate: '2026-11-08', eventTime: undefined, venue: undefined, confirmedAt: null, declinedAt: null }]);
});

test('decline and invalid attendance replies are rejected before any database call', async () => {
  let calls = 0;
  const db = { rpc: async () => { calls++; return { data: null }; } };
  for (const response of ['DECLINED', 'APPROVED', 'PROXY_PENDING', '', null, undefined]) {
    await assert.rejects(replyToInvitation(db, { conceptId: 'concept', userId: 'owner', body: { response, expectedVersion: 'version' } }), { status: 400 });
  }
  assert.equal(calls, 0);
  const legacy = invitationResponse({ ...sent(), declined_at: '2026-11-08T06:00:00Z' }, new Date('2026-11-08T07:00:00Z'));
  assert.equal(legacy.status, 'DECLINED');
  assert.equal(legacy.canReply, false);
});

test('proxy replies reject expired windows and confirmations before uploads or inserts', async (t) => {
  const invitation = { ...sent(), recipients: [{ ...sent().recipients[0], sentAt: '2000-01-01T00:00:00Z' }] };
  t.mock.method(queries, 'loadAihrConcept', async () => concept({ invitation }));
  await assert.rejects(requestProxy({}, { conceptId: 'concept', userId: 'owner', body: {} }), { status: 409 });
});
