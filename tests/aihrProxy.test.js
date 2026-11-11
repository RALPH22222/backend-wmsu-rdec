const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.SUPABASE_URL = 'https://example.supabase.co';
const queries = require('../src/services/aihrQueries');
const { listMyInvitations, requestProxy, submitPresentation, decideProxy } = require('../src/services/aihrProxy');
const { saveInvitation } = require('../src/services/aihrInvitation');
const rules = require('../src/services/aihrRules');
const { localDate } = require('../src/utils/callWindow');

const invitation = () => ({ proponent_id: 'owner', recipients: [{ status: 'sent', sentAt: new Date().toISOString(), messageId: 'id' }], proxy_requests: [] });
const row = () => ({ proponent: { id: 'owner', first_name: 'Owner', email: 'owner@example.org' }, screening: { decision: 'PASS' }, detail: { status: 'PENDING_ASSIGNMENT', detailed_file_url: 'https://example.supabase.co/storage/v1/object/sign/proposals/a.pdf' }, invitation: invitation() });

test('only qualified concepts without an AIHR result can be invited, and recipient replacement is ignored', async (t) => {
  for (const change of [{ screeningDecision: 'FAIL' }, { detailedSubmitted: false }, { verdict: 'PASS' }, { technicalStarted: true }, { hasDecision: true }]) {
    assert.equal(rules.canInviteProponent({ screeningDecision: 'PASS', detailedSubmitted: true, ...change }).ok, false);
  }
  const concept = { ...row(), invitation: null, title: 'Study' };
  t.mock.method(queries, 'loadAihrConcept', async () => concept);
  let saved;
  const q = { insert(value) { saved = value; return q; }, select: () => q, single: async () => ({ data: saved }) };
  await saveInvitation({ from: () => q }, { conceptId: 'concept', actorId: 'staff', body: { eventDate: localDate(new Date()), eventTime: '10:00', venue: 'Hall', recipients: [{ name: 'Forged', email: 'other@example.org' }], proponent_id: 'other' } });
  assert.equal(saved.proponent_id, 'owner');
  assert.equal(saved.recipients.length, 1);
  assert.equal(saved.recipients[0].email, 'owner@example.org');
});

test('proponents cannot request another owner’s proxy, use an unsent invitation, or forge approval', async (t) => {
  let concept = row();
  t.mock.method(queries, 'loadAihrConcept', async () => concept);
  const args = { conceptId: 'concept', userId: 'owner', body: { proxyName: 'Proxy Person', proxyPosition: 'Research assistant', reason: 'Official travel conflict', status: 'APPROVED', decided_by: 'owner' } };
  const noDb = { from() { throw new Error('Unexpected write'); } };
  await assert.rejects(requestProxy(noDb, { ...args, userId: 'someone-else' }), { status: 404 });
  concept.invitation.recipients[0].status = 'not_sent';
  await assert.rejects(requestProxy(noDb, args), { status: 404 });
  concept = row();
  await assert.rejects(requestProxy(noDb, { ...args, body: { proxyName: 'Person', proxyPosition: '' } }), { status: 400 });
  let saved;
  const q = { insert(v) { saved = v; return q; }, select: () => q, single: async () => ({ data: saved }) };
  await requestProxy({ from: () => q }, args);
  assert.equal(saved.status, 'PENDING'); assert.equal(saved.requested_by, 'owner'); assert.equal(saved.decided_by, undefined);
  assert.equal(saved.reason_text, args.body.reason);
  concept.invitation.proxy_requests = [{ status: 'PENDING' }];
  await assert.rejects(requestProxy(noDb, args), { status: 409 });
  concept.invitation.proxy_requests = [{ status: 'APPROVED' }];
  await assert.rejects(requestProxy(noDb, args), { status: 409 });
  concept = { ...row(), aihr: { verdict: 'PASS' } };
  await assert.rejects(requestProxy(noDb, args), { status: 409 });
});

test('my invitations query filters ownership and strips recipient delivery and staff-only data', async () => {
  const filters = [];
  const q = { select: () => q, eq(k, v) { filters.push([k, v]); return q; }, order: async () => ({ data: [
    { ...invitation(), concept_proposal_id: 'c', title: 'Study', event_date: '2026-11-03', event_time: '10:00', venue: 'Hall', concept: { proponent_id: 'owner' } },
    { ...invitation(), recipients: [{ status: 'not_sent' }] },
  ] }) };
  const items = await listMyInvitations({ from: () => q }, 'owner');
  assert.deepEqual(filters, [['proponent_id', 'owner'], ['concept.proponent_id', 'owner']]);
  assert.equal(items.length, 1); assert.equal(items[0].canRequestProxy, true);
  assert.equal(items[0].recipients, undefined); assert.equal(items[0].proponent_id, undefined);
});

test('proxy decisions only update a pending request and handle concurrent decisions', async () => {
  const filters = []; let updates = 0; let change;
  const q = { update(v) { change = v; return q; }, eq(k, v) { filters.push([k, v]); return q; }, select: () => q, maybeSingle: async () => ({ data: updates++ ? null : { ...change, id: 'request' } }) };
  const db = { from: () => q };
  const args = { requestId: 'request', actorId: 'staff', body: { status: 'APPROVED' } };
  await decideProxy(db, args);
  assert.deepEqual(filters, [['id', 'request'], ['status', 'PENDING']]);
  assert.equal(change.decided_by, 'staff');
  await assert.rejects(decideProxy(db, args), { status: 409 });
  await assert.rejects(decideProxy(db, { ...args, body: { status: 'PENDING' } }), { status: 400 });
});

test('proxy requests need text or PDF; reject forged and invalid attachments before upload and clean rejected inserts', async (t) => {
  t.mock.method(queries, 'loadAihrConcept', async () => row());
  const storage = require('../src/services/pipelineStorage');
  let uploads = 0;
  t.mock.method(storage, 'storeProxyReason', async () => { uploads++; return 'https://example.supabase.co/storage/v1/object/sign/aihr-proxy-reasons/c/real.pdf'; });
  const args = { conceptId: 'concept', userId: 'owner', body: { proxyName: 'Person', proxyPosition: 'Assistant', reason_file_url: 'https://forged.example/reason.pdf' } };
  const noDb = { from() { throw new Error('Unexpected write'); } };
  await assert.rejects(requestProxy(noDb, args), { status: 400 });
  const pdf = { originalname: 'reason.pdf', mimetype: 'application/pdf', buffer: Buffer.from('%PDF-1.4\nFictional test document\n%%EOF') };
  for (const file of [{ ...pdf, originalname: 'reason.doc' }, { ...pdf, mimetype: 'text/html' }, { ...pdf, buffer: Buffer.from('<script>bad</script>') }, { ...pdf, buffer: Buffer.alloc(16 * 1024 * 1024) }]) {
    await assert.rejects(requestProxy(noDb, { ...args, file }), { status: 400 });
  }
  await assert.rejects(requestProxy(noDb, { ...args, body: { ...args.body, reason: 'x'.repeat(5001) } }), { status: 400 });
  assert.equal(uploads, 0);
  let saved;
  const q = { insert(value) { saved = value; return q; }, select: () => q, single: async () => ({ data: saved }) };
  await requestProxy({ from: () => q }, { ...args, file: pdf });
  assert.equal(uploads, 1); assert.equal(saved.reason_text, ''); assert.equal(saved.reason_file_size, pdf.buffer.length);
  assert.match(saved.reason_file_url, /aihr-proxy-reasons/); assert.equal(saved.reason_file_name, 'reason.pdf');
  let cleaned;
  t.mock.method(storage, 'removeStoredFiles', async (_, urls) => { cleaned = urls; });
  q.single = async () => ({ error: { code: '23505' } });
  await assert.rejects(requestProxy({ from: () => q }, { ...args, file: pdf }), { status: 409 });
  assert.equal(cleaned.length, 1);
});

test('private reason URLs are refreshed from stored paths on authorized responses', async () => {
  const { refreshDocumentUrls } = require('../src/services/pipelineStorage');
  const calls = [];
  const db = { storage: { from(bucket) { return { async createSignedUrl(path, ttl) { calls.push({ bucket, path, ttl }); return { data: { signedUrl: 'https://example.supabase.co/fresh-private-link' } }; } }; } } };
  const result = await refreshDocumentUrls(db, {
    proxyRequests: [{ reason_file_url: 'https://example.supabase.co/storage/v1/object/sign/aihr-proxy-reasons/concept/file.pdf?token=expired' }],
    presentationFileUrl: 'https://example.supabase.co/storage/v1/object/sign/proposals/concepts/concept/aihr-presentation.pptx?token=expired',
    invitation: { presentation_file_url: 'https://example.supabase.co/storage/v1/object/sign/proposals/concepts/concept/aihr-presentation.pptx?token=expired' },
  });
  assert.equal(result.proxyRequests[0].reason_file_url, 'https://example.supabase.co/fresh-private-link');
  assert.equal(result.presentationFileUrl, 'https://example.supabase.co/fresh-private-link');
  assert.equal(result.invitation.presentation_file_url, 'https://example.supabase.co/fresh-private-link');
  assert.deepEqual(calls, [
    { bucket: 'aihr-proxy-reasons', path: 'concept/file.pdf', ttl: 3600 },
    { bucket: 'proposals', path: 'concepts/concept/aihr-presentation.pptx', ttl: 3600 },
  ]);
});

test('presentation submission accepts valid PPTX, PPT, and PDF decks, replaces older files, and cleans up failed updates', async (t) => {
  let concept = { ...row(), invitation: { ...invitation(), version: 'v1', presentation_file_url: 'https://example.supabase.co/storage/v1/object/sign/proposals/concepts/concept/old.pptx' } };
  t.mock.method(queries, 'loadAihrConcept', async () => concept);
  const storage = require('../src/services/pipelineStorage');
  let uploads = 0;
  let removed = [];
  t.mock.method(storage, 'storeConceptFile', async (_, id, kind, file) => {
    uploads++;
    assert.equal(id, 'concept');
    assert.equal(kind, 'aihr-presentation');
    return `https://example.supabase.co/storage/v1/object/sign/proposals/concepts/concept/new-${uploads}-${file.originalname}`;
  });
  t.mock.method(storage, 'removeStoredFiles', async (_, urls) => { removed.push(...urls); });

  const pptx = {
    originalname: 'deck.pptx',
    mimetype: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    buffer: Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('pptx-content')]),
  };
  const ppt = {
    originalname: 'legacy.ppt',
    mimetype: 'application/vnd.ms-powerpoint',
    buffer: Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.from('ppt-content')]),
  };
  const pdf = {
    originalname: 'slides.pdf',
    mimetype: 'application/pdf',
    buffer: Buffer.from('%PDF-1.4\nslide deck\n%%EOF'),
  };

  const noDb = { from() { throw new Error('Unexpected write'); } };
  await assert.rejects(submitPresentation(noDb, { conceptId: 'concept', userId: 'other', file: pptx }), { status: 404 });
  for (const invalid of [
    null,
    { ...pptx, originalname: 'deck.pdf' },
    { ...pptx, buffer: Buffer.from('not-a-zip') },
    { ...ppt, buffer: Buffer.from('not-ole2') },
    { ...pdf, buffer: Buffer.from('not-pdf') },
    { ...pptx, buffer: Buffer.alloc(16 * 1024 * 1024) },
  ]) {
    await assert.rejects(submitPresentation(noDb, { conceptId: 'concept', userId: 'owner', file: invalid }), { status: 400 });
  }
  assert.equal(uploads, 0);

  let updated;
  const filters = [];
  const q = {
    update(v) { updated = v; return q; },
    eq(k, v) { filters.push([k, v]); return q; },
    select: () => q,
    maybeSingle: async () => ({ data: updated }),
  };
  for (const validFile of [pptx, ppt, pdf]) {
    const saved = await submitPresentation({ from: () => q }, { conceptId: 'concept', userId: 'owner', file: validFile });
    assert.equal(saved.presentationFileName, validFile.originalname);
    assert.equal(saved.presentationFileSize, validFile.buffer.length);
    assert.match(saved.presentationFileUrl, /proposals\/concepts\/concept/);
  }
  assert.equal(uploads, 3);
  assert.ok(removed.includes('https://example.supabase.co/storage/v1/object/sign/proposals/concepts/concept/old.pptx'));
  assert.deepEqual(filters.slice(0, 2), [['concept_proposal_id', 'concept'], ['version', 'v1']]);

  removed = [];
  q.maybeSingle = async () => ({ data: null });
  await assert.rejects(submitPresentation({ from: () => q }, { conceptId: 'concept', userId: 'owner', file: pptx }), { status: 409 });
  assert.equal(removed.length, 1);
  assert.match(removed[0], /new-4-deck\.pptx/);

  const expiredRecipients = [{ status: 'sent', sentAt: '2000-01-01T00:00:00Z', messageId: 'id' }];
  concept = { ...row(), invitation: { ...invitation(), version: 'v2', recipients: expiredRecipients } };
  await assert.rejects(submitPresentation(noDb, { conceptId: 'concept', userId: 'owner', file: pptx }), { status: 409 });
  concept.invitation.proxy_requests = [{ status: 'REJECTED', invitation_round: 1 }];
  await assert.rejects(submitPresentation(noDb, { conceptId: 'concept', userId: 'owner', file: pptx }), { status: 409 });

  q.maybeSingle = async () => ({ data: updated });
  concept.invitation.confirmed_at = '2000-01-01T01:00:00Z';
  await submitPresentation({ from: () => q }, { conceptId: 'concept', userId: 'owner', file: pptx });
  assert.equal(uploads, 5);
  concept.invitation.confirmed_at = null;
  concept.invitation.proxy_requests = [{ status: 'APPROVED', invitation_round: 1 }];
  await submitPresentation({ from: () => q }, { conceptId: 'concept', userId: 'owner', file: pptx });
  assert.equal(uploads, 6);

  concept = { ...row(), aihr: { verdict: 'PASS' } };
  await assert.rejects(submitPresentation(noDb, { conceptId: 'concept', userId: 'owner', file: pptx }), { status: 409 });
});
