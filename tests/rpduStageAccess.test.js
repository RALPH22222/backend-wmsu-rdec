const { test } = require('node:test');
const assert = require('node:assert/strict');

test('attendance and external clearance enforce server roles before mutations', async (t) => {
  const express = require('express');
  const auth = require('../src/middlewares/auth/requireAuth');
  const supabase = require('../src/config/supabase');
  const attendance = require('../src/services/aihrAttendance');
  const callers = { staff: { role: 'RPDU' }, head: { role: 'RPDU', is_rpdu_head: true }, admin: { role: 'ADMIN' }, proponent: { role: 'PROPONENT' }, evaluator: { role: 'EVALUATOR' } };
  const authenticate = (req, res, next) => {
    const id = req.headers.authorization?.replace('Bearer ', '');
    if (!callers[id]) return res.sendStatus(401);
    req.user = { id }; next();
  };
  t.mock.method(auth, 'requireAuth', authenticate);
  t.mock.method(auth, 'requireAuthWithoutCallWindow', authenticate);
  t.mock.method(supabase.admin, 'from', (table) => {
    assert.equal(table, 'users');
    let id;
    const query = { select: () => query, eq: (_, value) => { id = value; return query; }, maybeSingle: async () => ({ data: callers[id] }) };
    return query;
  });
  const saves = [], clearances = [];
  t.mock.method(attendance, 'readAttendance', async () => null);
  t.mock.method(attendance, 'saveAttendance', async (_, id, actor) => { saves.push(actor); return {}; });
  t.mock.method(supabase.admin, 'rpc', async (name, args) => { assert.equal(name, 'rpdu_clear_external'); clearances.push(args); return { data: 'proposal' }; });
  const app = express(); app.use(express.json());
  app.use('/aihr', require('../src/routes/aihr'));
  app.use('/pipeline', require('../src/routes/pipeline/rpduRoutes'));
  app.use((error, req, res, next) => res.status(error.status || 500).json({ message: error.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const id = '00000000-0000-4000-8000-000000000001';
  for (const caller of ['staff', 'head', 'admin', 'proponent', 'evaluator', '']) {
    const headers = { Authorization: `Bearer ${caller}`, 'Content-Type': 'application/json' };
    const expected = !caller ? 401 : ['staff', 'head', 'admin'].includes(caller) ? 200 : 403;
    for (const method of ['GET', 'PUT']) {
      const response = await fetch(`${base}/aihr/concepts/${id}/attendance`, { method, headers, ...(method === 'PUT' ? { body: '{}' } : {}) });
      assert.equal(response.status, expected, `${caller} ${method} attendance`);
    }
    const result = await fetch(`${base}/pipeline/external-funding-requests/${id}/clear`, { method: 'POST', headers, body: JSON.stringify({ is_rpdu_head: true }) });
    assert.equal(result.status, !caller ? 401 : ['head', 'admin'].includes(caller) ? 200 : 403, `${caller} clearance`);
  }
  assert.deepEqual(saves, ['staff', 'head', 'admin']);
  assert.equal(clearances.length, 2);
});
