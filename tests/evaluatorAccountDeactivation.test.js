const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_ANON_KEY = 'test-anon-key';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';

const temp = require('../src/services/temporaryEvaluators');
const { getPortalAccess } = require('../src/utils/portalAccess');
const actions = require('../src/services/pipelineActions');
const queries = require('../src/services/pipelineQueries');

const evalId = '00000000-0000-4000-8000-000000000011';
const propId = '00000000-0000-4000-8000-000000000022';

test('deactivateEvaluator and reactivateEvaluator work for permanent evaluators, report remaining proposals, and block login/assignment while deactivated', async () => {
  const now = new Date('2026-11-21T01:00:00Z');
  let user = {
    id: evalId,
    role: 'EVALUATOR',
    first_name: 'Maria',
    middle_name: null,
    last_name: 'Santos',
    email: 'maria.santos@wmsu.edu.ph',
    college_department: 'CCS',
    created_at: '2026-10-01T00:00:00Z',
    is_temporary_evaluator: false,
    evaluator_closes_at: null,
    evaluator_reopened_at: null,
    evaluator_temp_password: null,
  };
  const reviews = [
    {
      id: 'rev-1',
      evaluator_id: evalId,
      detailed_proposal_id: propId,
      proposal: { id: propId, status: 'UNDER_REVIEW', current_round: 1, concept: { title: 'Smart Flood Monitoring' } },
      submissions: [],
    },
    {
      id: 'rev-2',
      evaluator_id: evalId,
      detailed_proposal_id: '00000000-0000-4000-8000-000000000023',
      proposal: { id: '00000000-0000-4000-8000-000000000023', status: 'APPROVED', current_round: 1, concept: { title: 'Rice Yield Study' } },
      submissions: [{ round: 1 }],
    },
  ];
  const proposalGraph = {
    id: propId, status: 'PENDING_ASSIGNMENT', current_round: 1, proponent_id: 'prop-user',
    funding_classification: 'INSTITUTIONAL', detailed_file_url: 'https://example.supabase.co/storage/v1/object/sign/proposals/m.pdf',
    concept: { screening: { decision: 'PASS' }, aihr: { verdict: 'PASS' } },
    reviews: [], declines: [], revisions: [], history: [],
  };

  const db = {
    from(table) {
      let patch = null;
      const q = {
        select: () => q,
        eq: () => q,
        order: () => q,
        update(v) { patch = v; return q; },
        async maybeSingle() {
          if (table === 'users') return { data: user, error: null };
          if (table === 'evaluator_profiles') return { data: { disciplines: ['AI'], highest_degree: '', qualifications: '' }, error: null };
          return { data: proposalGraph, error: null };
        },
        then(resolve) {
          if (table === 'users' && patch) {
            user = { ...user, ...patch };
            return Promise.resolve({ data: [user], error: null }).then(resolve);
          }
          if (table === 'users') return Promise.resolve({ data: [user], error: null }).then(resolve);
          if (table === 'technical_reviews') return Promise.resolve({ data: reviews, error: null }).then(resolve);
          if (table === 'evaluator_profiles') return Promise.resolve({ data: [{ user_id: evalId, disciplines: ['AI'], highest_degree: '', qualifications: '' }], error: null }).then(resolve);
          return Promise.resolve({ data: [], error: null }).then(resolve);
        },
      };
      return q;
    },
  };

  // List reports remaining proposal counts and titles accurately
  const rosterBefore = await queries.listEvaluators(db);
  assert.equal(rosterBefore[0].accountStatus, 'PERMANENT');
  assert.equal(rosterBefore[0].totalProposals, 2);
  assert.equal(rosterBefore[0].pendingEvaluations, 1);
  assert.equal(rosterBefore[0].completedEvaluations, 1);
  assert.equal(rosterBefore[0].remainingProposals.length, 1);
  assert.equal(rosterBefore[0].remainingProposals[0].title, 'Smart Flood Monitoring');

  // Deactivating sets evaluator_closes_at and blocks portal access & assignment
  const deactivated = await temp.deactivateEvaluator(db, evalId, now);
  assert.equal(deactivated.evaluator.accountStatus, 'DEACTIVATED');
  assert.equal(deactivated.evaluator.pendingEvaluations, 1);
  assert.equal(deactivated.evaluator.completedEvaluations, 1);

  // Already deactivated rejects with 409
  await assert.rejects(temp.deactivateEvaluator(db, evalId, now), { status: 409 });

  // Portal login access is denied with deactivated message
  user.evaluator_closes_at = '2020-01-01T00:00:00.000Z';
  const accessWhileDeactivated = await getPortalAccess(db, evalId);
  assert.equal(accessWhileDeactivated.allowed, false);
  assert.match(accessWhileDeactivated.reason, /deactivated/i);

  // Assigning a deactivated evaluator is blocked
  await assert.rejects(
    actions.assignEvaluator(db, { proposalId: propId, evaluatorId: evalId, actorId: 'head-1' }),
    { status: 409, message: /deactivated/i },
  );

  // Reactivating restores access immediately
  const reactivated = await temp.reactivateEvaluator(db, evalId, now);
  assert.equal(reactivated.evaluator.accountStatus, 'PERMANENT');
  assert.equal(user.evaluator_closes_at, null);
  assert.equal((await getPortalAccess(db, evalId)).allowed, true);

  // Already active rejects with 409
  await assert.rejects(temp.reactivateEvaluator(db, evalId, now), { status: 409 });
});

test('evaluator with no remaining proposals auto-deactivates in 12 hours and cancels countdown if assigned a new proposal', async () => {
  const now = new Date('2026-11-21T00:00:00Z');
  const after11h = new Date('2026-11-21T11:00:00Z');
  const after12h = new Date('2026-11-21T12:00:00Z');
  let user = {
    id: evalId,
    role: 'EVALUATOR',
    first_name: 'Carlos',
    last_name: 'Reyes',
    email: 'carlos@wmsu.edu.ph',
    is_temporary_evaluator: false,
    evaluator_closes_at: null,
    evaluator_reopened_at: null,
  };
  const reviews = [
    { id: 'rev-1', evaluator_id: evalId, proposal: { id: propId, status: 'UNDER_REVIEW', current_round: 1 }, submissions: [{ round: 1 }] },
  ];

  const db = {
    from(table) {
      let patch = null;
      const q = {
        select: () => q,
        eq: () => q,
        update(v) { patch = v; return q; },
        async maybeSingle() { return { data: user, error: null }; },
        then(resolve) {
          if (table === 'users' && patch) {
            user = { ...user, ...patch };
            return Promise.resolve({ data: [user], error: null }).then(resolve);
          }
          if (table === 'technical_reviews') return Promise.resolve({ data: reviews, error: null }).then(resolve);
          return Promise.resolve({ data: [], error: null }).then(resolve);
        },
      };
      return q;
    },
  };

  await temp.syncAfterEvaluationChange(db, evalId, now);
  assert.equal(user.evaluator_closes_at, '2026-11-21T12:00:00.000Z');
  assert.equal(temp.temporaryAccountState(user, after11h.getTime()).status, 'CLOSING_SOON');
  assert.equal(temp.isTemporaryEvaluatorClosed(user, after11h.getTime()), false);
  assert.equal(temp.temporaryAccountState(user, after12h.getTime()).status, 'DEACTIVATED');
  assert.equal(temp.isTemporaryEvaluatorClosed(user, after12h.getTime()), true);

  await temp.activateForProposalAssignment(db, evalId);
  assert.equal(user.evaluator_closes_at, null);
  assert.equal(temp.temporaryAccountState(user, after12h.getTime()).status, 'PERMANENT');
});

test('deactivate and reactivate routes enforce RPDU Head or ADMIN authority', async (t) => {
  const express = require('express');
  const auth = require('../src/middlewares/auth/requireAuth');
  const supabase = require('../src/config/supabase');
  const callers = { staff: { role: 'RPDU', is_rpdu_head: false }, head: { role: 'RPDU', is_rpdu_head: true }, admin: { role: 'ADMIN' }, evaluator: { role: 'EVALUATOR' } };
  t.mock.method(auth, 'requireAuth', (req, res, next) => {
    const id = req.headers.authorization?.replace('Bearer ', '');
    if (!callers[id]) return res.sendStatus(401);
    req.user = { id };
    next();
  });
  t.mock.method(supabase.admin, 'from', () => {
    let id;
    const q = { select: () => q, eq: (_, v) => { id = v; return q; }, maybeSingle: async () => ({ data: callers[id], error: null }) };
    return q;
  });
  t.mock.method(temp, 'deactivateEvaluator', async () => ({ evaluator: { id: evalId, accountStatus: 'DEACTIVATED' } }));
  t.mock.method(temp, 'reactivateEvaluator', async () => ({ evaluator: { id: evalId, accountStatus: 'PERMANENT' } }));

  const routerPath = require.resolve('../src/routes/pipeline/rpduRoutes');
  delete require.cache[routerPath];
  t.after(() => { delete require.cache[routerPath]; });

  const app = express();
  app.use(express.json());
  app.use(require(routerPath));
  app.use((error, req, res, next) => res.status(error.status || 500).json({ message: error.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;

  for (const [caller, expected] of [['staff', 403], ['evaluator', 403], ['head', 200], ['admin', 200], ['', 401]]) {
    const headers = caller ? { Authorization: `Bearer ${caller}` } : {};
    const deactRes = await fetch(`${base}/evaluators/${evalId}/deactivate`, { method: 'POST', headers });
    assert.equal(deactRes.status, expected, `${caller}: deactivate`);
    const reactRes = await fetch(`${base}/evaluators/${evalId}/reactivate`, { method: 'POST', headers });
    assert.equal(reactRes.status, expected, `${caller}: reactivate`);
  }
});
