const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_ANON_KEY = 'test-anon-key';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';

const { saveEvaluatorProfile } = require('../src/services/evaluatorProfiles');
const { listEvaluators } = require('../src/services/pipelineQueries');
const evaluatorId = '00000000-0000-4000-8000-000000000001';
const untaggedId = '00000000-0000-4000-8000-000000000002';
const proponentId = '00000000-0000-4000-8000-000000000003';
const input = { disciplines: ['Engineering'], highestDegree: 'PhD in Engineering', qualifications: 'Published research on water quality.' };

function fixture({ profileError = null, userError = null } = {}) {
  const calls = [], writes = [];
  const people = [
    { id: evaluatorId, role: 'EVALUATOR', first_name: 'Ana', last_name: 'Cruz', email: 'ana@example.org', departments: { name: 'Engineering' } },
    { id: untaggedId, role: 'EVALUATOR', first_name: 'Ben', last_name: 'Uy', email: 'ben@example.org', college_department: 'Science' },
    { id: proponentId, role: 'PROPONENT', first_name: 'Proponent' },
    { id: 'staff', role: 'RPDU' }, { id: 'admin', role: 'ADMIN' },
  ];
  const stored = new Map([[evaluatorId, { user_id: evaluatorId, disciplines: input.disciplines, highest_degree: input.highestDegree, qualifications: input.qualifications }]]);
  const reviews = [
    { evaluator_id: evaluatorId, proposal: { status: 'UNDER_REVIEW' } },
    { evaluator_id: evaluatorId, proposal: { status: 'REJECTED' } },
    { evaluator_id: untaggedId, proposal: { status: 'UNDER_REVIEW' } },
  ];
  const db = { from(table) {
    assert.ok(['users', 'technical_reviews', 'evaluator_profiles'].includes(table));
    const call = { table, filters: {} };
    calls.push(call);
    const response = () => {
      if (table === 'users') return { data: people.filter((person) => Object.entries(call.filters).every(([key, value]) => person[key] === value)), error: userError };
      if (table === 'technical_reviews') return { data: reviews, error: null };
      return { data: [...stored.values()], error: profileError };
    };
    const query = {
      select(columns) { call.columns = columns; return query; },
      eq(key, value) { call.filters[key] = value; return query; },
      order() { return query; },
      upsert(value, options) { assert.deepEqual(options, { onConflict: 'user_id' }); call.write = value; return query; },
      async maybeSingle() { const result = response(); return { ...result, data: result.data[0] || null }; },
      async single() {
        assert.equal(table, 'evaluator_profiles');
        if (profileError) return { data: null, error: profileError };
        stored.set(call.write.user_id, call.write);
        writes.push(call.write);
        return { data: call.write, error: null };
      },
      then(resolve, reject) { return Promise.resolve(response()).then(resolve, reject); },
    };
    return query;
  } };
  return { db, calls, writes, stored };
}

test('directory adds reviewer tags and qualifications without losing untagged accounts or workload', async () => {
  const f = fixture();
  const people = await listEvaluators(f.db);
  assert.equal(people.length, 2, 'Only evaluator accounts belong in this directory');
  assert.deepEqual(people[0], {
    id: evaluatorId,
    name: 'Ana Cruz',
    email: 'ana@example.org',
    department: 'Engineering',
    activeLoad: 1,
    totalProposals: 2,
    pendingEvaluations: 1,
    completedEvaluations: 1,
    remainingProposals: [{ id: '', title: 'Assigned research proposal', status: 'UNDER_REVIEW', currentRound: 1 }],
    accountStatus: 'PERMANENT',
    ...input,
  });
  assert.deepEqual(people[1], {
    id: untaggedId,
    name: 'Ben Uy',
    email: 'ben@example.org',
    department: 'Science',
    activeLoad: 1,
    totalProposals: 1,
    pendingEvaluations: 1,
    completedEvaluations: 0,
    remainingProposals: [{ id: '', title: 'Assigned research proposal', status: 'UNDER_REVIEW', currentRound: 1 }],
    accountStatus: 'PERMANENT',
    disciplines: [],
    highestDegree: '',
    qualifications: '',
  });
  assert.deepEqual(f.writes, []);
});

test('save normalizes tags, updates only the chosen profile, and allows clearing annotations', async () => {
  const f = fixture();
  const updated = await saveEvaluatorProfile(f.db, untaggedId, {
    disciplines: [' Agriculture ', 'agriculture', 'Water   Resources'], highestDegree: ' MSc ', qualifications: ' Relevant publications.\nReview experience. ',
  });
  assert.deepEqual(updated, { disciplines: ['Agriculture', 'Water Resources'], highestDegree: 'MSc', qualifications: 'Relevant publications.\nReview experience.' });
  assert.equal(f.writes[0].user_id, untaggedId);
  assert.ok(Number.isFinite(Date.parse(f.writes[0].updated_at)));
  assert.deepEqual((await listEvaluators(f.db)).find((person) => person.id === untaggedId).disciplines, updated.disciplines);
  assert.deepEqual(await saveEvaluatorProfile(f.db, untaggedId, { disciplines: [], highestDegree: '', qualifications: '' }), { disciplines: [], highestDegree: '', qualifications: '' });
  assert.deepEqual(f.stored.get(evaluatorId).disciplines, ['Engineering'], 'Other reviewer profiles are preserved');
});

test('invalid IDs, malformed annotations, excess limits, and account fields are rejected before any database query', async () => {
  const invalid = [
    null, [], {}, { ...input, disciplines: 'Engineering' }, { ...input, disciplines: [12] },
    { ...input, disciplines: [' '] }, { ...input, disciplines: ['A'.repeat(81)] },
    { ...input, disciplines: Array(21).fill('Engineering') }, { ...input, disciplines: ['A\0B'] },
    { ...input, highestDegree: null }, { ...input, highestDegree: 'x'.repeat(121) },
    { ...input, qualifications: ['Not text'] }, { ...input, qualifications: 'x'.repeat(5001) },
    { ...input, qualifications: 'A\0B' }, { ...input, role: 'ADMIN' }, { ...input, user_id: proponentId },
  ];
  const f = fixture();
  for (const body of invalid) await assert.rejects(saveEvaluatorProfile(f.db, evaluatorId, body), { status: 400 });
  await assert.rejects(saveEvaluatorProfile(f.db, 'invalid', input), { status: 400 });
  assert.equal(f.calls.length, 0);
});

test('missing and non-evaluator accounts cannot receive reviewer annotations', async () => {
  const f = fixture();
  for (const id of [proponentId, '00000000-0000-4000-8000-000000000099']) {
    await assert.rejects(saveEvaluatorProfile(f.db, id, input), { status: 404 });
  }
  assert.equal(f.calls.some((call) => call.table === 'evaluator_profiles'), false);
});

test('rollout preserves the old assignment list while missing storage blocks saving explicitly', async () => {
  for (const code of ['PGRST205', '42P01']) {
    const f = fixture({ profileError: { code } });
    const people = await listEvaluators(f.db);
    assert.equal(people.length, 2);
    assert.equal(people[0].activeLoad, 1);
    assert.deepEqual(people[0].disciplines, []);
    await assert.rejects(saveEvaluatorProfile(f.db, evaluatorId, input), { status: 503, message: /not been set up/ });
    assert.equal(f.writes.length, 0);
  }
  const unavailable = fixture({ profileError: { code: '42501', message: 'Permission denied' } });
  await assert.rejects(listEvaluators(unavailable.db), { status: 503 });
  await assert.rejects(saveEvaluatorProfile(unavailable.db, evaluatorId, input), { status: 503, message: /Unable to save/ });
  await assert.rejects(saveEvaluatorProfile(fixture({ userError: new Error('Unavailable') }).db, evaluatorId, input), { status: 503 });
});

test('directory and profile endpoints enforce RPDU/Admin permissions and validate writes', async (t) => {
  const express = require('express');
  const auth = require('../src/middlewares/auth/requireAuth');
  const supabase = require('../src/config/supabase');
  const f = fixture();
  const callers = ['staff', 'admin', proponentId, evaluatorId];
  t.mock.method(auth, 'requireAuth', (req, res, next) => {
    const id = req.headers.authorization?.replace('Bearer ', '');
    if (!callers.includes(id)) return res.status(401).json({ success: false });
    req.user = { id };
    next();
  });
  t.mock.method(supabase.admin, 'from', f.db.from);
  const app = express();
  app.use(express.json());
  app.use('/pipeline', require('../src/routes/pipeline'));
  app.use((error, req, res, next) => res.status(error.status || 500).json({ success: false, message: error.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve, reject) => { server.closeAllConnections(); server.close((error) => error ? reject(error) : resolve()); }));
  const base = `http://127.0.0.1:${server.address().port}/pipeline/evaluators`;

  for (const [caller, status] of [['staff', 200], ['admin', 200], [proponentId, 403], [evaluatorId, 403], ['', 401]]) {
    const headers = caller ? { Authorization: `Bearer ${caller}` } : {};
    const listed = await fetch(base, { headers });
    assert.equal(listed.status, status, `${caller || 'anonymous'} list access`);
    if (status === 200) assert.equal((await listed.json()).data.length, 2);
    const saved = await fetch(`${base}/${untaggedId}/profile`, { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
    assert.equal(saved.status, status, `${caller || 'anonymous'} edit access`);
    if (status === 200) assert.deepEqual((await saved.json()).data, input);
  }
  assert.equal(f.writes.length, 2, 'Only RPDU and Admin requests may persist changes');
  const malicious = await fetch(`${base}/${untaggedId}/profile`, { method: 'PUT', headers: { Authorization: 'Bearer staff', 'Content-Type': 'application/json' }, body: JSON.stringify({ ...input, role: 'ADMIN' }) });
  assert.equal(malicious.status, 400);
  assert.equal(f.writes.length, 2);
});
