const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.SUPABASE_URL = 'https://example.supabase.co';
const queries = require('../src/services/pipelineQueries');
const { submitDetailedProposal, assignEvaluator } = require('../src/services/pipelineActions');
const { validateScreeningReview } = require('../src/services/screeningValidation');

test('PASS requires both endorsements and all screening participants; FAIL can explain missing endorsements', () => {
  const review = { rpduHead: ' Head ', rdecDirector: 'Director', associateDirector: 'Associate', deanEndorsed: true, rcEndorsed: true };
  assert.equal(validateScreeningReview('PASS', review).value.rpduHead, 'Head');
  for (const key of ['rpduHead', 'rdecDirector', 'associateDirector']) assert.ok(validateScreeningReview('PASS', { ...review, [key]: '' }).error);
  for (const key of ['deanEndorsed', 'rcEndorsed']) assert.ok(validateScreeningReview('PASS', { ...review, [key]: false }).error);
  assert.ok(validateScreeningReview('PASS', { ...review, rcEndorsed: 'true' }).error);
  assert.ok(validateScreeningReview('PASS', null).error);
  assert.ok(validateScreeningReview('FAIL', { ...review, rcEndorsed: false }).value);
});

// Small scripted DB double exercises actual upload and assignment actions, including
// their writes, without touching live proponents or uploading test documents.
const scriptedDb = (steps, writes) => ({
  from(table) {
    const step = steps.shift();
    assert.equal(table, step.table);
    const chain = {};
    for (const method of ['select', 'eq', 'is', 'insert', 'update']) chain[method] = (...args) => {
      if (method === 'insert' || method === 'update') writes.push({ table, method, payload: args[0] });
      return chain;
    };
    chain.single = chain.maybeSingle = () => Promise.resolve(step.result);
    chain.then = (resolve, reject) => Promise.resolve(step.result).then(resolve, reject);
    return chain;
  },
  storage: { from: () => ({ upload: async () => ({ error: null }), createSignedUrl: async () => ({ data: { signedUrl: 'https://example.supabase.co/storage/v1/object/sign/proposals/manuscript.pdf' } }) }) },
});

test('a passed concept with no AIHR result accepts a detailed upload but cannot start technical assignment', async (t) => {
  const writes = [];
  const row = { id: 'detail', proponent_id: 'owner', status: 'PENDING_ASSIGNMENT', current_round: 1, detailed_file_url: 'https://example.supabase.co/storage/v1/object/sign/proposals/manuscript.pdf', concept: { title: 'Proposal', screening: { decision: 'PASS' }, aihr: null, en_banc: null }, reviews: [], revisions: [], history: [] };
  t.mock.method(queries, 'loadProposalGraph', async () => row);
  const steps = [
    { table: 'concept_proposals', result: { data: { id: 'concept', proponent_id: 'owner', screening: { decision: 'PASS' }, aihr: null, en_banc: null, detail: null } } },
    { table: 'detailed_proposals', result: { data: { id: 'detail' } } },
    { table: 'technical_reviews', result: { count: 0 } },
    { table: 'detailed_proposals', result: { data: [{ id: 'detail' }] } },
    { table: 'detailed_proposal_status_history', result: { data: { id: 'history' } } },
  ];
  const db = scriptedDb(steps, writes);
  const result = await submitDetailedProposal(db, { conceptProposalId: 'concept', userId: 'owner', file: { mimetype: 'application/pdf', buffer: Buffer.from('%PDF-test') }, anonymityAttested: 'true' });
  assert.equal(steps.length, 0);
  assert.equal(result.preReviewStage, 'AWAITING_AIHR');
  assert.equal(result.technicalReviewReady, false);
  assert.equal(writes.find((w) => w.method === 'update').payload.status, 'PENDING_ASSIGNMENT');
  assert.ok(Number.isFinite(Date.parse(writes.find((w) => w.method === 'update').payload.anonymity_attested_at)), 'the attestation is stamped on the proposal');
  await assert.rejects(assignEvaluator(db, { proposalId: 'detail', evaluatorId: 'evaluator', actorId: 'head' }), /AIHR clearance/);
});

test('detailed upload still rejects a different owner, failed screening, and closed AIHR results', async () => {
  for (const over of [{ proponent_id: 'someone-else' }, { screening: { decision: 'FAIL' } }, { aihr: { verdict: 'FAIL' } }, { en_banc: { outcome: 'NOT_APPROVED' } }]) {
    const db = scriptedDb([{ table: 'concept_proposals', result: { data: { proponent_id: 'owner', screening: { decision: 'PASS' }, ...over } } }], []);
    await assert.rejects(submitDetailedProposal(db, { conceptProposalId: 'concept', userId: 'owner', file: {}, anonymityAttested: 'true' }), (error) => [404, 409].includes(error.status));
  }
});

test('technical review clearance requires screening and qualifying AIHR/en banc results', () => {
  const graph = (verdict, outcome, decision = 'PASS', fundingClassification = null) => ({ funding_classification: fundingClassification, concept: { screening: { decision }, aihr: { verdict }, en_banc: { outcome } } });
  assert.equal(queries.technicalReviewReady(graph(null, null)), false);
  assert.equal(queries.technicalReviewReady(graph('CONDITIONALLY_APPROVED', null)), false);
  assert.equal(queries.technicalReviewReady(graph('CONDITIONALLY_APPROVED', 'NOT_APPROVED')), false);
  assert.equal(queries.technicalReviewReady(graph('PASS', null)), true);
  assert.equal(queries.technicalReviewReady(graph('CONDITIONALLY_APPROVED', 'APPROVED_FOR_IMPLEMENTATION', 'PASS', 'INSTITUTIONAL')), true);
  assert.equal(queries.technicalReviewReady(graph('CONDITIONALLY_APPROVED', 'APPROVED_FOR_IMPLEMENTATION', 'PASS', 'OUTSOURCE')), false);
  assert.equal(queries.technicalReviewReady(graph('PASS', null, 'FAIL')), false);
});
