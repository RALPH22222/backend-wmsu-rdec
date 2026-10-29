const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_ANON_KEY = 'test-anon-key';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';

const { listReceivedExternalFundingRequests, getExternalFundingDocumentUrl } = require('../src/services/externalFundingQueries');
const requestId = '00000000-0000-4000-8000-000000000001';
const row = {
  id: requestId, proponent_id: 'owner', request_form_name: 'form.docx', approval_letter_name: 'approval.pdf', status: 'SUBMITTED', submitted_at: '2026-10-21T01:00:00Z',
  request_form_path: `external-funding/${requestId}/request-form.docx`, approval_letter_path: `external-funding/${requestId}/approval-letter.pdf`, manuscript_path: `external-funding/${requestId}/manuscript.pdf`,
  proponent: { first_name: 'Ana', middle_name: null, last_name: 'Cruz', suffix: null, email: 'ana@example.org', departments: { name: 'College of Science' } },
};

function fixture({ missing = false, storageError = null, queryError = null } = {}) {
  const selections = [], signed = [];
  const db = {
    from(table) {
      assert.equal(table, 'external_funding_requests');
      const query = {
        select(columns) { selections.push(columns); return query; },
        order() { return query; },
        eq(key, id) { assert.equal(key, 'id'); assert.equal(id, requestId); return query; },
        maybeSingle: async () => ({ data: missing ? null : row, error: queryError }),
        then: (resolve, reject) => Promise.resolve({ data: [row], error: queryError }).then(resolve, reject),
      };
      return query;
    },
    storage: { from(bucket) {
      assert.equal(bucket, 'proposals');
      return { createSignedUrl: async (path, ttl) => {
        signed.push({ path, ttl });
        return { data: storageError ? null : { signedUrl: `https://storage.example.org/${path}?signature=temporary` }, error: storageError };
      } };
    } },
  };
  return { db, selections, signed };
}

test('received request list includes proponent details without fetching or exposing private document paths', async () => {
  const f = fixture();
  const result = await listReceivedExternalFundingRequests(f.db);
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].proponent, { id: 'owner', name: 'Ana Cruz', email: 'ana@example.org', department: 'College of Science' });
  assert.equal(result[0].requestFormName, 'form.docx');
  assert.equal(result[0].status, 'SUBMITTED');
  assert.deepEqual(f.signed, []);
  assert.ok(!f.selections[0].includes('request_form_path'));
  assert.ok(!JSON.stringify(result).includes('external-funding/'));
});

test('opening a document signs only the requested file for one hour', async () => {
  const f = fixture();
  for (const kind of ['request-form', 'approval-letter', 'manuscript']) assert.match(await getExternalFundingDocumentUrl(f.db, requestId, kind), /^https:\/\//);
  assert.deepEqual(f.selections, ['request_form_path', 'approval_letter_path', 'manuscript_path']);
  assert.deepEqual(f.signed, [{ path: row.request_form_path, ttl: 3600 }, { path: row.approval_letter_path, ttl: 3600 }, { path: row.manuscript_path, ttl: 3600 }]);
});

test('invalid request IDs or document types never access the database', async () => {
  const db = { from() { assert.fail('Invalid input reached the database'); } };
  for (const [id, kind] of [['bad-id', 'request-form'], [requestId, 'other-file'], [requestId, '__proto__']]) {
    await assert.rejects(getExternalFundingDocumentUrl(db, id, kind), { status: 400 });
  }
});

test('missing requests and storage failures return recoverable errors', async () => {
  const missing = fixture({ missing: true });
  await assert.rejects(getExternalFundingDocumentUrl(missing.db, requestId, 'request-form'), { status: 404 });
  assert.deepEqual(missing.signed, []);
  const failed = fixture({ storageError: new Error('Storage unavailable') });
  await assert.rejects(getExternalFundingDocumentUrl(failed.db, requestId, 'approval-letter'), { status: 503 });
  const queryError = new Error('Database unavailable');
  await assert.rejects(listReceivedExternalFundingRequests(fixture({ queryError }).db), queryError);
});

test('pipeline routes allow only RPDU/Admin to receive requests and open documents', async (t) => {
  const express = require('express');
  const auth = require('../src/middlewares/auth/requireAuth');
  const supabase = require('../src/config/supabase');
  const f = fixture();
  const roles = { staff: 'RPDU', admin: 'ADMIN', owner: 'PROPONENT', evaluator: 'EVALUATOR' };
  t.mock.method(auth, 'requireAuthWithoutCallWindow', (req, res, next) => {
    const id = req.headers.authorization?.replace('Bearer ', '');
    if (!roles[id]) return res.status(401).json({ success: false });
    req.user = { id };
    next();
  });
  t.mock.method(supabase.admin, 'from', (table) => {
    if (table !== 'users') return f.db.from(table);
    let id;
    const query = { select() { return query; }, eq(key, value) { id = value; return query; }, maybeSingle: async () => ({ data: { role: roles[id] } }) };
    return query;
  });
  t.mock.method(supabase.admin.storage, 'from', f.db.storage.from);
  const app = express();
  app.use('/pipeline', require('../src/routes/pipeline'));
  app.use((error, req, res, next) => res.status(error.status || 500).json({ success: false, message: error.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve, reject) => { server.closeAllConnections(); server.close((error) => error ? reject(error) : resolve()); }));
  const base = `http://127.0.0.1:${server.address().port}/pipeline/external-funding-requests`;

  for (const [id, expected] of [['staff', 200], ['admin', 200], ['owner', 403], ['evaluator', 403], ['', 401]]) {
    const headers = id ? { Authorization: `Bearer ${id}` } : {};
    const response = await fetch(`${base}/received`, { headers });
    assert.equal(response.status, expected, `${id || 'anonymous'} list access`);
    if (expected === 200) assert.equal((await response.json()).data[0].proponent.name, 'Ana Cruz');
  }
  assert.equal(f.signed.length, 0, 'Loading the list must not generate document links');
  for (const [id, expected] of [['staff', 200], ['admin', 200], ['owner', 403], ['evaluator', 403], ['', 401]]) {
    const response = await fetch(`${base}/${requestId}/documents/manuscript`, { headers: id ? { Authorization: `Bearer ${id}` } : {} });
    assert.equal(response.status, expected, `${id || 'anonymous'} document access`);
  }
  assert.equal(f.signed.length, 2);
  const proponentRoute = await fetch(base, { headers: { Authorization: 'Bearer staff' } });
  assert.equal(proponentRoute.status, 403, 'The existing proponent-only endpoint stays restricted');
});
