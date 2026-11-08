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
    req.user = { id: req.headers['x-test-user'], user_metadata: { role: 'ADMIN' } };
    next();
  },
});

const conceptId = '11111111-1111-4111-8111-111111111111';
const detailId = '22222222-2222-4222-8222-222222222222';
const missingId = '33333333-3333-4333-8333-333333333333';
let state;
mockModule('../src/services/pscDocx', {
  DOCX_MIME: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  async fetchPscAutofillContext(db, id) {
    assert.equal(db, supabase.admin);
    return id === conceptId ? {
      concept: { id, proponent_id: 'owner' }, proposalTitle: 'Private research',
      proponent: { first_name: 'Private', last_name: 'Researcher' },
      signatories: { secondParty: 'Private Researcher' }, contractData: { contractNumber: 'Private-PSC' },
      hasProjectPeriod: true,
    } : null;
  },
  async buildPscDocx(input) {
    state.generated.push(input);
    return Buffer.from('test-document');
  },
});

const db = {
  from(table) {
    state.reads.push(table);
    const filters = [];
    const result = () => ({
      data: state.tables[table].filter((row) => filters.every(([key, value]) => row[key] === value)),
      error: null,
    });
    const query = {
      select() { return query; },
      eq(key, value) { filters.push([key, value]); return query; },
      order() { return query; },
      async maybeSingle() { const response = result(); return { ...response, data: response.data[0] || null }; },
      then(resolve, reject) { return Promise.resolve(result()).then(resolve, reject); },
    };
    return query;
  },
};

let server;
let base;
before(async () => {
  supabase.admin = db;
  const app = express();
  app.use(express.json());
  app.use('/budget', require('../src/routes/proponent/budgetAllocationRoutes'));
  app.use('/letters', require('../src/routes/rpdu/letterRoutes'));
  app.use((error, req, res, next) => res.status(error.status || 500).json({ success: false, message: error.message }));
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await new Promise((resolve) => server.close(resolve)); });
beforeEach(() => {
  state = { reads: [], generated: [], tables: {
    users: ['owner', 'other', 'evaluator', 'rpdu', 'admin'].map((id) => ({ id, role: { evaluator: 'EVALUATOR', rpdu: 'RPDU', admin: 'ADMIN' }[id] || 'PROPONENT' })),
    detailed_proposals: [{ id: detailId, concept_proposal_id: conceptId, proponent_id: 'owner' }],
    budget_allocations: [{ id: 'allocation', detailed_proposal_id: detailId, total_approved_amount: 120000, is_approved: true, budget_pdf_url: 'https://example.test/private-budget.pdf' }],
    budget_line_items: [{ budget_allocation_id: 'allocation', amount: 0, description: JSON.stringify({ type: 'METADATA', studyLeader: 'Private Researcher' }) }],
  } };
});
const request = (path, user, body) => fetch(`${base}${path}`, {
  method: body === undefined ? 'GET' : 'POST',
  headers: { ...(user ? { 'x-test-user': user } : {}), 'Content-Type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

test('private document routes require an authenticated session', async () => {
  assert.equal((await request(`/budget/proposal/${detailId}`)).status, 401);
  assert.equal((await request('/letters/download-docx', null, { conceptId })).status, 401);
  assert.deepEqual(state.reads, []);
  assert.deepEqual(state.generated, []);
});

test('owner and database-authorized staff read budgets by detailed or concept proposal ID', async () => {
  for (const user of ['owner', 'rpdu', 'admin']) {
    for (const id of [detailId, conceptId]) {
      const response = await request(`/budget/proposal/${id}`, user);
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.data.detailedProposalId, detailId);
      assert.equal(body.data.budgetPdfUrl, 'https://example.test/private-budget.pdf');
      assert.equal(body.data.metadata.studyLeader, 'Private Researcher');
    }
  }
});

test('other proponents and evaluators cannot read budgets or distinguish missing proposals', async () => {
  for (const user of ['other', 'evaluator']) {
    for (const id of [detailId, conceptId, missingId]) {
      const response = await request(`/budget/proposal/${id}`, user);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { success: true, data: null });
    }
  }
  assert.equal(state.reads.includes('budget_allocations'), false);
});

test('owner and database-authorized staff can download the proposal PSC', async () => {
  for (const user of ['owner', 'rpdu', 'admin']) {
    const response = await request('/letters/download-docx', user, { conceptId });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'test-document');
  }
  assert.equal(state.generated.length, 3);
  assert.equal(state.generated[0].recipient.first_name, 'Private');
});

test('other proponents and evaluators cannot download another proposal PSC, even with forged admin metadata', async () => {
  for (const user of ['other', 'evaluator']) {
    for (const id of [conceptId, missingId]) {
      const response = await request('/letters/download-docx', user, { conceptId: id });
      assert.equal(response.status, 404);
      assert.deepEqual(await response.json(), { success: false, message: 'Proposal not found.' });
    }
  }
  assert.deepEqual(state.generated, []);
});

test('invalid proposal IDs reject while a supplied generic PSC remains available', async () => {
  const invalid = await request('/letters/download-docx', 'owner', { conceptId: 'invalid' });
  assert.equal(invalid.status, 400);
  assert.equal(state.generated.length, 0);
  const generic = await request('/letters/download-docx', 'owner', { title: 'Supplied title', recipientName: 'Supplied name' });
  assert.equal(generic.status, 200);
  assert.equal(state.generated[0].title, 'Supplied title');
  assert.equal(state.generated[0].signatories.secondParty, 'Supplied name');
});
