const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_ANON_KEY = 'test-anon-key';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';
const { assessmentFormFor, canSetFundingClassification, saveFundingClassification } = require('../src/services/fundingClassification');
const queries = require('../src/services/pipelineQueries');
const actions = require('../src/services/pipelineActions');

const proposal = (overrides = {}) => ({
  id: '00000000-0000-4000-8000-000000000001', status: 'PENDING_ASSIGNMENT', current_round: 1,
  funding_classification: null, proponent_id: 'owner', detailed_file_url: 'https://example.supabase.co/storage/v1/object/sign/proposals/p/manuscript.pdf?token=old',
  concept: { id: 'concept', title: 'Private research', screening: { decision: 'PASS' }, aihr: { verdict: 'PASS' } },
  proponent: { first_name: 'SecretProponentFirst', last_name: 'SecretProponentLast' }, reviews: [], revisions: [], ...overrides,
});

function fixture(row = proposal(), { stale = false, updateError = null } = {}) {
  const calls = [], writes = [];
  return { calls, writes, row,
    db: { from(table) {
      assert.equal(table, 'detailed_proposals');
      const call = { table, filters: [] };
      calls.push(call);
      const query = {
        select(columns) { call.columns = columns; return query; },
        eq(key, value) { call.filters.push([key, value]); return query; },
        is(key, value) { call.filters.push([key, value]); return query; },
        update(value) { call.update = value; return query; },
        async maybeSingle() { return { data: row, error: null }; },
        then(resolve, reject) {
          if (updateError) return Promise.resolve({ data: null, error: updateError }).then(resolve, reject);
          if (stale) return Promise.resolve({ data: [], error: null }).then(resolve, reject);
          writes.push(call.update);
          Object.assign(row, call.update);
          return Promise.resolve({ data: [{ id: row.id }], error: null }).then(resolve, reject);
        },
      };
      return query;
    } },
  };
}

test('classification chooses exact approved forms without guessing or coercing malformed input', () => {
  assert.deepEqual(assessmentFormFor('INSTITUTIONAL'), { key: 'proposal-assessment-institutional.docx', label: '7 Proposal Assessment Form_Institutional.docx' });
  assert.deepEqual(assessmentFormFor('OUTSOURCE'), { key: 'proposal-assessment-outsource.docx', label: '8 Proposal Assessment Form_Outsource.docx' });
  for (const value of [null, undefined, '', 'EXTERNAL', 'institutional', ['INSTITUTIONAL'], { toString: null }, '__proto__']) assert.equal(assessmentFormFor(value), null);
});

test('RPDU sees classification controls while blind output exposes only classification and template label', () => {
  const row = proposal({ funding_classification: 'OUTSOURCE', reviews: [{ id: 'review', accepted_at: '2026-10-26T00:00:00Z', nda_check_outcome: 'VERIFIED', nda_file_url: 'https://x/nda.pdf', evaluator: { first_name: 'Hidden', last_name: 'Evaluator' } }] });
  const rpdu = queries.toRpduProposal(row);
  assert.equal(rpdu.fundingClassification, 'OUTSOURCE');
  assert.equal(rpdu.canSetFundingClassification, false);
  const blind = queries.toBlindReview(row, 'review');
  assert.equal(blind.fundingClassification, 'OUTSOURCE');
  assert.equal(blind.assessmentTemplateLabel, '8 Proposal Assessment Form_Outsource.docx');
  for (const secret of ['SecretProponentFirst', 'SecretProponentLast', 'Hidden', 'evaluator_id', 'canSetFundingClassification']) assert.equal(JSON.stringify(blind).includes(secret), false);
  const legacy = queries.toBlindReview({ ...row, funding_classification: null }, 'review');
  assert.equal(legacy.fundingClassification, null);
  assert.equal(legacy.assessmentTemplateLabel, null);
  assert.equal(canSetFundingClassification({ ...row, funding_classification: null }), true);
});

test('RPDU explicitly classifies legacy proposals including existing panels, with compare-and-set filters', async () => {
  for (const reviews of [[], [{ id: 'existing-review' }]]) {
    const f = fixture(proposal({ reviews }));
    const result = await saveFundingClassification(f.db, f.row.id, 'INSTITUTIONAL');
    assert.equal(result.fundingClassification, 'INSTITUTIONAL');
    assert.equal(f.writes.length, 1);
    assert.deepEqual(f.calls.find((call) => call.update).filters, [['id', f.row.id], ['status', 'PENDING_ASSIGNMENT'], ['funding_classification', null]]);
  }
});

test('classification can change before assignments, stays idempotent, and locks after assignment or closure', async () => {
  const f = fixture(proposal({ funding_classification: 'INSTITUTIONAL' }));
  assert.equal((await saveFundingClassification(f.db, f.row.id, 'OUTSOURCE')).fundingClassification, 'OUTSOURCE');
  assert.ok(f.calls.find((call) => call.update).filters.some(([key, value]) => key === 'funding_classification' && value === 'INSTITUTIONAL'));
  const assigned = fixture(proposal({ funding_classification: 'INSTITUTIONAL', reviews: [{ id: 'review' }] }));
  await assert.rejects(saveFundingClassification(assigned.db, assigned.row.id, 'OUTSOURCE'), { status: 409 });
  await saveFundingClassification(assigned.db, assigned.row.id, 'INSTITUTIONAL');
  assert.equal(assigned.writes.length, 0);
  for (const status of ['APPROVED', 'REJECTED', 'FORWARDED_TO_REO']) {
    const closed = fixture(proposal({ status }));
    assert.equal(canSetFundingClassification(closed.row), false);
    await assert.rejects(saveFundingClassification(closed.db, closed.row.id, 'INSTITUTIONAL'), { status: 409 });
    assert.equal(closed.writes.length, 0);
  }
});

test('invalid values, missing proposals, stale writes, and racing assignment guards fail explicitly', async () => {
  for (const value of [null, 'EXTERNAL', ['OUTSOURCE'], { toString: null }]) {
    const f = fixture();
    await assert.rejects(saveFundingClassification(f.db, f.row.id, value), { status: 400 });
    assert.equal(f.calls.length, 0);
  }
  await assert.rejects(saveFundingClassification(fixture(null).db, 'missing', 'OUTSOURCE'), { status: 404 });
  await assert.rejects(saveFundingClassification(fixture(proposal(), { stale: true }).db, 'id', 'OUTSOURCE'), { status: 409 });
  for (const code of ['23514', '40001']) await assert.rejects(saveFundingClassification(fixture(proposal(), { updateError: { code } }).db, 'id', 'OUTSOURCE'), { status: 409 });
  await assert.rejects(saveFundingClassification(fixture(proposal(), { updateError: { code: '08006' } }).db, 'id', 'OUTSOURCE'), { status: 503 });
});

test('assignments stop before evaluator lookup when RPDU has not classified the proposal', async () => {
  const f = fixture();
  await assert.rejects(actions.assignEvaluator(f.db, { proposalId: f.row.id, evaluatorId: 'candidate', actorId: 'head' }), { status: 409, message: 'Set the proposal funding classification before assigning evaluators.' });
  assert.equal(f.calls.length, 1);
  assert.equal(f.writes.length, 0);
});

test('classified proposals retain evaluator assignment checks and turn a racing classification guard into a conflict', async () => {
  for (const guardFails of [false, true]) {
    const f = fixture(proposal({ funding_classification: 'INSTITUTIONAL' }));
    const baseFrom = f.db.from;
    f.db.from = (table) => {
      if (table === 'detailed_proposals') return baseFrom(table);
      if (table === 'users') {
        const query = { select() { return query; }, update() { return query; }, eq() { return query; }, then(resolve, reject) { return Promise.resolve({ error: null }).then(resolve, reject); }, maybeSingle: async () => ({ data: { id: 'candidate', role: 'EVALUATOR', department_id: 2 }, error: null }) };
        return query;
      }
      assert.equal(table, 'technical_reviews');
      const query = {
        insert(value) { query.value = value; return query; }, select() { return query; }, eq() { return query; },
        async single() {
          if (guardFails) return { data: null, error: { code: '23514' } };
          f.row.reviews.push({ id: 'review', ...query.value });
          return { data: { id: 'review' }, error: null };
        },
        then(resolve, reject) { return Promise.resolve({ count: f.row.reviews.length, error: null }).then(resolve, reject); },
      };
      return query;
    };
    const request = actions.assignEvaluator(f.db, { proposalId: f.row.id, evaluatorId: 'candidate', actorId: 'head' });
    if (guardFails) await assert.rejects(request, { status: 409 });
    else {
      const result = await request;
      assert.equal(result.proposal.fundingClassification, 'INSTITUTIONAL');
      assert.equal(result.proposal.panel[0].evaluatorId, 'candidate');
      assert.equal(result.proposal.canSetFundingClassification, false);
    }
  }
});

test('funding endpoint permits RPDU/Admin only and validates classification independently of forged client roles', async (t) => {
  const express = require('express');
  const auth = require('../src/middlewares/auth/requireAuth');
  const supabase = require('../src/config/supabase');
  const identities = { staff: 'RPDU', admin: 'ADMIN', owner: 'PROPONENT', evaluator: 'EVALUATOR' };
  const f = fixture();
  t.mock.method(auth, 'requireAuth', (req, res, next) => {
    const id = req.headers.authorization?.replace('Bearer ', '');
    if (!identities[id]) return res.status(401).json({ success: false });
    req.user = { id, user_metadata: { role: 'ADMIN' } };
    next();
  });
  t.mock.method(supabase.admin, 'from', (table) => {
    if (table !== 'users') return f.db.from(table);
    let id;
    const query = { select() { return query; }, eq(key, value) { id = value; return query; }, maybeSingle: async () => ({ data: { role: identities[id], is_rpdu_head: false }, error: null }) };
    return query;
  });
  t.mock.method(supabase.admin.storage, 'from', () => ({ createSignedUrl: async (path) => ({ data: { signedUrl: `https://example.supabase.co/storage/v1/object/sign/proposals/${path}?token=new` }, error: null }) }));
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
  const endpoint = `http://127.0.0.1:${server.address().port}/pipeline/proposals/${f.row.id}/funding-classification`;
  const request = (id, value) => fetch(endpoint, {
    method: 'PUT', headers: { 'Content-Type': 'application/json', ...(id ? { Authorization: `Bearer ${id}` } : {}) },
    body: JSON.stringify({ fundingClassification: value, role: 'ADMIN' }),
  });
  for (const [id, status] of [['', 401], ['owner', 403], ['evaluator', 403]]) assert.equal((await request(id, 'OUTSOURCE')).status, status);
  assert.equal(f.writes.length, 0);
  assert.equal((await request('staff', 'EXTERNAL')).status, 400);
  for (const [id, value] of [['staff', 'INSTITUTIONAL'], ['admin', 'OUTSOURCE']]) {
    const response = await request(id, value);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.data.fundingClassification, value);
    assert.equal(result.data.canSetFundingClassification, true);
  }
  assert.equal(f.writes.length, 2);
});
