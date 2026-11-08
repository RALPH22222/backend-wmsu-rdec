const { test } = require('node:test');
const assert = require('node:assert/strict');
const JSZip = require('jszip');
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_ANON_KEY = 'test-anon-key';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';
const { DOCX_MIME, downloadOfficialForm } = require('../src/services/officialForms');

const sampleDocx = async () => new JSZip().file('[Content_Types].xml', '<Types/>').file('word/document.xml', '<document/>').generateAsync({ type: 'nodebuffer' });

test('official forms require an approved key and genuine DOCX ZIP entries, and report missing uploads without internal storage details', async () => {
  const good = await sampleDocx();
  let downloadCount = 0;
  const fixture = (data, error) => ({ storage: { from(bucket) {
    assert.equal(bucket, 'rpdu-official-forms');
    return { download: async () => { downloadCount++; return { data, error }; } };
  } } });
  assert.deepEqual(await downloadOfficialForm(fixture(new Blob([good])), 'proposal-assessment-institutional.docx', 'Institutional assessment'), good);
  for (const error of [{ statusCode: '404' }, { statusCode: 400, message: 'Object not found' }, { status: 400, error: 'not_found' }]) {
    await assert.rejects(downloadOfficialForm(fixture(null, error), 'revision-history-fr-009-01.docx', 'Revision History'), (failure) => {
      assert.equal(failure.status, 409);
      assert.match(failure.message, /Contact RPDU/);
      assert.equal(failure.message.includes('rpdu-official-forms'), false);
      return true;
    });
  }
  await assert.rejects(downloadOfficialForm(fixture(null, { statusCode: 503 }), 'proposal-assessment-outsource.docx', 'Outsource assessment'), { status: 503 });
  for (const bytes of [Buffer.from('not DOCX'), Buffer.from([0x50, 0x4b, 0x03, 0x04]), await new JSZip().file('other.txt', 'other').generateAsync({ type: 'nodebuffer' })]) {
    await assert.rejects(downloadOfficialForm(fixture(new Blob([bytes])), 'proposal-assessment-outsource.docx', 'Outsource assessment'), { status: 409 });
  }
  for (const size of [0, 15 * 1024 * 1024 + 1]) {
    await assert.rejects(downloadOfficialForm(fixture({ size, arrayBuffer() { assert.fail('Invalid size must not be read'); } }), 'revision-history-fr-009-01.docx', 'Revision History'), { status: 409 });
  }
  const before = downloadCount;
  await assert.rejects(downloadOfficialForm(fixture(new Blob([good])), '../private.docx', 'Other'), { status: 400 });
  assert.equal(downloadCount, before);
});

test('only an assigned accepted evaluator downloads the stored classification template, with a final assignment recheck', async (t) => {
  const express = require('express');
  const auth = require('../src/middlewares/auth/requireAuth');
  const supabase = require('../src/config/supabase');
  const roles = { mine: 'EVALUATOR', other: 'EVALUATOR', staff: 'RPDU', owner: 'PROPONENT' };
  const reviewId = '00000000-0000-4000-8000-000000000001';
  let assignment = { id: reviewId, evaluator_id: 'mine', accepted_at: '2026-10-26T00:00:00Z', nda_file_url: 'https://example.supabase.co/storage/v1/object/sign/reviews/nda.pdf', nda_uploaded_at: '2026-10-27T00:00:00Z', nda_check_outcome: 'VERIFIED', proposal: { funding_classification: 'INSTITUTIONAL' } };
  let unavailable = false;
  let removeDuringDownload = false;
  const downloads = [], assignmentQueries = [];
  const good = await sampleDocx();
  t.mock.method(auth, 'requireAuth', (req, res, next) => {
    const id = req.headers.authorization?.replace('Bearer ', '');
    if (!roles[id]) return res.status(401).json({ success: false });
    req.user = { id, user_metadata: { role: 'RPDU', is_rpdu_head: true } };
    next();
  });
  t.mock.method(supabase.admin, 'from', (table) => {
    const filters = [];
    const query = {
      select() { return query; },
      eq(key, value) { filters.push([key, value]); return query; },
      async maybeSingle() {
        if (table === 'users') return { data: { role: roles[filters.find(([key]) => key === 'id')[1]] }, error: null };
        assert.equal(table, 'technical_reviews');
        assignmentQueries.push(filters);
        return { data: assignment && filters.every(([key, value]) => assignment[key] === value) ? structuredClone(assignment) : null, error: null };
      },
    };
    return query;
  });
  t.mock.method(supabase.admin.storage, 'from', (bucket) => {
    assert.equal(bucket, 'rpdu-official-forms');
    return { async download(key) {
      downloads.push(key);
      if (removeDuringDownload) assignment = null;
      return unavailable ? { data: null, error: { statusCode: '404' } } : { data: new Blob([good]), error: null };
    } };
  });
  const routerPath = require.resolve('../src/routes/pipeline/evaluatorRoutes');
  delete require.cache[routerPath];
  t.after(() => { delete require.cache[routerPath]; });
  const app = express();
  app.use('/pipeline', require(routerPath));
  app.use((error, req, res, next) => res.status(error.status || 500).json({ success: false, message: error.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve, reject) => { server.closeAllConnections(); server.close((error) => error ? reject(error) : resolve()); }));
  const endpoint = `http://127.0.0.1:${server.address().port}/pipeline/my-reviews/${reviewId}/assessment-template`;
  const request = (id, suffix = '') => fetch(`${endpoint}${suffix}`, { headers: id ? { Authorization: `Bearer ${id}` } : {} });
  for (const [id, status] of [['', 401], ['other', 404], ['staff', 403], ['owner', 403]]) assert.equal((await request(id)).status, status);
  assert.equal(downloads.length, 0);
  assignment.accepted_at = null;
  assert.equal((await request('mine')).status, 409);
  assert.equal(downloads.length, 0);
  assignment.accepted_at = '2026-10-26T00:00:00Z';
  assignment.nda_check_outcome = null;
  const locked = await request('mine');
  assert.equal(locked.status, 409);
  assert.match((await locked.json()).message, /NDA must be verified/);
  assert.equal(downloads.length, 0);
  assignment.nda_check_outcome = 'VERIFIED';
  assignment.proposal.funding_classification = null;
  assert.equal((await request('mine')).status, 409);
  assert.equal(downloads.length, 0);
  for (const [classification, key, label] of [
    ['INSTITUTIONAL', 'proposal-assessment-institutional.docx', '7 Proposal Assessment Form_Institutional.docx'],
    ['OUTSOURCE', 'proposal-assessment-outsource.docx', '8 Proposal Assessment Form_Outsource.docx'],
  ]) {
    assignment.proposal.funding_classification = classification;
    const response = await request('mine', '?fundingClassification=EXTERNAL&key=unrelated-private.docx');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), DOCX_MIME);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.ok(response.headers.get('content-disposition').includes(label));
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), good);
    assert.equal(downloads.at(-1), key);
  }
  assert.ok(assignmentQueries.every((filters) => filters.some(([key]) => key === 'evaluator_id')));
  unavailable = true;
  assert.equal((await request('mine')).status, 409);
  unavailable = false;
  removeDuringDownload = true;
  assert.equal((await request('mine')).status, 404);
});
