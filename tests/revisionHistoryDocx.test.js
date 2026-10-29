const { test } = require('node:test');
const assert = require('node:assert/strict');
const JSZip = require('jszip');
const { xml2js } = require('xml-js');
const { buildRevisionHistorySeed, validateRevisionHistoryDraft, renderRevisionHistoryDocx, compileRevisionHistory, dateInManila, TEMPLATE_KEY } = require('../src/services/revisionHistoryDocx');

const proposal = () => ({
  id: '11111111-1111-4111-8111-111111111111', proponent_id: 'owner', status: 'REVISION_REQUESTED', current_round: 3,
  submitted_at: '2026-10-01T17:30:00Z', detailed_file_url: 'https://example.test/original.pdf',
  revisions: [
    { id: 'revision-two', revision_number: 2, submitted_at: '2026-10-08T01:00:00Z', proponent_notes: 'Second changes' },
    { id: 'revision-one', revision_number: 1, submitted_at: '2026-10-03T17:00:00Z', proponent_notes: 'First changes' },
  ], reviews: [],
});
const draft = () => ({ expectedRevisionNumber: 3, remarks: { original: 'Original manuscript', 'revision-one': 'First changes', 'revision-two': 'Second changes' }, currentRemarks: 'Current <changes> & findings\nReviewed by proponent' });
const cell = (text) => `<w:tc><w:tcPr><w:tcW w:w="2500"/></w:tcPr><w:p><w:pPr><w:pStyle w:val="OfficialCell"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial"/></w:rPr><w:t>${text}</w:t></w:r></w:p></w:tc>`;
const template = async ({ marker = true, headers = [' VERSION No. ', 'dAtE', ' Remarks '], data = ['', '', ''], xml = null } = {}) => {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types/>');
  zip.file('word/document.xml', xml || `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Official title stays</w:t></w:r></w:p><w:tbl><w:tblPr><w:tblStyle w:val="OfficialTable"/></w:tblPr><w:tr>${headers.map(cell).join('')}</w:tr><w:tr>${data.map(cell).join('')}</w:tr></w:tbl><w:p><w:r><w:t>Official signature stays</w:t></w:r></w:p></w:body></w:document>`);
  zip.file('word/footer1.xml', `<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>${marker ? 'WMSU-RPDU-' : 'Wrong-'}FR-009.01</w:t></w:r></w:p></w:ftr>`);
  zip.file('word/styles.xml', '<styles>Unchanged official styles</styles>');
  zip.file('word/media/logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  return zip.generateAsync({ type: 'nodebuffer' });
};
const xmlOf = async (buffer) => (await JSZip.loadAsync(buffer)).file('word/document.xml').async('string');

test('seed sorts saved versions, includes original version zero, and uses Manila dates', () => {
  const row = proposal();
  const seed = buildRevisionHistorySeed(row);
  assert.equal(seed.expectedRevisionNumber, 3);
  assert.deepEqual(seed.rows.map((item) => [item.id, item.versionNumber, item.date, item.remarks]), [
    ['original', 0, '2026-10-02', ''], ['revision-one', 1, '2026-10-04', 'First changes'], ['revision-two', 2, '2026-10-08', 'Second changes'],
  ]);
  assert.equal(row.revisions[0].id, 'revision-two', 'seed must not reorder database objects');
  assert.equal(dateInManila('2026-10-26T16:00:00Z'), '2026-10-27');
  assert.throws(() => buildRevisionHistorySeed({ ...row, submitted_at: null }), { status: 409 });
  assert.throws(() => buildRevisionHistorySeed({ ...row, revisions: [row.revisions[0], row.revisions[0]] }), { status: 409 });
});

test('draft keeps database versions/dates immutable and validates every saved and current remark', () => {
  const row = proposal();
  const checked = validateRevisionHistoryDraft(row, JSON.stringify(draft()));
  assert.equal(checked.at(-1).date, 'Pending submission');
  assert.equal(validateRevisionHistoryDraft(row, draft(), '2026-10-26T17:15:00Z').at(-1).date, '2026-10-27');
  for (const invalid of [
    { ...draft(), expectedRevisionNumber: 2 },
    { ...draft(), remarks: { ...draft().remarks, unknown: 'Forged revision' } },
    { ...draft(), remarks: { original: 'Original', 'revision-one': 'First' } },
  ]) assert.throws(() => validateRevisionHistoryDraft(row, invalid), { status: 409 });
  for (const invalid of [
    'not JSON', { ...draft(), currentRemarks: '' }, { ...draft(), currentRemarks: 'x'.repeat(5001) },
    { ...draft(), remarks: { ...draft().remarks, original: ' ' } },
    { ...draft(), currentRemarks: 'Illegal\x00XML' }, { ...draft(), submittedAt: 'forged date' },
  ]) assert.throws(() => validateRevisionHistoryDraft(row, invalid), { status: 400 });
});

test('compiler fills actual template rows, escapes XML, and preserves logos/styles/headers and signature text', async () => {
  const source = await template();
  const output = await renderRevisionHistoryDocx(source, validateRevisionHistoryDraft(proposal(), draft()));
  const originalZip = await JSZip.loadAsync(source);
  const outputZip = await JSZip.loadAsync(output);
  assert.deepEqual(Object.keys(outputZip.files), Object.keys(originalZip.files));
  for (const name of ['word/footer1.xml', 'word/styles.xml', 'word/media/logo.png', '[Content_Types].xml']) {
    assert.deepEqual(await outputZip.file(name).async('nodebuffer'), await originalZip.file(name).async('nodebuffer'));
  }
  const xml = await xmlOf(output);
  assert.match(xml, /0 \(Original\)/);
  assert.match(xml, /2026-10-02/);
  assert.match(xml, /Pending submission/);
  assert.match(xml, /Current &lt;changes&gt; &amp; findings/);
  assert.match(xml, /<w:br\s*\/>/);
  assert.match(xml, /Official title stays/);
  assert.match(xml, /Official signature stays/);
  assert.match(xml, /OfficialCell/);
  assert.doesNotThrow(() => xml2js(xml));
  assert.doesNotMatch(xml, /example\.test|token=/);
});

test('unsupported or populated layouts, wrong form codes, corrupt ZIP, and malformed XML fail clearly', async () => {
  const rows = validateRevisionHistoryDraft(proposal(), draft());
  for (const source of [
    Buffer.from('Not a ZIP'), await template({ marker: false }), await template({ headers: ['Version', 'Date', 'Action Taken'] }),
    await template({ data: ['0', '2025-01-01', 'Already completed'] }), await template({ xml: '<w:document><broken></w:document>' }),
  ]) await assert.rejects(renderRevisionHistoryDocx(source, rows), (error) => error.status === 409 && /unsupported layout/.test(error.message));
});

const storageFixture = (source, missing = false) => {
  const downloads = [], uploads = [];
  const storage = { from(bucket) {
    return {
      async download(key) { downloads.push({ bucket, key }); return missing ? { error: { statusCode: 404, message: 'Object not found' } } : { data: new Blob([source]) }; },
      async upload(path, buffer) { uploads.push({ bucket, path, buffer }); return { error: null }; },
      async createSignedUrl(path) { return { data: { signedUrl: `https://example.supabase.co/storage/v1/object/sign/${bucket}/${path}?token=short` } }; },
    };
  } };
  return { storage, downloads, uploads };
};

test('missing actual official template fails409, and invalid drafts never download a template', async () => {
  const f = storageFixture(null, true);
  await assert.rejects(compileRevisionHistory(f, proposal(), draft()), (error) => error.status === 409 && /FR-009\.01.*unavailable/.test(error.message));
  assert.deepEqual(f.downloads, [{ bucket: 'rpdu-official-forms', key: TEMPLATE_KEY }]);
  f.downloads.length = 0;
  await assert.rejects(compileRevisionHistory(f, proposal(), { ...draft(), expectedRevisionNumber: 0 }), { status: 409 });
  assert.deepEqual(f.downloads, []);
  assert.deepEqual(f.uploads, []);
});

const actionFixture = async ({ conflict = false } = {}) => {
  const row = proposal();
  const f = storageFixture(await template());
  const writes = [];
  f.row = row;
  f.writes = writes;
  f.from = (table) => {
    let patch;
    let insert;
    let deleting = false;
    const result = () => {
      if (table === 'detailed_proposals') {
        if (!patch) return { data: row };
        if (conflict) return { data: [] };
        Object.assign(row, patch);
        return { data: [{ id: row.id, status: row.status }] };
      }
      if (table === 'users') return { data: { role: f.actorRole || 'PROPONENT' } };
      if (insert) {
        writes.push({ table, value: insert });
        if (table === 'proposal_revisions') row.revisions.push({ ...insert, id: 'new-revision' });
        return { data: { id: table === 'proposal_revisions' ? 'new-revision' : 'event' } };
      }
      if (deleting) { row.revisions = row.revisions.filter((item) => item.id !== 'new-revision'); return { data: [{ id: 'new-revision' }] }; }
      assert.fail(`Unexpected query: ${table}`);
    };
    const query = {
      select() { return query; }, eq() { return query; },
      update(value) { patch = value; return query; }, insert(value) { insert = value; return query; },
      delete() { deleting = true; return query; },
      async maybeSingle() { return result(); }, async single() { return result(); },
      then(resolve, reject) { return Promise.resolve(result()).then(resolve, reject); },
    };
    return query;
  };
  return f;
};
const uploadFiles = () => ({ revised_file: [{ buffer: Buffer.from('%PDF manuscript'), mimetype: 'application/pdf' }], action_sheet_file: [{ buffer: Buffer.from('%PDF action sheet'), mimetype: 'application/pdf' }] });

test('final upload regenerates reviewed compiler history with authoritative saved timestamp and saves its remarks', async () => {
  const { uploadRevision } = require('../src/services/pipelineActions');
  const f = await actionFixture();
  await uploadRevision(f, { proposalId: f.row.id, userId: 'owner', files: uploadFiles(), notes: 'Old UI notes', historyDraft: JSON.stringify(draft()), historyReviewed: 'true', anonymityAttested: 'true' });
  const saved = f.writes.find((write) => write.table === 'proposal_revisions').value;
  const history = f.uploads.find((upload) => upload.path.includes('revision-history-3'));
  assert.equal(saved.revision_number, 3);
  assert.equal(saved.proponent_notes, draft().currentRemarks);
  assert.equal(saved.anonymity_attested_at, saved.submitted_at, 'the revision carries the attestation');
  assert.ok(Number.isFinite(Date.parse(saved.submitted_at)));
  const xml = await xmlOf(history.buffer);
  assert.match(xml, new RegExp(dateInManila(saved.submitted_at)));
  assert.doesNotMatch(xml, /Pending submission/);
  assert.equal(f.row.status, 'UNDER_REVIEW');
  assert.equal(f.row.current_round, 4);
});

test('manual history remains supported; unreviewed, stale, wrong-owner and ambiguous drafts upload nothing', async () => {
  const { uploadRevision } = require('../src/services/pipelineActions');
  for (const overrides of [
    { historyReviewed: 'false' }, { historyDraft: { ...draft(), expectedRevisionNumber: 2 } }, { userId: 'other' }, { anonymityAttested: undefined }, { anonymityAttested: 'false' },
    { files: { ...uploadFiles(), revision_history_file: [{ buffer: Buffer.from('%PDF manual history'), mimetype: 'application/pdf' }] } },
  ]) {
    const f = await actionFixture();
    await assert.rejects(uploadRevision(f, { proposalId: f.row.id, userId: 'owner', files: uploadFiles(), historyDraft: draft(), historyReviewed: 'true', anonymityAttested: 'true', ...overrides }), (error) => [400, 404, 409].includes(error.status));
    assert.equal(f.uploads.length, 0);
    assert.equal(f.writes.length, 0);
  }
  const manual = await actionFixture();
  const files = { ...uploadFiles(), revision_history_file: [{ buffer: Buffer.from('%PDF manual history'), mimetype: 'application/pdf' }] };
  await uploadRevision(manual, { proposalId: manual.row.id, userId: 'owner', files, notes: 'Manual remarks', anonymityAttested: 'true' });
  assert.equal(manual.downloads.length, 0);
  assert.equal(manual.uploads.length, 3);
  assert.equal(manual.writes.find((write) => write.table === 'proposal_revisions').value.proponent_notes, 'Manual remarks');
});

test('concurrent status change still rejects final upload and removes its uncommitted revision row', async () => {
  const { uploadRevision } = require('../src/services/pipelineActions');
  const f = await actionFixture({ conflict: true });
  await assert.rejects(uploadRevision(f, { proposalId: f.row.id, userId: 'owner', files: uploadFiles(), historyDraft: draft(), historyReviewed: 'true', anonymityAttested: 'true' }), { status: 409 });
  assert.equal(f.row.revisions.length, 2);
});

test('preview route enforces owner and status, produces pending dates, and performs no writes', async (t) => {
  process.env.SUPABASE_URL = 'https://example.supabase.co';
  process.env.SUPABASE_ANON_KEY = 'test-key';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';
  const express = require('express');
  const supabase = require('../src/config/supabase');
  const auth = require('../src/middlewares/auth/requireAuth');
  const f = await actionFixture();
  const authenticate = (req, res, next) => {
    if (!req.headers['x-test-user']) return res.sendStatus(401);
    req.user = { id: req.headers['x-test-user'] };
    next();
  };
  t.mock.method(auth, 'requireAuth', authenticate);
  t.mock.method(auth, 'requireAuthWithoutCallWindow', authenticate);
  t.mock.property(supabase, 'admin', f);
  const app = express();
  app.use(express.json());
  app.use('/pipeline', require('../src/routes/pipeline/proponentRoutes'));
  app.use((error, req, res, next) => res.status(error.status || 500).json({ message: error.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const path = `http://127.0.0.1:${server.address().port}/pipeline/my-proposals/${f.row.id}/revision-history/draft`;
  const request = (user) => fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(user ? { 'x-test-user': user } : {}) }, body: JSON.stringify(draft()) });
  assert.equal((await request()).status, 401);
  assert.equal((await request('other')).status, 404);
  f.actorRole = 'EVALUATOR';
  assert.equal((await request('owner')).status, 403);
  f.actorRole = 'PROPONENT';
  f.row.status = 'APPROVED';
  assert.equal((await request('owner')).status, 409);
  f.row.status = 'REVISION_REQUESTED';
  const response = await request('owner');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(await xmlOf(Buffer.from(await response.arrayBuffer())), /Pending submission/);
  assert.equal(f.uploads.length, 0);
  assert.equal(f.writes.length, 0);
});
