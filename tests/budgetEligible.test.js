const { test, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const auth = require('../src/middlewares/auth/requireAuth');
const supabase = require('../src/config/supabase');
const { createFakeDb } = require('./helpers/fakeSupabase');
const { blindCodeFor } = require('../src/services/pipelineRules');
const { toRpduProposal, toBlindReview } = require('../src/services/pipelineQueries');

const PROPONENT = '10000000-0000-4000-8000-000000000001';
const OTHER = '10000000-0000-4000-8000-000000000002';
const RPDU = '10000000-0000-4000-8000-000000000003';
const ADMIN = '10000000-0000-4000-8000-000000000004';
const C1 = '20000000-0000-4000-8000-000000000001';
const C2 = '20000000-0000-4000-8000-000000000002';
const C3 = '20000000-0000-4000-8000-000000000003';
const D1 = '30000000-0000-4000-8000-000000000001';
const D2 = '30000000-0000-4000-8000-000000000002';
const D3 = '30000000-0000-4000-8000-000000000003';
const D4 = '30000000-0000-4000-8000-000000000004';
const D5 = '30000000-0000-4000-8000-000000000005';

const seed = () => ({
  users: [
    { id: PROPONENT, role: 'PROPONENT', first_name: 'Pia', middle_name: 'M', last_name: 'Proponent', suffix: null, department_id: 7, college_department: 'CSM' },
    { id: OTHER, role: 'PROPONENT', first_name: 'Oto', last_name: 'Other', department_id: null, college_department: 'College of Engineering' },
    { id: RPDU, role: 'RPDU', first_name: 'Rita', last_name: 'Officer' },
    { id: ADMIN, role: 'ADMIN', first_name: 'Ada', last_name: 'Admin' },
  ],
  departments: [{ id: 7, name: 'Department of Biology' }],
  concept_proposals: [
    { id: C1, proponent_id: PROPONENT, title: 'Seaweed study', proposed_budget: 120000 },
    { id: C2, proponent_id: OTHER, title: 'Bridge study', proposed_budget: 0 },
    { id: C3, proponent_id: PROPONENT, title: 'Allocated study', proposed_budget: 90000 },
  ],
  detailed_proposals: [
    { id: D1, concept_proposal_id: C1, proponent_id: PROPONENT, submitted_at: '2026-09-01T00:00:00Z', duration_months: 18 },
    { id: D2, concept_proposal_id: C2, proponent_id: OTHER, submitted_at: '2026-09-02T00:00:00Z', duration_months: null },
    { id: D3, concept_proposal_id: C3, proponent_id: PROPONENT, submitted_at: '2026-09-03T00:00:00Z', duration_months: 12 },
    { id: D4, concept_proposal_id: null, external_funding_request_id: 'ext-1', proponent_id: OTHER, submitted_at: '2026-09-04T00:00:00Z', duration_months: 6 },
    { id: D5, concept_proposal_id: C1, proponent_id: PROPONENT, submitted_at: '2026-09-05T00:00:00Z', duration_months: 12 },
  ],
  technical_clearances: [
    { id: 'tc-1', detailed_proposal_id: D1, issued_at: '2026-10-01T00:00:00Z' },
    { id: 'tc-2', detailed_proposal_id: D2, issued_at: '2026-10-05T00:00:00Z' },
    { id: 'tc-3', detailed_proposal_id: D3, issued_at: '2026-10-09T00:00:00Z' },
    { id: 'tc-4', detailed_proposal_id: D4, issued_at: '2026-10-10T00:00:00Z' },
  ],
  budget_allocations: [{ id: 'alloc-3', detailed_proposal_id: D3, total_approved_amount: 50000, is_approved: false }],
  budget_line_items: [],
});

let db = createFakeDb(seed());
let base;
let server;

before(async () => {
  mock.method(auth, 'requireAuth', (req, res, next) => {
    const id = req.headers.authorization?.replace('Bearer ', '');
    if (!id) return res.sendStatus(401);
    req.user = { id };
    next();
  });
  if (!supabase.admin) supabase.admin = { from: () => { throw new Error('unmocked'); } };
  mock.method(supabase.admin, 'from', (table) => db.from(table));
  const app = express();
  app.use(express.json());
  app.use('/rpdu/budget-allocations', require('../src/routes/rpdu/budgetAllocationRoutes'));
  app.use((error, req, res, next) => res.status(error.status || 500).json({ message: error.message }));
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((resolve) => { mock.restoreAll(); server.closeAllConnections(); server.close(resolve); }));

const eligible = async (caller) => {
  const response = await fetch(`${base}/rpdu/budget-allocations/eligible`, { headers: { Authorization: `Bearer ${caller}` } });
  return { status: response.status, body: await response.json().catch(() => null) };
};

test('eligible lists only cleared proposals without an allocation', async () => {
  db = createFakeDb(seed());
  for (const caller of [RPDU, ADMIN]) {
    const { status, body } = await eligible(caller);
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.success, true);
    assert.deepEqual(body.data.map((e) => e.detailedProposalId), [D2, D1], 'newest clearance first; allocated D3 and uncleared D5 left out');
    const [bridge, seaweed] = body.data;
    assert.deepEqual(seaweed, {
      detailedProposalId: D1,
      code: blindCodeFor({ id: D1, submitted_at: '2026-09-01T00:00:00Z' }),
      title: 'Seaweed study',
      proponentName: 'Pia M Proponent',
      department: 'Department of Biology',
      durationMonths: 18,
      projectDuration: '2 Years',
      ceiling: 120000,
    });
    assert.equal(bridge.department, 'College of Engineering', 'falls back to college_department');
    assert.equal(bridge.durationMonths, null);
    assert.equal(bridge.projectDuration, null);
    assert.equal(bridge.ceiling, 500000, 'no proposed budget → default ceiling');
    assert.equal('coInvestigators' in bridge, false);
  }
  assert.equal(db.log.length, 0, 'read-only');
});

test('eligible skips proposals without a concept', async () => {
  db = createFakeDb(seed());
  const { body } = await eligible(RPDU);
  assert.equal(body.data.some((e) => e.detailedProposalId === D4), false);

  db = createFakeDb({ ...seed(), technical_clearances: [{ id: 'tc-4', detailed_proposal_id: D4, issued_at: '2026-10-10T00:00:00Z' }] });
  const empty = await eligible(RPDU);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.data, []);
});

test('eligible → 403 for a proponent', async () => {
  db = createFakeDb(seed());
  const { status } = await eligible(PROPONENT);
  assert.equal(status, 403);
});

test('toRpduProposal exposes budgetAllocationId; toBlindReview never carries budget data', () => {
  const row = {
    id: D1, concept_proposal_id: C1, proponent_id: PROPONENT, submitted_at: '2026-09-01T00:00:00Z', status: 'APPROVED', current_round: 1,
    concept: { id: C1, title: 'Seaweed study' }, reviews: [], revisions: [], clearance: [], summaries: [], history: [],
    budget: [{ id: 'alloc-1' }],
  };
  assert.equal(toRpduProposal(row).budgetAllocationId, 'alloc-1');
  assert.equal(toRpduProposal({ ...row, budget: [] }).budgetAllocationId, null);
  assert.equal(toRpduProposal({ ...row, budget: undefined }).budgetAllocationId, null);
  assert.equal(toRpduProposal({ ...row, budget: { id: 'alloc-2' } }).budgetAllocationId, 'alloc-2');

  const blind = JSON.stringify(toBlindReview({ ...row, reviews: [{ id: 'r-1', evaluator_id: 'e-1', status: 'PENDING', created_at: '2026-10-01T00:00:00Z', submissions: [] }] }, 'r-1'));
  assert.doesNotMatch(blind, /alloc-1|budget/i);
});

test('GRAPH_SELECT embeds the budget allocation id', () => {
  const { GRAPH_SELECT } = require('../src/services/pipelineQueries');
  assert.match(GRAPH_SELECT, /budget:budget_allocations\(id\)/);
});
