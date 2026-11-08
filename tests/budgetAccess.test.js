const { test, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const auth = require('../src/middlewares/auth/requireAuth');
const supabase = require('../src/config/supabase');
const { createFakeDb } = require('./helpers/fakeSupabase');
const { blindCodeFor } = require('../src/services/pipelineRules');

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
const A1 = '40000000-0000-4000-8000-000000000001';
const OLD = '2026-11-01T08:00:00.000000+00:00';
const REVIEW_JSON = JSON.stringify({ type: 'REVIEW', status: 'APPROVED', remarks: 'Accepted as submitted', reviewerName: 'Head', enBancApprovedAmount: 100000, routedForPresidentSignature: true, routedAt: '2026-11-02T08:00:00.000Z' });

const baseSeed = () => ({
  users: [
    { id: PROPONENT, role: 'PROPONENT', first_name: 'Pia', last_name: 'Proponent' },
    { id: OTHER, role: 'PROPONENT', first_name: 'Oto', last_name: 'Other' },
    { id: RPDU, role: 'RPDU', first_name: 'Rita', last_name: 'Officer' },
    { id: ADMIN, role: 'ADMIN', first_name: 'Ada', last_name: 'Admin' },
  ],
  concept_proposals: [
    { id: C1, proponent_id: PROPONENT, title: 'Seaweed study', proposed_budget: 100000, call_id: null },
    { id: C2, proponent_id: PROPONENT, title: 'Mangrove study', proposed_budget: 0, call_id: null },
    { id: C3, proponent_id: OTHER, title: 'Not mine', proposed_budget: 50000, call_id: null },
  ],
  detailed_proposals: [
    { id: D1, concept_proposal_id: C1, proponent_id: PROPONENT, status: 'APPROVED', submitted_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z' },
    { id: D2, concept_proposal_id: C2, proponent_id: PROPONENT, status: 'UNDER_REVIEW', submitted_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z' },
    { id: D3, concept_proposal_id: C3, proponent_id: OTHER, status: 'UNDER_REVIEW', submitted_at: '2026-11-02T00:00:00Z', updated_at: '2026-11-02T00:00:00Z' },
  ],
  call_for_proposals: [],
  budget_allocations: [],
  budget_line_items: [],
  professional_service_contracts: [],
  technical_clearances: [],
  aihr_results: [],
  en_banc_decisions: [],
  departments: [],
});

const withAllocation = (seed, { isApproved = false, review = null } = {}) => {
  seed.budget_allocations.push({ id: A1, detailed_proposal_id: D1, total_approved_amount: 1500, is_approved: isApproved, budget_pdf_url: null, created_at: OLD, updated_at: OLD });
  seed.budget_line_items.push(
    { id: 'li-1', budget_allocation_id: A1, category: 'PERSONNEL', amount: 1500, description: JSON.stringify({ id: 'x', description: 'Honoraria', year1: 1500, year2: 0, total: 1500, classType: 'PS', isStandard: true }) },
    { id: 'li-2', budget_allocation_id: A1, category: 'OTHER', amount: 0, description: JSON.stringify({ type: 'METADATA', projectDuration: '1 Year', studyLeader: 'Pia', coResearchers: [], projectStaff: [], compensationType: 'Honoraria', implementingDepartment: '', title: 'Seaweed study' }) },
  );
  if (review) seed.budget_line_items.push({ id: 'li-3', budget_allocation_id: A1, category: 'OTHER', amount: 0, description: review });
  return seed;
};

let db = createFakeDb(baseSeed());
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
  app.use('/proponent/budget-allocations', require('../src/routes/proponent/budgetAllocationRoutes'));
  app.use('/rpdu/budget-allocations', require('../src/routes/rpdu/budgetAllocationRoutes'));
  app.use((error, req, res, next) => res.status(error.status || 500).json({ message: error.message }));
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((resolve) => { mock.restoreAll(); server.closeAllConnections(); server.close(resolve); }));

const call = async (caller, method, path, body) => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${caller}`, 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
};
const save = (caller, body) => call(caller, 'POST', '/proponent/budget-allocations', body);
const lineItems = () => db.tables.budget_line_items.filter((r) => r.budget_allocation_id === A1);
const item = (overrides = {}) => ({ id: 'n1', classType: 'MOOE', description: 'Supplies', year1: '1000', year2: 500, total: 999999, ...overrides });

test('proponent POST → 403; RPDU POST without proposalId → 400', async () => {
  db = createFakeDb(baseSeed());
  const denied = await save(PROPONENT, { proposalId: D1, libItems: [item()] });
  assert.equal(denied.status, 403);
  assert.equal(db.log.length, 0);
  for (const proposalId of [undefined, '', 'not-a-uuid']) {
    const missing = await save(RPDU, { proposalId, libItems: [item()] });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.message, 'proposalId is required');
  }
  const unknown = await save(ADMIN, { proposalId: '99999999-0000-4000-8000-000000000009', libItems: [item()] });
  assert.equal(unknown.status, 404);
  assert.equal(db.log.length, 0, 'no proposal or allocation is ever created by a failed save');
});

test('RPDU list/detail without RPDU role → 403; RPDU → 200', async () => {
  db = createFakeDb(withAllocation(baseSeed()));
  for (const caller of [PROPONENT]) {
    assert.equal((await call(caller, 'GET', '/rpdu/budget-allocations')).status, 403);
    assert.equal((await call(caller, 'GET', `/rpdu/budget-allocations/${A1}`)).status, 403);
    assert.equal((await call(caller, 'POST', `/rpdu/budget-allocations/${A1}/review`, { decision: 'APPROVE' })).status, 403);
    assert.equal((await call(caller, 'POST', `/rpdu/budget-allocations/${A1}/reopen`, {})).status, 403);
  }
  for (const caller of [RPDU, ADMIN]) {
    const list = await call(caller, 'GET', '/rpdu/budget-allocations');
    assert.equal(list.status, 200);
    assert.equal(list.body.data.length, 1);
    assert.equal(list.body.data[0].updatedAt, OLD);
    assert.equal(list.body.data[0].reviewStatus, 'PENDING');
    assert.equal(list.body.data[0].callBudgetCap, 100000, 'ceiling is the concept proposed_budget');
    const detail = await call(caller, 'GET', `/rpdu/budget-allocations/${A1}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.data.allocationId, A1);
  }
});

test('save recomputes totals, rejects a ceiling breach with 400 "Line-item total exceeds the approved ceiling"', async () => {
  db = createFakeDb(baseSeed());
  db.tables.technical_clearances.push({ id: 'tc-1', detailed_proposal_id: D1 });
  const saved = await save(RPDU, { proposalId: C1, libItems: [item()], metadata: { title: 'Seaweed study' }, pdfFile: { dataUrl: 'data:application/pdf;base64,AAAA' } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.data.detailedProposalId, D1, 'a concept id resolves to its existing detailed proposal');
  assert.equal(saved.body.data.conceptProposalId, C1);
  assert.equal(saved.body.data.totalLineItemAmount, 1500);
  assert.equal(saved.body.data.itemsCount, 1);
  assert.equal(db.tables.detailed_proposals.length, 3, 'no detailed proposal is created');
  const [alloc] = db.tables.budget_allocations;
  assert.equal(alloc.total_approved_amount, 1500);
  assert.equal(alloc.budget_pdf_url ?? null, null, 'pdfFile is ignored');
  assert.equal(saved.body.data.updatedAt, alloc.updated_at);
  const rows = db.tables.budget_line_items.filter((r) => r.budget_allocation_id === alloc.id);
  const lib = rows.find((r) => r.category === 'MAINTENANCE');
  assert.equal(lib.amount, 1500);
  assert.deepEqual(JSON.parse(lib.description), { id: 'n1', description: 'Supplies', year1: 1000, year2: 500, total: 1500, classType: 'MOOE', isStandard: false });
  assert.equal(JSON.parse(rows.find((r) => r.category === 'OTHER').description).type, 'METADATA');

  const writes = db.log.length;
  const breach = await save(RPDU, { proposalId: D1, libItems: [item({ year1: 100000, year2: 0.02 })], expectedUpdatedAt: alloc.updated_at });
  assert.equal(breach.status, 400);
  assert.equal(breach.body.message, 'Line-item total exceeds the approved ceiling');
  assert.equal(db.log.length, writes, 'a refused save writes nothing');
  const invalid = await save(RPDU, { proposalId: D1, libItems: [item({ year1: -5 })], expectedUpdatedAt: alloc.updated_at });
  assert.equal(invalid.status, 400);
  assert.match(invalid.body.message, /Year 1 must be a number of 0 or more/);
});

test('two saves on a concept with proposed_budget 0: the second, larger total is accepted (200) and proposed_budget stays 0', async () => {
  db = createFakeDb(baseSeed());
  db.tables.technical_clearances.push({ id: 'tc-2', detailed_proposal_id: D2 });
  const first = await save(RPDU, { proposalId: D2, libItems: [item()] });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.data.totalLineItemAmount, 1500);
  const second = await save(RPDU, { proposalId: D2, libItems: [item({ year1: 400000, year2: 0 })], expectedUpdatedAt: first.body.data.updatedAt });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.data.totalLineItemAmount, 400000);
  assert.equal(db.tables.concept_proposals.find((c) => c.id === C2).proposed_budget, 0, 'a save never writes proposed_budget');
});

test('first save without a technical clearance → 409', async () => {
  db = createFakeDb(baseSeed());
  const refused = await save(RPDU, { proposalId: D2, libItems: [item()] });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.message, 'Issue the Certificate of Technical Review first');
  assert.equal(db.log.length, 0);
  assert.equal(db.tables.budget_allocations.length, 0);
});

test('save on an accepted budget → 409 "This budget is accepted. Reopen it before editing"', async () => {
  db = createFakeDb(withAllocation(baseSeed(), { isApproved: true, review: REVIEW_JSON }));
  const refused = await save(RPDU, { proposalId: D1, libItems: [item()], expectedUpdatedAt: OLD });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.message, 'This budget is accepted. Reopen it before editing');
  assert.equal(db.log.length, 0);
});

test('stale expectedUpdatedAt → 409 and no delete of line items', async () => {
  db = createFakeDb(withAllocation(baseSeed()));
  const stale = await save(RPDU, { proposalId: D1, libItems: [item()], expectedUpdatedAt: '2026-10-30T00:00:00.000000+00:00' });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.message, 'The budget changed. Reload and try again');
  assert.equal(db.log.length, 0);
  assert.equal(lineItems().length, 2);

  // Another save lands between the read and the compare-and-set update: zero rows updated, same 409.
  db.hooks.beforeUpdate = (table, tables) => {
    if (table === 'budget_allocations') tables.budget_allocations[0].updated_at = '2026-11-08T09:00:00.000000+00:00';
  };
  const raced = await save(RPDU, { proposalId: D1, libItems: [item()], expectedUpdatedAt: OLD });
  assert.equal(raced.status, 409);
  assert.equal(raced.body.message, 'The budget changed. Reload and try again');
  assert.ok(!db.log.some((entry) => entry.table === 'budget_line_items'), 'line items are untouched');
  assert.equal(lineItems().length, 2);
});

test('save preserves the REVIEW row and writes updated_at', async () => {
  const review = JSON.stringify({ type: 'REVIEW', status: 'REOPENED', remarks: 'Fix travel', reopenedBy: RPDU, enBancApprovedAmount: 100000 });
  db = createFakeDb(withAllocation(baseSeed(), { review }));
  const saved = await save(ADMIN, { proposalId: D1, libItems: [item(), item({ id: 'n2', classType: 'eo', description: 'Laptop', year1: 2000, year2: 0 })], expectedUpdatedAt: OLD });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const [alloc] = db.tables.budget_allocations;
  assert.ok(alloc.updated_at > OLD, 'updated_at moves forward');
  assert.equal(saved.body.data.updatedAt, alloc.updated_at);
  assert.equal(alloc.total_approved_amount, 3500);
  const rows = lineItems();
  assert.equal(rows.length, 4, 'two items, METADATA, REVIEW');
  assert.equal(rows.filter((r) => r.description === review).length, 1, 'REVIEW row kept verbatim');
  assert.equal(rows.find((r) => r.category === 'EQUIPMENT').amount, 2000);

  const read = await call(PROPONENT, 'GET', `/proponent/budget-allocations/proposal/${D1}`);
  assert.equal(read.status, 200);
  assert.equal(read.body.data.reviewStatus, 'REOPENED');
  assert.equal(read.body.data.updatedAt, alloc.updated_at);
});

test('reopen clears is_approved and sets REVIEW status REOPENED; refused (409) when the contract is notarized', async () => {
  db = createFakeDb(withAllocation(baseSeed(), { isApproved: true, review: REVIEW_JSON }));
  const reopened = await call(RPDU, 'POST', `/rpdu/budget-allocations/${A1}/reopen`, {});
  assert.equal(reopened.status, 200, JSON.stringify(reopened.body));
  assert.equal(reopened.body.data.allocationId, A1);
  assert.equal(reopened.body.data.isApproved, false);
  assert.equal(reopened.body.data.reviewStatus, 'REOPENED');
  const [alloc] = db.tables.budget_allocations;
  assert.equal(alloc.is_approved, false);
  assert.ok(alloc.updated_at > OLD);
  const reviewRows = lineItems().filter((r) => JSON.parse(r.description).type === 'REVIEW');
  assert.equal(reviewRows.length, 1);
  const parsed = JSON.parse(reviewRows[0].description);
  assert.equal(parsed.status, 'REOPENED');
  assert.equal(parsed.remarks, 'Accepted as submitted', 'existing review fields are merged, not dropped');
  assert.equal(parsed.reopenedBy, RPDU);
  assert.equal(parsed.reopenedByName, 'Rita Officer');
  assert.ok(parsed.reopenedAt);
  assert.equal(parsed.routedForPresidentSignature, false, 'a reopened budget is no longer routed for signature');
  assert.equal(parsed.routedAt, null);
  assert.equal(reopened.body.data.routedForPresidentSignature, false);

  const again = await call(RPDU, 'POST', `/rpdu/budget-allocations/${A1}/reopen`, {});
  assert.equal(again.status, 409);
  assert.equal(again.body.message, 'Only an accepted budget can be reopened');

  db = createFakeDb(withAllocation(baseSeed(), { isApproved: true }));
  db.tables.professional_service_contracts.push({ id: 'psc-1', detailed_proposal_id: D1, is_notarized: true });
  const notarized = await call(ADMIN, 'POST', `/rpdu/budget-allocations/${A1}/reopen`, {});
  assert.equal(notarized.status, 409);
  assert.equal(notarized.body.message, 'The contract is notarized; the budget can no longer change');
  assert.equal(db.tables.budget_allocations[0].is_approved, true);
  assert.equal(db.log.length, 0);

  db = createFakeDb(withAllocation(baseSeed(), { isApproved: true }));
  const noReview = await call(ADMIN, 'POST', `/rpdu/budget-allocations/${A1}/reopen`, {});
  assert.equal(noReview.status, 200);
  const inserted = lineItems().map((r) => JSON.parse(r.description)).find((p) => p.type === 'REVIEW');
  assert.equal(inserted.status, 'REOPENED');
  assert.equal(inserted.reopenedByName, 'Ada Admin');
  assert.equal((await call(ADMIN, 'POST', '/rpdu/budget-allocations/40000000-0000-4000-8000-000000000009/reopen', {})).status, 404);
});

test('proponent GET / returns one entry per own detailed proposal with allocation null when none exists', async () => {
  db = createFakeDb(withAllocation(baseSeed()));
  db.tables.technical_clearances.push({ id: 'tc-1', detailed_proposal_id: D1 });
  const list = await call(PROPONENT, 'GET', '/proponent/budget-allocations');
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.data.map((e) => e.detailedProposalId), [D2, D1], 'own proposals only, newest submission first');
  const [second, first] = list.body.data;
  assert.equal(second.allocation, null);
  assert.equal(second.hasClearance, false);
  assert.equal(second.title, 'Mangrove study');
  assert.equal(second.code, blindCodeFor({ id: D2, submitted_at: '2026-11-01T00:00:00Z' }));
  assert.equal(first.code, 'TR-2026-300000');
  assert.equal(first.hasClearance, true);
  assert.equal(first.allocation.allocationId, A1);
  assert.equal(first.allocation.reviewStatus, 'PENDING');
  assert.equal(first.allocation.updatedAt, OLD);
  assert.equal(first.allocation.libItems.length, 1);
  assert.equal(first.allocation.metadata.title, 'Seaweed study');

  const empty = await call(RPDU, 'GET', '/proponent/budget-allocations');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.data, []);
});
