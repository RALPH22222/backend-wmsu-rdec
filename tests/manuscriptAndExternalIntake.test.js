const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.SUPABASE_URL = 'https://example.supabase.co';
const queries = require('../src/services/pipelineQueries');
const { updateAfterAihr } = require('../src/services/pipelineActions');
const { saveExternalPacket } = require('../src/services/externalFundingIntake');
const file = { originalname: 'manuscript.pdf', mimetype: 'application/pdf', buffer: Buffer.from('%PDF-test'), size: 9 };

test('post-AIHR upload rejects nonowners and started reviews, and cleans only the new file after a race', async (t) => {
  const row = { id: 'proposal', concept_proposal_id: 'concept', proponent_id: 'owner', detailed_file_url: 'https://example.supabase.co/storage/v1/object/sign/proposals/original.pdf', status: 'PENDING_ASSIGNMENT', current_round: 1, concept: { screening: { decision: 'PASS' }, aihr: { verdict: 'PASS' } } };
  t.mock.method(queries, 'loadProposalGraph', async () => row);
  const uploaded = [], removed = [];
  const db = {
    storage: { from: () => ({ upload: async (path) => { uploaded.push(path); return {}; }, createSignedUrl: async (path) => ({ data: { signedUrl: `https://example.supabase.co/storage/v1/object/sign/proposals/${path}` } }), remove: async (paths) => { removed.push(...paths); return {}; } }) },
    from(table) {
      assert.equal(table, 'detailed_proposals');
      const q = { update: () => q, eq: () => q, select: async () => ({ data: [], error: { code: '23514', message: 'Reviewer assignment locked manuscript.' } }) }; return q;
    },
  };
  await assert.rejects(updateAfterAihr(db, { proposalId: row.id, userId: 'someone-else', file }), { status: 404 });
  row.technical_started_at = new Date().toISOString();
  await assert.rejects(updateAfterAihr(db, { proposalId: row.id, userId: 'owner', file }), { status: 409 });
  assert.equal(uploaded.length, 0);
  row.technical_started_at = null;
  await assert.rejects(updateAfterAihr(db, { proposalId: row.id, userId: 'owner', file }), { status: 400 });
  assert.equal(uploaded.length, 0);
  await assert.rejects(updateAfterAihr(db, { proposalId: row.id, userId: 'owner', file, anonymityAttested: 'true' }), { status: 409 });
  assert.deepEqual(removed, uploaded);
  assert.equal(removed.length, 1);
  assert.ok(!removed.includes('original.pdf'));
});

test('external intake validates before upload and preserves existing files on failed completion', async () => {
  const existing = { id: 'packet', proponent_id: 'owner', title: null, manuscript_path: 'existing.pdf', request_form_path: 'form.docx', approval_letter_path: 'approval.pdf', updated_at: '2026-10-29T00:00:00Z' };
  const filters = [], uploads = [], removals = [];
  let result = { data: null, error: null };
  const db = { from() {
    let update = false;
    const q = { select: () => q, eq: (key, value) => { filters.push([key, value]); return q; }, is: (key, value) => { filters.push([key, value]); return q; }, update: () => { update = true; return q; }, maybeSingle: async () => update ? result : { data: existing } }; return q;
  }, storage: { from: () => ({ upload: async (path) => { uploads.push(path); return {}; }, remove: async (paths) => { removals.push(...paths); return {}; } }) } };
  await assert.rejects(saveExternalPacket(db, { ownerId: 'owner', body: { title: 'Title' }, files: {} }), { status: 400 });
  assert.equal(uploads.length, 0);
  result = { data: { ...existing, title: 'Recorded title' } };
  await saveExternalPacket(db, { actorId: 'owner', ownerId: 'owner', requestId: 'packet', body: { title: 'Recorded title' }, files: {} });
  assert.ok(filters.some(([key, value]) => key === 'proponent_id' && value === 'owner'));
  assert.ok(filters.some(([key, value]) => key === 'updated_at' && value === existing.updated_at));
  assert.ok(!filters.some(([key]) => key === 'manuscript_path'));
  existing.manuscript_path = null; result = { data: null };
  await assert.rejects(saveExternalPacket(db, { actorId: 'owner', ownerId: 'owner', requestId: 'packet', body: { title: 'Title' }, files: { manuscript_file: [file] } }), { status: 409 });
  assert.equal(uploads.length, 1); assert.deepEqual(removals, uploads);
  assert.ok(!removals.includes('form.docx'));
});
