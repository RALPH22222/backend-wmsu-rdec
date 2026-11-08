const { test } = require('node:test');
const assert = require('node:assert/strict');

const configPath = require.resolve('../src/config/supabase');
const supabase = { admin: null };
require.cache[configPath] = { id: configPath, filename: configPath, loaded: true, exports: supabase };
process.env.SUPABASE_URL = 'https://example.supabase.co';
const pdf = { originalname: 'document.pdf', mimetype: 'application/pdf', buffer: Buffer.from('%PDF-test'), size: 9 };
const doc = { originalname: 'document.doc', mimetype: 'application/msword', buffer: Buffer.from('Word doc content'), size: 16 };
const docx = { originalname: 'document.docx', mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: Buffer.from('PK\x03\x04docx content'), size: 16 };
const { submitConceptProposal } = require('../src/controllers/proponent/conceptProposalController');

const runSubmission = async (overrides = {}, closeBeforeInsert = false) => {
  const writes = [];
  const uploads = [];
  const removed = [];
  let reads = 0;
  const call = { id: 'open-call', status: 'OPEN', start_date: '2020-01-01', end_date: '2099-12-31' };
  supabase.admin = {
    rpc: async () => ({ data: false }),
    storage: { from: () => ({
      upload: async (path) => { uploads.push(path); return { data: { path } }; },
      createSignedUrl: async (path) => ({ data: { signedUrl: `${process.env.SUPABASE_URL}/storage/v1/object/sign/proposals/${path}?token=test` } }),
      remove: async (paths) => { removed.push(...paths); return { error: null }; },
    }) },
    from(table) {
      assert.equal(table, 'concept_proposals');
      return { insert(payload) {
        writes.push(payload);
        return { select: () => ({ single: async () => ({ data: { id: 'proposal', ...payload } }) }) };
      } };
    },
  };
  const scopedSupabase = {
    from(table) {
      assert.equal(table, 'call_for_proposals', 'proposal insert must not use the RLS-scoped client');
      reads += 1;
      return { select: () => ({ eq: () => ({ maybeSingle: async () => ({
        data: { ...call, status: closeBeforeInsert && reads === 2 ? 'CLOSED' : 'OPEN' },
      }) }) }) };
    },
    storage: { from: () => ({
      upload: async () => ({ data: { path: 'endorsement.pdf' } }),
      getPublicUrl: () => ({ data: { publicUrl: 'https://example.test/endorsement.pdf' } }),
    }) },
  };
  const req = {
    user: { id: 'authenticated-owner' },
    portalAccess: { role: 'PROPONENT', submissionCallId: 'open-call' },
    scopedSupabase,
    body: { title: 'Research proposal', research_agenda: 'HEALTH', concept_paper_file_url: '/concept.pdf', proponent_id: 'forged-owner', status: 'APPROVED' },
    files: { concept_paper_file: [pdf], endorsement_file: [pdf] },
    ...overrides,
  };
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  await submitConceptProposal(req, res);
  return { res, writes, uploads, removed };
};

test('validated submission uses backend insert and binds ownership to the authenticated user', async () => {
  const { res, writes, uploads } = await runSubmission();
  assert.equal(res.statusCode, 201);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].proponent_id, 'authenticated-owner');
  assert.equal(writes[0].call_id, 'open-call');
  assert.equal(writes[0].status, 'SUBMITTED');
  assert.equal(uploads.length, 2);
  assert.equal(writes[0].college_memo_file_url, null);
  assert.match(writes[0].endorsement_file_url, /endorsement-/);
  assert.deepEqual(writes[0].research_agendas, ['HEALTH']);
});

test('multiple agendas survive submission without truncation, while the first remains compatible with older readers', async () => {
  const agendas = ['Artificial Intelligence & Digital Transformation', 'Health, Wellness & Bio-prospecting', 'Environmental Conservation & Biodiversity'];
  const { res, writes } = await runSubmission({ body: { title: 'Cross-disciplinary research', research_agendas: JSON.stringify([...agendas, agendas[0]]) } });
  assert.equal(res.statusCode, 201);
  assert.deepEqual(writes[0].research_agendas, agendas);
  assert.equal(writes[0].research_agenda, 'TECHNOLOGY');
  assert.equal(writes[0].custom_research_agenda, agendas[0]);
});

test('invalid agenda lists are rejected before any file upload or proposal insert', async () => {
  for (const value of [null, [], [{}], 'not json', '{}', '[]', '[null]', '[123]', '[" "]', JSON.stringify(['x'.repeat(256)]), '"Health"']) {
    const { res, writes, uploads } = await runSubmission({ body: { title: 'Invalid agenda research', research_agendas: value, research_agenda: 'HEALTH' } });
    assert.equal(res.statusCode, 400, value);
    assert.equal(writes.length, 0);
    assert.equal(uploads.length, 0);
  }
});

test('backend insert remains inaccessible without proponent eligibility', async () => {
  for (const portalAccess of [{ role: 'RPDU', submissionCallId: 'open-call' }, { role: 'PROPONENT', submissionCallId: null }]) {
    const { res, writes } = await runSubmission({ portalAccess });
    assert.equal(res.statusCode, 403);
    assert.equal(writes.length, 0);
  }
});

test('wrong call and a window closing before insert still reject submission', async () => {
  const wrongCall = await runSubmission({ body: { call_id: 'different-call' } });
  assert.equal(wrongCall.res.statusCode, 400);
  assert.equal(wrongCall.writes.length, 0);
  const closedCall = await runSubmission({}, true);
  assert.equal(closedCall.res.statusCode, 400);
  assert.equal(closedCall.writes.length, 0);
  assert.equal(closedCall.uploads.length, 2);
  assert.deepEqual(closedCall.removed, closedCall.uploads);
});

test('missing, duplicate, oversized and invalid documents upload nothing', async () => {
  const valid = { concept_paper_file: [pdf], college_memo_file: [pdf], endorsement_file: [pdf] };
  for (const files of [
    { ...valid, concept_paper_file: [] }, { ...valid, endorsement_file: [] },
    { ...valid, endorsementFile: [pdf] },
    { ...valid, concept_paper_file: [{ originalname: 'notes.txt', mimetype: 'text/plain', buffer: Buffer.from('text'), size: 4 }] },
    { ...valid, endorsement_file: [{ ...pdf, buffer: Buffer.from('not pdf') }] },
    { ...valid, endorsement_file: [{ ...pdf, size: 15728641 }] },
    { ...valid, college_memo_file: [{ ...pdf, buffer: Buffer.from('not pdf') }] },
    { ...valid, college_memo_file: [{ ...pdf, size: 15728641 }] },
  ]) {
    const result = await runSubmission({ files });
    assert.equal(result.res.statusCode, 400);
    assert.equal(result.uploads.length, 0);
    assert.equal(result.writes.length, 0);
  }
});

test('concept proposal and endorsement fields accept PDF, DOC, and DOCX files', async () => {
  for (const files of [
    { concept_paper_file: [doc], endorsement_file: [docx] },
    { concept_paper_file: [docx], endorsement_file: [doc] },
  ]) {
    const { res, writes, uploads } = await runSubmission({ files });
    assert.equal(res.statusCode, 201);
    assert.equal(writes.length, 1);
    assert.equal(uploads.length, 2);
  }
});

test('older clients can still submit a separately recorded memo', async () => {
  const { res, writes, uploads } = await runSubmission({ files: { concept_paper_file: [pdf], endorsement_file: [pdf], college_memo_file: [pdf] } });
  assert.equal(res.statusCode, 201);
  assert.equal(uploads.length, 3);
  assert.match(writes[0].college_memo_file_url, /college-memo-/);
  assert.match(writes[0].endorsement_file_url, /endorsement-/);
});
