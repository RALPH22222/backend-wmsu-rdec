const { test } = require('node:test');
const assert = require('node:assert/strict');

test('RPDU budget routes are limited to RPDU and ADMIN', async (t) => {
  const express = require('express');
  const auth = require('../src/middlewares/auth/requireAuth');
  const supabase = require('../src/config/supabase');
  const controller = require('../src/controllers/rpdu/rpduBudgetAllocationController');
  const callers = { staff: { role: 'RPDU' }, admin: { role: 'ADMIN' }, proponent: { role: 'PROPONENT' }, evaluator: { role: 'EVALUATOR' } };
  t.mock.method(auth, 'requireAuth', (req, res, next) => {
    const id = req.headers.authorization?.replace('Bearer ', '');
    if (!callers[id]) return res.sendStatus(401);
    req.user = { id }; next();
  });
  t.mock.method(supabase.admin, 'from', (table) => {
    assert.equal(table, 'users');
    let id;
    const query = { select: () => query, eq: (_, value) => { id = value; return query; }, maybeSingle: async () => ({ data: callers[id] }) };
    return query;
  });
  const ok = (req, res) => res.json({ success: true, data: [] });
  for (const name of ['getBudgetAllocationsForRpdu', 'getBudgetAllocationById', 'reviewBudgetAllocation']) {
    t.mock.method(controller, name, ok);
  }
  const app = express(); app.use(express.json());
  app.use('/budgets', require('../src/routes/rpdu/budgetAllocationRoutes'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}/budgets`;
  for (const caller of ['staff', 'admin', 'proponent', 'evaluator', '']) {
    const headers = { Authorization: `Bearer ${caller}`, 'Content-Type': 'application/json' };
    const expected = !caller ? 401 : ['staff', 'admin'].includes(caller) ? 200 : 403;
    for (const [method, path] of [['GET', ''], ['GET', '/abc'], ['POST', '/abc/review']]) {
      const response = await fetch(`${base}${path}`, { method, headers, ...(method === 'POST' ? { body: '{}' } : {}) });
      assert.equal(response.status, expected, `${caller || 'anonymous'} ${method} ${path || '/'}`);
    }
  }
});
