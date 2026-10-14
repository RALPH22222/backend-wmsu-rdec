const { test } = require('node:test');
const assert = require('node:assert/strict');

const configPath = require.resolve('../src/config/supabase');
const supabase = { admin: null };
require.cache[configPath] = { id: configPath, filename: configPath, loaded: true, exports: supabase };
const { submitConceptProposal } = require('../src/controllers/proponent/conceptProposalController');

const runSubmission = async (overrides = {}, closeBeforeInsert = false) => {
  const writes = [];
  let reads = 0;
  const call = { id: 'open-call', status: 'OPEN', start_date: '2020-01-01', end_date: '2099-12-31' };
  supabase.admin = {
    rpc: async () => ({ data: false }),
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
    files: { endorsement_file: [{ originalname: 'endorsement.pdf', mimetype: 'application/pdf', buffer: Buffer.from('%PDF-test'), size: 9 }] },
    ...overrides,
  };
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  await submitConceptProposal(req, res);
  return { res, writes };
};

test('validated submission uses backend insert and binds ownership to the authenticated user', async () => {
  const { res, writes } = await runSubmission();
  assert.equal(res.statusCode, 201);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].proponent_id, 'authenticated-owner');
  assert.equal(writes[0].call_id, 'open-call');
  assert.equal(writes[0].status, 'SUBMITTED');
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
});
