const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_ANON_KEY = 'test-anon-key';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';

const { refreshDocumentUrls, storeProposalFile, storeReviewFile, storeConceptFile, SIGNED_URL_TTL_SECONDS } = require('../src/services/pipelineStorage');
const origin = process.env.SUPABASE_URL;

function storageFixture({ uploadError = null, signError = null } = {}) {
  const uploads = [], signatures = [];
  return {
    uploads, signatures,
    db: { storage: { from(bucket) {
      return {
        async upload(path, buffer, options) { uploads.push({ bucket, path, buffer, options }); return { error: uploadError }; },
        async createSignedUrl(path, ttl) {
          signatures.push({ bucket, path, ttl });
          return { data: signError ? null : { signedUrl: `${origin}/storage/v1/object/sign/${bucket}/${path}?token=fresh` }, error: signError };
        },
      };
    } } },
  };
}

test('authorized response refreshes expired document links without altering durable graph data', async () => {
  const f = storageFixture();
  const oldUrl = `${origin}/storage/v1/object/sign/proposals/proposal-1/manuscript.pdf?token=expired`;
  const value = { manuscriptUrl: oldUrl, revisions: [{ revisedFileUrl: oldUrl, revisionHistoryFileUrl: `${origin}/storage/v1/object/public/proposals/proposal-1/history%20one.docx` }] };
  const original = structuredClone(value);
  const result = await refreshDocumentUrls(f.db, value);
  assert.equal(result.manuscriptUrl, `${origin}/storage/v1/object/sign/proposals/proposal-1/manuscript.pdf?token=fresh`);
  assert.equal(result.revisions[0].revisedFileUrl, result.manuscriptUrl);
  assert.deepEqual(value, original);
  assert.deepEqual(f.signatures, [
    { bucket: 'proposals', path: 'proposal-1/manuscript.pdf', ttl: 3600 },
    { bucket: 'proposals', path: 'proposal-1/history one.docx', ttl: 3600 },
  ]);
});

test('notes and unrelated origins/buckets never become a document-signing oracle', async () => {
  const f = storageFixture();
  const target = `${origin}/storage/v1/object/sign/proposals/other-owner/private.pdf?token=old`;
  const value = {
    notes: target, clarifications: [{ body: target }],
    manuscriptUrl: 'https://attacker.example/storage/v1/object/sign/proposals/other-owner/private.pdf',
    fileUrl: `${origin}/storage/v1/object/public/templates/form.docx`,
    actionSheetUrl: 'javascript:alert(1)',
  };
  assert.deepEqual(await refreshDocumentUrls(f.db, value), value);
  assert.deepEqual(f.signatures, []);
});

test('invalid stored paths and Storage failures do not fall back to stale bearer links', async () => {
  for (const path of ['proposal-1/%252e%252e/private.pdf', 'proposal-1/%00file.pdf', 'proposal-1/%5cprivate.pdf', 'proposal-1/%ZZ.pdf']) {
    const f = storageFixture();
    await assert.rejects(refreshDocumentUrls(f.db, { manuscriptUrl: `${origin}/storage/v1/object/sign/proposals/${path}` }), { status: 503 });
    assert.deepEqual(f.signatures, []);
  }
  const f = storageFixture({ signError: new Error('Storage unavailable') });
  await assert.rejects(refreshDocumentUrls(f.db, { assessmentFileUrl: `${origin}/storage/v1/object/sign/reviews/review-1/form.pdf?token=old` }), { status: 503 });
});

test('document uploads use supported image extensions, unique object paths, and one-hour signatures', async () => {
  const f = storageFixture();
  for (const [mime, extension] of [['image/jpeg', '.jpg'], ['image/png', '.png'], ['image/webp', '.webp'], ['image/gif', '.gif'], ['application/pdf', '.pdf']]) {
    const file = { mimetype: mime, originalname: `private-name${extension}`, buffer: Buffer.from('file') };
    await storeProposalFile(f.db, 'proposal-1', 'manuscript', file);
    assert.ok(f.uploads.at(-1).path.endsWith(extension));
    assert.equal(f.uploads.at(-1).path.includes('private-name'), false);
    assert.equal(f.uploads.at(-1).options.upsert, false);
  }
  await storeReviewFile(f.db, 'review-1', 2, 'assessment', { mimetype: 'application/msword', buffer: Buffer.from('file') });
  await storeConceptFile(f.db, 'concept-1', 'aihr-scoresheet', { mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: Buffer.from('file') });
  assert.equal(SIGNED_URL_TTL_SECONDS, 3600);
  assert.ok(f.signatures.every((entry) => entry.ttl === 3600));
  assert.throws(() => storeProposalFile(f.db, 'p', 'manuscript', { mimetype: 'image/svg+xml' }), { status: 400 });
  const failed = storageFixture({ uploadError: new Error('Storage unavailable') });
  await assert.rejects(storeProposalFile(failed.db, 'p', 'manuscript', { mimetype: 'application/pdf', buffer: Buffer.from('file') }), { status: 503 });
  assert.equal(failed.signatures.length, 0);
});

test('revision check allows trusted RPDU Head/Admin, rejects staff and forged client flags, while staff can still read', async (t) => {
  const express = require('express');
  const auth = require('../src/middlewares/auth/requireAuth');
  const supabase = require('../src/config/supabase');
  const actions = require('../src/services/pipelineActions');
  const queries = require('../src/services/pipelineQueries');
  const identities = {
    staff: { role: 'RPDU', is_rpdu_head: false }, head: { role: 'RPDU', is_rpdu_head: true },
    admin: { role: 'ADMIN', is_rpdu_head: false }, owner: { role: 'PROPONENT', is_rpdu_head: true },
    evaluator: { role: 'EVALUATOR', is_rpdu_head: true },
  };
  t.mock.method(auth, 'requireAuth', (req, res, next) => {
    const id = req.headers.authorization?.replace('Bearer ', '');
    if (!identities[id]) return res.status(401).json({ success: false });
    req.user = { id, user_metadata: { is_rpdu_head: true } };
    next();
  });
  t.mock.method(supabase.admin, 'from', (table) => {
    assert.equal(table, 'users');
    let id;
    const query = { select(columns) { assert.ok(columns.includes('is_rpdu_head')); return query; }, eq(key, value) { id = value; return query; }, maybeSingle: async () => ({ data: identities[id], error: null }) };
    return query;
  });
  const checked = [];
  t.mock.method(actions, 'checkRevision', async (db, input) => { checked.push(input); return { id: input.proposalId, revisions: [] }; });
  t.mock.method(queries, 'listProposalGraphs', async () => []);
  t.mock.method(queries, 'loadProposalGraph', async () => ({ id: 'proposal', revisions: [] }));
  t.mock.method(queries, 'toRpduProposal', (row) => row);
  const routerPath = require.resolve('../src/routes/pipeline/rpduRoutes');
  delete require.cache[routerPath];
  t.after(() => { delete require.cache[routerPath]; });
  const app = express();
  app.use(express.json());
  app.use('/pipeline', require(routerPath));
  app.use((error, req, res, next) => res.status(error.status || 500).json({ success: false, message: error.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve, reject) => { server.closeAllConnections(); server.close((error) => error ? reject(error) : resolve()); }));
  const base = `http://127.0.0.1:${server.address().port}/pipeline/proposals/00000000-0000-4000-8000-000000000001`;
  for (const [id, expected] of [['staff', 403], ['owner', 403], ['evaluator', 403], ['head', 200], ['admin', 200], ['', 401]]) {
    const response = await fetch(`${base}/revisions/00000000-0000-4000-8000-000000000002/check`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json', ...(id ? { Authorization: `Bearer ${id}` } : {}) },
      body: JSON.stringify({ checked: true, is_rpdu_head: true, role: 'ADMIN' }),
    });
    assert.equal(response.status, expected, `${id || 'anonymous'} revision check`);
    if (expected === 200) assert.equal((await response.json()).data.canCheckRevision, true);
  }
  assert.deepEqual(checked.map((input) => input.actorId), ['head', 'admin']);
  for (const id of ['staff', 'head', 'admin']) {
    const response = await fetch(base, { headers: { Authorization: `Bearer ${id}` } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).data.canCheckRevision, id !== 'staff');
  }
});
