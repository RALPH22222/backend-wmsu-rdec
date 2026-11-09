const { test } = require('node:test');
const assert = require('node:assert/strict');
const rules = require('../src/services/pipelineRules');

test('canSetApprovedBudget: window and accepted lock', () => {
  assert.equal(rules.canSetApprovedBudget({ status: 'UNDER_REVIEW', budgetAccepted: false }).reason, 'The approved budget is set after the technical review');
  assert.equal(rules.canSetApprovedBudget({ status: 'APPROVED', budgetAccepted: false }).ok, true);
  assert.equal(rules.canSetApprovedBudget({ status: 'FORWARDED_TO_REO', budgetAccepted: false }).ok, true);
  assert.equal(rules.canSetApprovedBudget({ status: 'APPROVED', budgetAccepted: true }).reason, 'The line-item budget is accepted; the approved budget is locked');
});

test('validateApprovedBudgetInput', () => {
  assert.deepEqual(rules.validateApprovedBudgetInput({ amount: 450000 }), { ok: true, value: { amount: 450000 } });
  assert.deepEqual(rules.validateApprovedBudgetInput({ amount: '450000.50' }).value, { amount: 450000.5 });
  for (const bad of [0, -1, 'abc', '450,000', 1.005, 100000000.01, undefined]) assert.equal(rules.validateApprovedBudgetInput({ amount: bad }).ok, false, String(bad));
  assert.equal(rules.validateApprovedBudgetInput({ amount: 100000000 }).ok, true);
});

test('validateApprovedBudgetInput: error copy and defaults', () => {
  assert.deepEqual(rules.validateApprovedBudgetInput({ amount: 'abc' }).errors, ['Amount must be a positive number with at most two decimals']);
  assert.deepEqual(rules.validateApprovedBudgetInput({ amount: 100000000.01 }).errors, ['Amount must not exceed ₱100,000,000.00']);
  assert.equal(rules.validateApprovedBudgetInput().ok, false);
  assert.deepEqual(rules.validateApprovedBudgetInput({ amount: ' 1200.5 ' }).value, { amount: 1200.5 });
  assert.equal(rules.validateApprovedBudgetInput({ amount: '12x50' }).ok, false);
  assert.equal(rules.validateApprovedBudgetInput({ amount: '1000000000000' }).errors[0], 'Amount must not exceed ₱100,000,000.00');
  assert.equal(rules.APPROVED_BUDGET_MAX, 100000000);
});

test('hasApprovedBudget reads the concept embed', () => {
  assert.equal(rules.hasApprovedBudget({ concept: { proposed_budget: 450000 } }), true);
  assert.equal(rules.hasApprovedBudget({ concept: [{ proposed_budget: 0 }] }), false);
  assert.equal(rules.hasApprovedBudget({ concept: [{ proposed_budget: '450000.00' }] }), true);
  assert.equal(rules.hasApprovedBudget({ concept: null }), false);
  assert.equal(rules.hasApprovedBudget(null), false);
});

// ---- Task 2: action, RPDU view fields, double-blind, tracking -------------

const { toRpduProposal, toBlindReview, toProponentProposal } = require('../src/services/pipelineQueries');
const actions = require('../src/services/pipelineActions');
const { formatTrackingProposal } = require('../src/services/proposalTracking');

const PROPOSAL_ID = 'cf1090fd-2e6d-463d-97e7-0e2821f3ea67';
const budgetRow = (overrides = {}) => ({
  id: PROPOSAL_ID, concept_proposal_id: 'c-1', proponent_id: 'ana-id', detailed_file_url: 'https://x/m.pdf',
  submitted_at: '2026-10-08T00:00:00Z', updated_at: '2026-10-09T00:00:00Z', status: 'APPROVED', current_round: 1,
  concept: { id: 'c-1', title: 'Smart Flood Monitoring', proposed_budget: 450000 },
  budget: [{ id: 'b-1', is_approved: false }],
  reviews: [{ id: 'r-a', evaluator_id: 'amy-id', status: 'APPROVED', accepted_at: '2026-10-09T00:00:01Z', created_at: '2026-10-09T00:00:01Z', submissions: [] }],
  revisions: [], clearance: [{ id: 'cl-1', issued_at: '2026-10-11T00:00:00Z' }], summaries: [], history: [],
  ...overrides,
});

test('toRpduProposal exposes approvedBudget/budgetAccepted/canSetApprovedBudget', () => {
  const out = toRpduProposal(budgetRow());
  assert.deepEqual([out.approvedBudget, out.budgetAccepted, out.canSetApprovedBudget], [450000, false, true]);
  const accepted = toRpduProposal(budgetRow({ budget: [{ id: 'b-1', is_approved: true }] }));
  assert.deepEqual([accepted.budgetAccepted, accepted.canSetApprovedBudget], [true, false]);
  assert.equal(toRpduProposal(budgetRow({ concept_proposal_id: null })).canSetApprovedBudget, false);
  assert.equal(toRpduProposal(budgetRow({ concept: { id: 'c-1', title: 'T', proposed_budget: 0 }, budget: [] })).approvedBudget, null);
  assert.equal(toRpduProposal(budgetRow({ concept: { id: 'c-1', title: 'T', proposed_budget: '450000.00' } })).approvedBudget, 450000);
  assert.equal(toRpduProposal(budgetRow({ status: 'UNDER_REVIEW' })).canSetApprovedBudget, false);
});

test('toBlindReview output contains no "proposed_budget" or "approvedBudget"', () => {
  const text = JSON.stringify(toBlindReview(budgetRow(), 'r-a'));
  assert.ok(text.length > 2, 'the seat resolves');
  for (const word of ['proposed_budget', 'approvedBudget', 'budgetAccepted', 'canSetApprovedBudget', '450000']) assert.equal(text.includes(word), false, word);
  const proponent = JSON.stringify(toProponentProposal(budgetRow()));
  for (const word of ['approvedBudget', 'budgetAccepted', 'canSetApprovedBudget']) assert.equal(proponent.includes(word), false, word);
});

// A chainable PostgREST stand-in (as in pipelineActions.test.js) that records every call.
const fakeDb = (responses = {}) => {
  const calls = [];
  const from = (table) => {
    const call = { table, ops: [] };
    calls.push(call);
    const builder = {};
    for (const op of ['select', 'eq', 'is', 'in', 'order', 'limit', 'update', 'insert', 'delete', 'upsert', 'neq']) {
      builder[op] = (...args) => { call.ops.push([op, ...args]); return builder; };
    }
    const result = () => { const h = responses[table]; return typeof h === 'function' ? h(call) : (h || { data: null, error: null }); };
    builder.maybeSingle = () => { call.ops.push(['maybeSingle']); return Promise.resolve(result()); };
    builder.single = () => { call.ops.push(['single']); return Promise.resolve(result()); };
    builder.then = (resolve, reject) => Promise.resolve(result()).then(resolve, reject);
    return builder;
  };
  return { from, calls };
};
const opsOf = (call, name) => call.ops.filter(([op]) => op === name).map(([, ...args]) => args);
const writes = (db) => db.calls.filter((c) => c.ops.some(([op]) => ['update', 'insert', 'upsert', 'delete'].includes(op)));

const budgetDb = (row, { casRows = [{ id: PROPOSAL_ID }], conceptRows = [{ id: 'c-1' }] } = {}) => fakeDb({
  detailed_proposals: (call) => (opsOf(call, 'update').length ? { data: casRows, error: null } : { data: row, error: null }),
  concept_proposals: { data: conceptRows, error: null },
  detailed_proposal_status_history: { data: { id: 'h-1' }, error: null },
});

test('setApprovedBudget touches only concept_proposals and history', async () => {
  const db = budgetDb(budgetRow({ concept: { id: 'c-1', title: 'T', proposed_budget: 0 }, budget: [] }));
  const out = await actions.setApprovedBudget(db, { proposalId: PROPOSAL_ID, actorId: 'rpdu-1', body: { amount: '450000' } });
  assert.equal(out.id, PROPOSAL_ID);
  const written = writes(db);
  assert.deepEqual(written.map((c) => c.table), ['detailed_proposals', 'concept_proposals', 'detailed_proposal_status_history']);
  const [cas, concept, history] = written;
  assert.deepEqual(Object.keys(opsOf(cas, 'update')[0][0]), ['updated_at'], 'the CAS writes only updated_at');
  assert.deepEqual(opsOf(cas, 'eq'), [['id', PROPOSAL_ID], ['status', 'APPROVED']]);
  const patch = opsOf(concept, 'update')[0][0];
  assert.equal(patch.proposed_budget, 450000);
  assert.deepEqual(Object.keys(patch).sort(), ['proposed_budget', 'updated_at']);
  assert.deepEqual(opsOf(concept, 'eq'), [['id', 'c-1']]);
  const entry = opsOf(history, 'insert')[0][0];
  assert.equal(entry.note, 'Approved budget set: ₱450,000.00');
  assert.deepEqual([entry.status, entry.round, entry.changed_by], ['APPROVED', 1, 'rpdu-1']);
});

test('setApprovedBudget notes a change, and refuses gates (409), bad input (400) and a lost CAS (409)', async () => {
  const changed = budgetDb(budgetRow());
  await actions.setApprovedBudget(changed, { proposalId: PROPOSAL_ID, actorId: 'rpdu-1', body: { amount: 380000 } });
  assert.equal(opsOf(writes(changed).at(-1), 'insert')[0][0].note, 'Approved budget changed: ₱450,000.00 → ₱380,000.00');

  for (const row of [budgetRow({ status: 'UNDER_REVIEW' }), budgetRow({ budget: [{ id: 'b-1', is_approved: true }] }), budgetRow({ concept_proposal_id: null })]) {
    const db = budgetDb(row);
    await assert.rejects(actions.setApprovedBudget(db, { proposalId: PROPOSAL_ID, actorId: 'rpdu-1', body: { amount: 1 } }), { status: 409 });
    assert.equal(writes(db).length, 0, 'nothing written');
  }
  const bad = budgetDb(budgetRow());
  await assert.rejects(actions.setApprovedBudget(bad, { proposalId: PROPOSAL_ID, actorId: 'rpdu-1', body: { amount: 'abc' } }), { status: 400, message: 'Amount must be a positive number with at most two decimals' });
  assert.equal(writes(bad).length, 0);
  const lost = budgetDb(budgetRow(), { casRows: [] });
  await assert.rejects(actions.setApprovedBudget(lost, { proposalId: PROPOSAL_ID, actorId: 'rpdu-1', body: { amount: 1 } }), { status: 409, message: 'The proposal changed. Refresh and try again' });
  assert.deepEqual(writes(lost).map((c) => c.table), ['detailed_proposals'], 'no concept or history write after a lost CAS');
  const vanished = budgetDb(budgetRow(), { conceptRows: [] });
  await assert.rejects(actions.setApprovedBudget(vanished, { proposalId: PROPOSAL_ID, actorId: 'rpdu-1', body: { amount: 1 } }), { status: 409, message: 'The proposal changed. Refresh and try again' });
  assert.deepEqual(writes(vanished).map((c) => c.table), ['detailed_proposals', 'concept_proposals'], 'no history write when the concept update matched no row');
});

test('tracking says Set the approved budget amount when cleared with no budget and proposed_budget 0', () => {
  const tracked = (proposed_budget, budget = []) => formatTrackingProposal({
    id: 'c-1', title: 'T', proposed_budget, screening: { decision: 'PASS' },
    detail: { id: PROPOSAL_ID, status: 'APPROVED', detailed_file_url: 'https://x/m.pdf', reviews: [{ evaluator_id: 'a' }], clearance: [{ id: 'cl-1' }], budget },
  });
  const unset = tracked(0);
  assert.deepEqual([unset.pendingAction, unset.responsible], ['Set the approved budget amount', 'RPDU']);
  assert.equal(tracked(null).pendingAction, 'Set the approved budget amount');
  const set = tracked(450000);
  assert.deepEqual([set.pendingAction, set.responsible], ['Submit the budget allocation', 'Proponent']);
  assert.equal(tracked(0, [{ id: 'b-1', is_approved: false }]).pendingAction, 'Approve the budget allocation');
});
