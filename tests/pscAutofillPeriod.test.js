const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const mockModule = (path, exports) => {
  const filename = require.resolve(path);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
};
const supabase = { admin: null };
mockModule('../src/config/supabase', supabase);
mockModule('../src/middlewares/auth/requireAuth', {
  requireAuth(req, res, next) {
    if (!req.headers['x-test-user']) return res.sendStatus(401);
    req.user = { id: req.headers['x-test-user'] };
    next();
  },
});

// Count contract renders so the period gate can be shown to refuse before rendering.
const contractTemplates = require('../src/services/clearanceContractTemplates');
const realRenderContract = contractTemplates.renderContract;
let renders = 0;
contractTemplates.renderContract = (...args) => { renders += 1; return realRenderContract(...args); };

const { fetchPscAutofillContext } = require('../src/services/pscDocx');

const conceptId = '11111111-1111-4111-8111-111111111111';
const detailId = '22222222-2222-4222-8222-222222222222';
const CONTRACT = 'WMSU-RPDU-CA-001.01';
let state;

// Minimal PostgREST-shaped fake: select/eq/in/order/limit, maybeSingle/single, insert/update.
const db = {
  from(table) {
    state.reads.push(table);
    const filters = [];
    let write = null;
    const matches = () => (state.tables[table] || []).filter((row) => filters.every((check) => check(row)));
    const run = () => {
      if (write) {
        state.writes.push({ table, ...write });
        const row = write.op === 'insert' ? { id: `${table}-new`, created_at: '2026-11-08T00:00:00Z', ...write.value } : { ...matches()[0], ...write.value };
        return { data: [row], error: null };
      }
      return { data: matches(), error: null };
    };
    const query = {
      select() { return query; },
      eq(key, value) { filters.push((row) => row[key] === value); return query; },
      in(key, values) { filters.push((row) => values.includes(row[key])); return query; },
      order() { return query; },
      limit() { return query; },
      insert(value) { write = { op: 'insert', value }; return query; },
      update(value) { write = { op: 'update', value }; return query; },
      async maybeSingle() { const response = run(); return { ...response, data: response.data[0] || null }; },
      async single() { return query.maybeSingle(); },
      then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
    };
    return query;
  },
};

const setPeriod = () => Object.assign(state.tables.detailed_proposals[0], {
  implementation_start: '2027-02-01', duration_months: 18, implementation_end: '2028-07-31',
});

beforeEach(() => {
  renders = 0;
  state = { reads: [], writes: [], tables: {
    users: [
      { id: 'rpdu', role: 'RPDU' },
      { id: 'owner', role: 'PROPONENT', first_name: 'Ana', last_name: 'Reyes' },
    ],
    concept_proposals: [{ id: conceptId, title: 'Mangrove Study', proponent_id: 'owner', proposed_budget: 150000, submitted_at: '2026-10-01' }],
    detailed_proposals: [{ id: detailId, concept_proposal_id: conceptId, proponent_id: 'owner', implementation_start: null, duration_months: null, implementation_end: null }],
    budget_allocations: [{ id: 'alloc', detailed_proposal_id: detailId, total_approved_amount: 120000, is_approved: true, created_at: '2026-10-20' }],
    budget_line_items: [{ budget_allocation_id: 'alloc', category: 'OTHER', amount: 0, description: JSON.stringify({ type: 'METADATA', projectDuration: '2 years' }) }],
    professional_service_contracts: [],
  } };
});

test('autofill prefers the RPDU-set project period over the LIB derivation', async () => {
  setPeriod();
  const ctx = await fetchPscAutofillContext(db, conceptId);
  assert.equal(ctx.hasProjectPeriod, true);
  assert.equal(ctx.projectPeriodSource, 'rpdu');
  assert.equal(ctx.detailedProposalId, detailId);
  assert.equal(ctx.detail.id, detailId);
  assert.equal(ctx.contractData.durationMonths, '18');
  assert.equal(ctx.contractData.startDate, '2027-02-01');
  assert.equal(ctx.contractData.endDate, '2028-07-31');
});

test('autofill falls back to the LIB derivation when no period is set', async () => {
  const ctx = await fetchPscAutofillContext(db, conceptId);
  assert.equal(ctx.hasProjectPeriod, false);
  assert.equal(ctx.projectPeriodSource, 'lib');
  assert.equal(ctx.detailedProposalId, detailId);
  assert.equal(ctx.contractData.durationMonths, '24');
  assert.match(ctx.contractData.startDate, /^\d{4}-\d{2}-\d{2}$/);
});

test('PSC autofill no longer borrows another proposal\'s allocation', async () => {
  const otherDetail = '33333333-3333-4333-8333-333333333333';
  state.tables.detailed_proposals.push({ id: otherDetail, concept_proposal_id: 'other-concept', proponent_id: 'owner' });
  state.tables.budget_allocations[0].detailed_proposal_id = otherDetail;
  const ctx = await fetchPscAutofillContext(db, conceptId);
  assert.equal(ctx.budgetAlloc, null, 'the other proposal\'s approved allocation is not used');
  assert.equal(ctx.budgetSource, 'CONCEPT_PROPOSAL');
  assert.equal(ctx.isBudgetApproved, false);
  assert.equal(ctx.finalApprovedBudget, 150000, 'the amount comes from proposed_budget');
  assert.equal(ctx.contractData.contractAmount, '150000');
  assert.equal(state.reads.includes('budget_line_items'), false, 'no line items are read without an allocation');
});

let server;
let base;
before(async () => {
  supabase.admin = db;
  const app = express();
  app.use(express.json());
  app.use('/letters', require('../src/routes/rpdu/letterRoutes'));
  app.use((error, req, res, next) => res.status(error.status || 500).json({ success: false, message: error.message }));
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}/letters`;
});
after(async () => { await new Promise((resolve) => server.close(resolve)); });

const post = (path, body, user = 'rpdu') => fetch(`${base}${path}`, {
  method: 'POST', headers: { 'x-test-user': user, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const get = (path) => fetch(`${base}${path}`, { headers: { 'x-test-user': 'rpdu' } });

test('issuing the PSC without a project period is refused and writes nothing', async () => {
  const response = await post('/issue', { conceptId, templateCode: CONTRACT });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).message, 'Set the project duration on the evaluation page before preparing the contract.');
  assert.deepEqual(state.writes, []);
});

test('issuing the PSC with a project period upserts the contract', async () => {
  setPeriod();
  const response = await post('/issue', { conceptId, templateCode: CONTRACT });
  assert.equal(response.status, 201);
  const pscWrites = state.writes.filter((item) => item.table === 'professional_service_contracts');
  assert.equal(pscWrites.length, 1);
  assert.equal(pscWrites[0].op, 'insert');
  assert.equal(pscWrites[0].value.detailed_proposal_id, detailId);
  assert.equal(state.writes.some((item) => item.table === 'detailed_proposals'), false);
});

test('contract context reports the project period and the missing field', async () => {
  let body = await (await get(`/contract-context/${conceptId}`)).json();
  assert.equal(body.data.projectPeriod, null);
  assert.equal(body.data.projectPeriodSource, 'lib');
  assert.equal(body.data.detailedProposalId, detailId);
  assert.deepEqual(body.data.missingFields, ['projectPeriod']);
  setPeriod();
  body = await (await get(`/contract-context/${conceptId}`)).json();
  assert.deepEqual(body.data.projectPeriod, { startDate: '2027-02-01', durationMonths: 18, endDate: '2028-07-31' });
  assert.equal(body.data.projectPeriodSource, 'rpdu');
  assert.deepEqual(body.data.missingFields, []);
});

test('letter sources flag whether the project period is set without delisting the concept', async () => {
  let item = (await (await get('/sources')).json()).data[0];
  assert.equal(item.projectPeriodSet, false);
  assert.equal(item.prerequisites.projectPeriodSet, false);
  assert.equal(item.contractReady, true);
  assert.equal(item.prerequisites.eligibleForContract, true);
  setPeriod();
  item = (await (await get('/sources')).json()).data[0];
  assert.equal(item.projectPeriodSet, true);
  assert.equal(item.prerequisites.projectPeriodSet, true);
});

test('a stale client contractData cannot override the RPDU-set project period', async () => {
  setPeriod();
  const response = await post('/issue', {
    conceptId, templateCode: CONTRACT,
    contractData: { startDate: '2026-01-15', endDate: '2027-01-15', durationMonths: '12', contractNumber: 'PSC-CLIENT-1' },
  });
  assert.equal(response.status, 201);
  const html = state.writes.find((item) => item.table === 'professional_service_contracts').value.contract_file_url;
  assert.match(html, /2027-02-01/);
  assert.match(html, /2028-07-31/);
  assert.match(html, /\(18\) months/);
  assert.doesNotMatch(html, /2026-01-15|2027-01-15/);
  assert.match(html, /PSC-CLIENT-1/, 'other client fields still apply');
});

const PERIOD_MISSING = 'Set the project duration on the evaluation page before preparing the contract.';

test('the proponent cannot download the PSC PDF or Word file before RPDU sets the period', async () => {
  for (const path of ['/mine/contracts/download-pdf', '/mine/contracts/download-docx']) {
    const response = await post(path, { conceptId }, 'owner');
    assert.equal(response.status, 409, path);
    assert.equal((await response.json()).message, PERIOD_MISSING);
  }
  assert.equal(renders, 0, 'no contract was rendered');
  assert.deepEqual(state.writes, []);
});

test('the proponent preview stays open without a period and reports hasProjectPeriod', async () => {
  const response = await post('/mine/contracts/preview', { conceptId }, 'owner');
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.data.hasProjectPeriod, false);
  assert.equal(body.data.projectPeriodSource, 'lib');
});

test('RPDU cannot download the PSC Word file before the period is set', async () => {
  const response = await post('/download-docx', { conceptId });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).message, PERIOD_MISSING);
});
