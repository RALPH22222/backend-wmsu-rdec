const { test } = require('node:test');
const assert = require('node:assert/strict');

test('assignment and removal require server-loaded Head authority, even with forged request flags', async (t) => {
  const express = require('express');
  const auth = require('../src/middlewares/auth/requireAuth');
  const supabase = require('../src/config/supabase');
  const actions = require('../src/services/pipelineActions');
  const callers = { staff: { role: 'RPDU', is_rpdu_head: false }, head: { role: 'RPDU', is_rpdu_head: true }, admin: { role: 'ADMIN' }, proponent: { role: 'PROPONENT' } };
  t.mock.method(auth, 'requireAuth', (req, res, next) => {
    const id = req.headers.authorization?.replace('Bearer ', '');
    if (!callers[id]) return res.sendStatus(401);
    req.user = { id };
    next();
  });
  t.mock.method(supabase.admin, 'from', (table) => {
    assert.equal(table, 'users');
    let id;
    const query = { select: () => query, eq: (_, value) => { id = value; return query; }, maybeSingle: async () => ({ data: callers[id], error: null }) };
    return query;
  });
  const assigned = [];
  const removed = [];
  t.mock.method(actions, 'assignEvaluator', async (_, input) => { assigned.push(input.actorId); return { proposal: {}, warning: null }; });
  t.mock.method(actions, 'unassignEvaluator', async (_, input) => { removed.push(input.actorId); return {}; });
  const app = express();
  app.use(express.json());
  app.use(require('../src/routes/pipeline/rpduRoutes'));
  app.use((error, req, res, next) => res.status(error.status || 500).json({ message: error.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const id = '00000000-0000-4000-8000-000000000001';
  for (const [caller, expected] of [['staff', 403], ['head', 201], ['admin', 201], ['proponent', 403], ['', 401]]) {
    const headers = { Authorization: `Bearer ${caller}`, 'Content-Type': 'application/json' };
    const result = await fetch(`${base}/proposals/${id}/reviews`, { method: 'POST', headers, body: JSON.stringify({ evaluatorId: id, isHead: true, is_rpdu_head: true }) });
    assert.equal(result.status, expected, `${caller}: assign`);
    if (expected === 201) assert.equal((await result.json()).data.canManageReviewers, true);
    const deletion = await fetch(`${base}/reviews/${id}`, { method: 'DELETE', headers });
    assert.equal(deletion.status, expected === 201 ? 200 : expected, `${caller}: remove`);
  }
  assert.deepEqual(assigned, ['head', 'admin']);
  assert.deepEqual(removed, ['head', 'admin']);
});
