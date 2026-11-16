const { test } = require('node:test');
const assert = require('node:assert/strict');
const rules = require('../src/services/pipelineRules');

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

// ---- RPDU view, double-blind, and the AIHR verdict writing the approved budget ----

process.env.SUPABASE_URL = 'https://example.supabase.co';
const { toRpduProposal, toBlindReview, toProponentProposal } = require('../src/services/pipelineQueries');
const { applyApprovedBudget } = require('../src/services/pipelineActions');
const aihrQueries = require('../src/services/aihrQueries');
const { logVerdict } = require('../src/services/aihrActions');
const { formatTrackingProposal } = require('../src/services/proposalTracking');

const PROPOSAL_ID = 'cf1090fd-2e6d-463d-97e7-0e2821f3ea67';
const budgetRow = (overrides = {}) => ({
  id: PROPOSAL_ID, concept_proposal_id: 'c-1', proponent_id: 'ana-id', detailed_file_url: 'https://x/m.pdf',
  submitted_at: '2026-10-08T00:00:00Z', updated_at: '2026-10-09T00:00:00Z', status: 'APPROVED', current_round: 1,
  concept: { id: 'c-1', title: 'Smart Flood Monitoring', proposed_budget: 450000 },
  reviews: [{ id: 'r-a', evaluator_id: 'amy-id', status: 'APPROVED', accepted_at: '2026-10-09T00:00:01Z', created_at: '2026-10-09T00:00:01Z', submissions: [] }],
  revisions: [], clearance: [{ id: 'cl-1', issued_at: '2026-10-11T00:00:00Z' }], summaries: [], history: [],
  ...overrides,
});

test('toRpduProposal exposes approvedBudget only (no budgetAccepted/canSetApprovedBudget)', () => {
  const out = toRpduProposal(budgetRow());
  assert.equal(out.approvedBudget, 450000);
  assert.equal('budgetAccepted' in out, false);
  assert.equal('canSetApprovedBudget' in out, false);
  assert.equal(toRpduProposal(budgetRow({ concept: { id: 'c-1', title: 'T', proposed_budget: 0 } })).approvedBudget, null);
  assert.equal(toRpduProposal(budgetRow({ concept: { id: 'c-1', title: 'T', proposed_budget: '450000.00' } })).approvedBudget, 450000);
});

test('toBlindReview output contains no "proposed_budget" or "approvedBudget"', () => {
  const text = JSON.stringify(toBlindReview(budgetRow(), 'r-a'));
  assert.ok(text.length > 2, 'the seat resolves');
  for (const word of ['proposed_budget', 'approvedBudget', 'budgetAccepted', 'canSetApprovedBudget', '450000']) assert.equal(text.includes(word), false, word);
  const proponent = JSON.stringify(toProponentProposal(budgetRow()));
  for (const word of ['approvedBudget', 'budgetAccepted', 'canSetApprovedBudget']) assert.equal(proponent.includes(word), false, word);
});

// A chainable PostgREST stand-in (as in pipelineActions.test.js) that records every call, plus the verdict RPC.
const fakeDb = (responses = {}, { rpcError = null } = {}) => {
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
  const rpc = async (name, args) => { calls.push({ table: `rpc:${name}`, ops: [['rpc', args]] }); return { error: rpcError }; };
  return { from, rpc, calls };
};
const opsOf = (call, name) => call.ops.filter(([op]) => op === name).map(([, ...args]) => args);
const writes = (db) => db.calls.filter((c) => c.table.startsWith('rpc:') || c.ops.some(([op]) => ['update', 'insert', 'upsert', 'delete'].includes(op)));

const budgetDb = ({ conceptRows = [{ id: 'c-1' }], rpcError = null } = {}) => fakeDb({
  concept_proposals: { data: conceptRows, error: null },
  detailed_proposal_status_history: { data: { id: 'h-1' }, error: null },
}, { rpcError });

const SCORESHEET = 'https://example.supabase.co/storage/v1/object/sign/proposals/concepts/c-1/aihr.pdf';
const INVITATION = { event_date: '2000-01-01', recipients: [{ status: 'sent', sentAt: '1999-12-01T00:00:00Z', messageId: 'accepted' }] };
const aihrRow = (overrides = {}) => ({
  id: 'c-1', title: 'Study', proposed_budget: 0, screening: { decision: 'PASS' }, invitation: INVITATION,
  detail: { id: PROPOSAL_ID, status: 'PENDING_ASSIGNMENT', current_round: 1, funding_classification: null, detailed_file_url: 'https://example.supabase.co/storage/v1/object/sign/proposals/detail/manuscript.pdf', reviews: [] },
  aihr: { verdict: 'FAIL', score: null, presented_on: '2000-01-01', remarks: '', scoresheet_file_url: SCORESHEET },
  en_banc: null, proponent: { id: 'owner', first_name: 'Ana', last_name: 'Reyes' }, letters: [],
  ...overrides,
});
const verdict = (db, body) => logVerdict(db, { conceptId: 'c-1', actorId: 'rpdu-1', body: { presentedOn: '2000-01-01', score: '', remarks: '', ...body }, file: null });
const conditional = { verdict: 'CONDITIONALLY_APPROVED', fundingClassification: 'INSTITUTIONAL' };

test('valid amount: proposed_budget written after the RPC and note "Approved budget set: ₱…"', async (t) => {
  t.mock.method(aihrQueries, 'loadAihrConcept', async () => aihrRow());
  const db = budgetDb();
  await verdict(db, { ...conditional, approvedBudget: '450000' });
  const written = writes(db);
  assert.deepEqual(written.map((c) => c.table), ['rpc:rpdu_record_aihr_verdict', 'concept_proposals', 'detailed_proposal_status_history']);
  const [rpcCall, concept, history] = written;
  assert.deepEqual(Object.keys(rpcCall.ops[0][1]).sort(), ['actor_id', 'concept_id', 'funding_classification_value', 'presented_on_value', 'remarks_value', 'score_value', 'scoresheet_url_value', 'verdict_value'], 'the RPC signature is unchanged');
  const patch = opsOf(concept, 'update')[0][0];
  assert.deepEqual(Object.keys(patch).sort(), ['proposed_budget', 'updated_at']);
  assert.equal(patch.proposed_budget, 450000);
  assert.deepEqual(opsOf(concept, 'eq'), [['id', 'c-1']]);
  const entry = opsOf(history, 'insert')[0][0];
  assert.equal(entry.note, 'Approved budget set: ₱450,000.00');
  assert.deepEqual([entry.detailed_proposal_id, entry.status, entry.round, entry.changed_by], [PROPOSAL_ID, 'PENDING_ASSIGNMENT', 1, 'rpdu-1']);
});

test('a changed amount notes "Approved budget changed: ₱old → ₱new"', async (t) => {
  t.mock.method(aihrQueries, 'loadAihrConcept', async () => aihrRow({ proposed_budget: '450000.00' }));
  const db = budgetDb();
  await verdict(db, { ...conditional, approvedBudget: '380000' });
  assert.equal(opsOf(writes(db).at(-1), 'insert')[0][0].note, 'Approved budget changed: ₱450,000.00 → ₱380,000.00');
});

test('same amount appends no history', async (t) => {
  t.mock.method(aihrQueries, 'loadAihrConcept', async () => aihrRow({ proposed_budget: '450000.00' }));
  const db = budgetDb();
  await verdict(db, { ...conditional, approvedBudget: '450000.00' });
  assert.deepEqual(writes(db).map((c) => c.table), ['rpc:rpdu_record_aihr_verdict']);
});

test('FAIL ignores approvedBudget', async (t) => {
  t.mock.method(aihrQueries, 'loadAihrConcept', async () => aihrRow({ aihr: { verdict: 'PASS', score: null, presented_on: '2000-01-01', remarks: '', scoresheet_file_url: SCORESHEET } }));
  for (const approvedBudget of ['380000', 'abc', '', undefined]) {
    const db = budgetDb();
    await verdict(db, { verdict: 'FAIL', approvedBudget });
    assert.deepEqual(writes(db).map((c) => c.table), ['rpc:rpdu_record_aihr_verdict'], String(approvedBudget));
  }
});

test('no detailed proposal → amount written, no history', async (t) => {
  t.mock.method(aihrQueries, 'loadAihrConcept', async () => aihrRow({ detail: null }));
  // Legacy order: the verdict was logged before any detailed proposal existed (the current gate requires one, so stub the facts).
  t.mock.method(aihrQueries, 'factsOf', () => ({ screeningDecision: 'PASS', detailedSubmitted: true, invitation: INVITATION }));
  const db = budgetDb();
  await verdict(db, { ...conditional, approvedBudget: '300000' });
  assert.deepEqual(writes(db).map((c) => c.table), ['rpc:rpdu_record_aihr_verdict', 'concept_proposals']);
  assert.equal(opsOf(writes(db)[1], 'update')[0][0].proposed_budget, 300000);
});

test('RPC error → no concept update', async (t) => {
  t.mock.method(aihrQueries, 'loadAihrConcept', async () => aihrRow());
  const db = budgetDb({ rpcError: { code: 'XX000', message: 'boom' } });
  await assert.rejects(verdict(db, { ...conditional, approvedBudget: '450000' }), { status: 503 });
  assert.deepEqual(writes(db).map((c) => c.table), ['rpc:rpdu_record_aihr_verdict']);
});

test('concept update fails after the RPC → message says the verdict was saved', async (t) => {
  t.mock.method(aihrQueries, 'loadAihrConcept', async () => aihrRow());
  const db = budgetDb({ conceptRows: [] });
  await assert.rejects(verdict(db, { ...conditional, approvedBudget: '450000' }),
    (error) => error.status === 409 && error.message.startsWith('The verdict was saved, but the approved budget was not:'));
});

test('CONDITIONALLY_APPROVED without approvedBudget → 400 "Enter the approved budget"; a bad amount → 400 before the RPC', async (t) => {
  t.mock.method(aihrQueries, 'loadAihrConcept', async () => aihrRow());
  for (const approvedBudget of [undefined, '', '   ', null]) {
    const db = budgetDb();
    await assert.rejects(verdict(db, { ...conditional, approvedBudget }), { status: 400, message: 'Enter the approved budget' });
    assert.equal(writes(db).length, 0);
  }
  for (const [approvedBudget, message] of [['abc', 'Amount must be a positive number with at most two decimals'], ['0', 'Amount must be a positive number with at most two decimals'], ['100000000.01', 'Amount must not exceed ₱100,000,000.00']]) {
    const db = budgetDb();
    await assert.rejects(verdict(db, { ...conditional, approvedBudget }), { status: 400, message });
    assert.equal(writes(db).length, 0, approvedBudget);
  }
});

test('applyApprovedBudget: concept row gone → 409 and no history; change note carries the round', async () => {
  const detailedRow = { id: PROPOSAL_ID, status: 'APPROVED', current_round: 2 };
  const db = budgetDb({ conceptRows: [] });
  await assert.rejects(applyApprovedBudget(db, { conceptId: 'c-1', previousAmount: 0, amount: 1, detailedRow, actorId: 'rpdu-1' }),
    { status: 409, message: 'The proposal changed. Refresh and try again' });
  assert.deepEqual(writes(db).map((c) => c.table), ['concept_proposals']);
  const ok = budgetDb();
  await applyApprovedBudget(ok, { conceptId: 'c-1', previousAmount: 100, amount: 200.5, detailedRow, actorId: 'rpdu-1' });
  const entry = opsOf(writes(ok)[1], 'insert')[0][0];
  assert.deepEqual([entry.note, entry.status, entry.round], ['Approved budget changed: ₱100.00 → ₱200.50', 'APPROVED', 2]);
  const same = budgetDb();
  await applyApprovedBudget(same, { conceptId: 'c-1', previousAmount: 200.5, amount: 200.5, detailedRow, actorId: 'rpdu-1' });
  assert.equal(writes(same).length, 0);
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
