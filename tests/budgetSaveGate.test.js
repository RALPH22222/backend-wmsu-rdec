const { test } = require('node:test');
const assert = require('node:assert/strict');

const PROPOSAL_ID = 'cf1090fd-2e6d-463d-97e7-0e2821f3ea67';

const fakeAdmin = (proposedBudget) => {
  const calls = [];
  const from = (table) => {
    const call = { table, ops: [] };
    calls.push(call);
    const builder = {};
    for (const op of ['select', 'eq', 'order', 'update', 'insert', 'delete']) {
      builder[op] = (...args) => { call.ops.push(op); void args; return builder; };
    }
    const result = () => {
      const has = (op) => call.ops.includes(op);
      if (table === 'users') return { data: { role: 'PROPONENT' }, error: null };
      if (table === 'detailed_proposals') return { data: { id: PROPOSAL_ID, concept_proposal_id: 'c-1', proponent_id: 'ana', status: 'APPROVED' }, error: null };
      if (table === 'technical_clearances') return { data: { id: 'cl-1' }, error: null };
      if (table === 'concept_proposals') return { data: has('update') ? null : { id: 'c-1', proposed_budget: proposedBudget }, error: null };
      if (table === 'budget_allocations') return { data: has('insert') ? { id: 'alloc-1' } : null, error: null };
      return { data: [], error: null };
    };
    builder.maybeSingle = () => Promise.resolve(result());
    builder.single = () => Promise.resolve(result());
    builder.then = (resolve, reject) => Promise.resolve(result()).then(resolve, reject);
    return builder;
  };
  return { from, calls };
};

test('the LIB save answers 409 until the approved budget is set', async (t) => {
  const express = require('express');
  const auth = require('../src/middlewares/auth/requireAuth');
  const supabase = require('../src/config/supabase');
  if (!supabase.admin) supabase.admin = { from: () => { throw new Error('unmocked'); } };
  t.mock.method(auth, 'requireAuth', (req, res, next) => { req.user = { id: 'ana' }; next(); });
  let fake;
  t.mock.method(supabase.admin, 'from', (table) => fake.from(table));
  const app = express();
  app.use('/budgets', require('../src/routes/proponent/budgetAllocationRoutes'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const post = () => fetch(`http://127.0.0.1:${server.address().port}/budgets`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ana', 'Content-Type': 'application/json' },
    body: JSON.stringify({ proposalId: PROPOSAL_ID, totalLineItemAmount: 1000, libItems: [], metadata: {} }),
  });
  const budgetWrites = () => fake.calls.filter((c) => ['budget_allocations', 'budget_line_items'].includes(c.table)
    && c.ops.some((op) => ['insert', 'update', 'delete'].includes(op)));

  for (const unset of [0, null]) {
    fake = fakeAdmin(unset);
    const response = await post();
    assert.equal(response.status, 409, String(unset));
    assert.deepEqual(await response.json(), { success: false, message: 'The approved budget has not been set' });
    assert.equal(budgetWrites().length, 0, 'no allocation or line-item write');
  }

  fake = fakeAdmin(450000);
  const ok = await post();
  assert.equal(ok.status, 200);
  assert.ok(budgetWrites().length > 0, 'the save proceeds');
});
