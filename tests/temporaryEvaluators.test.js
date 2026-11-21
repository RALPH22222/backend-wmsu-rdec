const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_ANON_KEY = 'test-anon-key';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';

const temp = require('../src/services/temporaryEvaluators');
const { getPortalAccess } = require('../src/utils/portalAccess');
const actions = require('../src/services/pipelineActions');

const evalId = '00000000-0000-4000-8000-000000000010';
const propId = '00000000-0000-4000-8000-000000000020';

test('validateTemporaryEvaluatorInput enforces fname, optional MI, lname, email, and specialization', () => {
  const valid = temp.validateTemporaryEvaluatorInput({
    firstName: ' maria ',
    middleInitial: ' l. ',
    lastName: ' santos ',
    email: ' Maria.Santos@Example.ORG ',
    specialization: ' Agriculture , Environmental Science , agriculture ',
  });
  assert.deepEqual(valid, {
    firstName: 'Maria',
    middleInitial: 'L.',
    lastName: 'Santos',
    email: 'maria.santos@example.org',
    specializations: ['Agriculture', 'Environmental Science'],
  });

  const noMi = temp.validateTemporaryEvaluatorInput({
    firstName: 'jose',
    middleInitial: '',
    lastName: 'reyes',
    email: 'jose@example.org',
    specialization: 'Health',
  });
  assert.equal(noMi.firstName, 'Jose');
  assert.equal(noMi.middleInitial, null);
  assert.equal(noMi.lastName, 'Reyes');
  assert.deepEqual(noMi.specializations, ['Health']);

  for (const bad of [
    null,
    { firstName: '', lastName: 'Reyes', email: 'jose@example.org', specialization: 'Health' },
    { firstName: 'Jose123', lastName: 'Reyes', email: 'jose@example.org', specialization: 'Health' },
    { firstName: 'Jose', lastName: '999', email: 'jose@example.org', specialization: 'Health' },
    { firstName: 'Jose', lastName: '', email: 'jose@example.org', specialization: 'Health' },
    { firstName: 'Jose', lastName: 'Reyes', email: 'bad-email', specialization: 'Health' },
    { firstName: 'Jose', lastName: 'Reyes', email: 'user@localhost', specialization: 'Health' },
    { firstName: 'Jose', lastName: 'Reyes', email: 'a..b@example.com', specialization: 'Health' },
    { firstName: 'Jose', lastName: 'Reyes', email: 'a@b.c', specialization: 'Health' },
    { firstName: 'Jose', lastName: 'Reyes', email: 'jose@example.org', specialization: '   ' },
    { firstName: 'Jose', lastName: 'Reyes', email: 'jose@example.org', specialization: 'Health', role: 'ADMIN' },
  ]) {
    assert.throws(() => temp.validateTemporaryEvaluatorInput(bad), { status: 400 });
  }
});

test('createTemporaryEvaluator creates auth login, user row, and specialization profile, rolling back on write errors', async () => {
  let deletedId = null;
  let userRow = null;
  let profileRow = null;
  let profileShouldFail = false;
  let inviteUpserted = null;
  let inviteCleaned = false;

  const db = {
    auth: {
      admin: {
        async createUser(payload) {
          assert.equal(payload.email_confirm, true);
          assert.equal(payload.user_metadata.role, 'EVALUATOR');
          assert.equal(inviteUpserted?.email, payload.email);
          return { data: { user: { id: evalId } }, error: null };
        },
        async deleteUser(id) {
          deletedId = id;
          return { error: null };
        },
      },
    },
    from(table) {
      let ilikeEmail = null;
      let isDelete = false;
      const q = {
        select: () => q,
        ilike(_, val) { ilikeEmail = val; return q; },
        eq: () => q,
        delete() { isDelete = true; return q; },
        upsert(val) {
          if (table === 'users') userRow = { created_at: '2026-11-18T04:45:00.000Z', ...val };
          if (table === 'evaluator_profiles') profileRow = val;
          if (table === 'temporary_evaluator_invites') inviteUpserted = val;
          return q;
        },
        async maybeSingle() {
          return { data: ilikeEmail === 'taken@example.org' ? { id: 'existing' } : null, error: null };
        },
        async single() {
          if (table === 'evaluator_profiles' && profileShouldFail) {
            return { data: null, error: { message: 'profile down' } };
          }
          return { data: table === 'users' ? userRow : profileRow, error: null };
        },
        then(resolve) {
          if (table === 'temporary_evaluator_invites' && isDelete) inviteCleaned = true;
          return Promise.resolve({ data: null, error: null }).then(resolve);
        },
      };
      return q;
    },
  };

  await assert.rejects(temp.createTemporaryEvaluator(db, {
    body: { firstName: 'A', lastName: 'B', email: 'taken@example.org', specialization: 'IT' },
  }), { status: 409 });

  profileShouldFail = true;
  await assert.rejects(temp.createTemporaryEvaluator(db, {
    body: { firstName: 'A', lastName: 'B', email: 'new@example.org', specialization: 'IT' },
  }), { status: 503 });
  assert.equal(deletedId, evalId);
  assert.equal(inviteCleaned, true);

  profileShouldFail = false;
  inviteCleaned = false;
  const created = await temp.createTemporaryEvaluator(db, {
    body: { firstName: 'Elena', middleInitial: 'R.', lastName: 'Cruz', email: 'elena@example.org', specialization: 'Education, Statistics' },
  });
  assert.equal(created.evaluator.id, evalId);
  assert.equal(created.evaluator.name, 'Elena R. Cruz');
  assert.equal(created.evaluator.createdAt, '2026-11-18T04:45:00.000Z');
  assert.equal(created.evaluator.isTemporary, true);
  assert.equal(created.evaluator.accountStatus, 'ACTIVE');
  assert.equal(created.evaluator.totalProposals, 0);
  assert.equal(created.evaluator.temporaryPassword, created.credentials.temporaryPassword);
  assert.deepEqual(created.evaluator.disciplines, ['Education', 'Statistics']);
  assert.equal(created.credentials.email, 'elena@example.org');
  assert.ok(created.credentials.temporaryPassword.length >= 14);
  assert.equal(inviteCleaned, true);

  const queries = require('../src/services/pipelineQueries');
  const queryDb = {
    from(table) {
      const q = {
        select: () => q,
        eq: () => q,
        order: () => q,
        then(resolve) {
          if (table === 'users') return Promise.resolve({ data: [userRow], error: null }).then(resolve);
          if (table === 'technical_reviews') return Promise.resolve({ data: [{ evaluator_id: evalId, proposal: { status: 'APPROVED' } }, { evaluator_id: evalId, proposal: { status: 'UNDER_REVIEW' } }], error: null }).then(resolve);
          return Promise.resolve({ data: [profileRow], error: null }).then(resolve);
        },
      };
      return q;
    },
  };
  const headList = await queries.listEvaluators(queryDb, { includeTempCredentials: true });
  assert.equal(headList[0].createdAt, '2026-11-18T04:45:00.000Z');
  assert.equal(headList[0].totalProposals, 2);
  assert.equal(headList[0].activeLoad, 1);
  assert.equal(headList[0].temporaryPassword, created.credentials.temporaryPassword);
  const staffList = await queries.listEvaluators(queryDb, { includeTempCredentials: false });
  assert.equal(staffList[0].temporaryPassword, undefined);
});

test('temporary account closes 12h after all active reviews finish, blocks login until reopened AND assigned a proposal', async () => {
  const now = new Date('2026-11-18T00:00:00Z');
  const after12h = new Date('2026-11-18T12:00:00Z');
  let user = {
    id: evalId,
    role: 'EVALUATOR',
    first_name: 'Temp',
    middle_name: null,
    last_name: 'Eval',
    email: 'temp@example.org',
    is_temporary_evaluator: true,
    evaluator_closes_at: null,
    evaluator_reopened_at: null,
    is_eligible_to_submit: true,
  };
  let reviews = [
    { id: 'r1', proposal: { status: 'UNDER_REVIEW', current_round: 1 }, submissions: [{ round: 1 }] },
    { id: 'r2', proposal: { status: 'UNDER_REVIEW', current_round: 1 }, submissions: [] },
  ];

  const db = {
    from(table) {
      let patch = null;
      const q = {
        select: () => q,
        eq: () => q,
        update(v) { patch = v; return q; },
        async maybeSingle() {
          if (table === 'users') return { data: user, error: null };
          if (table === 'evaluator_profiles') return { data: { disciplines: ['AI'], highest_degree: '', qualifications: '' }, error: null };
          return { data: null, error: null };
        },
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

  // Still has r2 pending -> stays open (no closes_at)
  await temp.syncAfterEvaluationChange(db, evalId, now);
  assert.equal(user.evaluator_closes_at, null);
  assert.equal((await getPortalAccess(db, evalId)).allowed, true);

  // Now r2 submitted -> schedules closure in 12h
  reviews[1].submissions = [{ round: 1 }];
  await temp.syncAfterEvaluationChange(db, evalId, now);
  assert.equal(user.evaluator_closes_at, '2026-11-18T12:00:00.000Z');
  assert.equal(temp.temporaryAccountState(user, now.getTime()).status, 'CLOSING_SOON');
  assert.equal(temp.isTemporaryEvaluatorClosed(user, now.getTime()), false);

  // At +12h, account is CLOSED and login is denied
  assert.equal(temp.temporaryAccountState(user, after12h.getTime()).status, 'CLOSED');
  assert.equal(temp.isTemporaryEvaluatorClosed(user, after12h.getTime()), true);

  // Simulate post-12h closed user in getPortalAccess (Real Date.now >= past closesAt)
  user.evaluator_closes_at = '2020-01-01T00:00:00.000Z';
  assert.equal((await getPortalAccess(db, evalId)).allowed, false);

  // RPDU reopens with 0 pending work -> REOPEN_PENDING (still cannot log in until proposal assigned)
  const reopened = await temp.reopenTemporaryEvaluator(db, evalId, after12h);
  assert.equal(reopened.activatedImmediately, false);
  assert.equal(reopened.evaluator.accountStatus, 'REOPEN_PENDING');
  assert.equal((await getPortalAccess(db, evalId)).allowed, false);

  // Assigning a proposal activates the reopened account
  await temp.activateForProposalAssignment(db, evalId);
  assert.equal(user.evaluator_closes_at, null);
  assert.equal(user.evaluator_reopened_at, null);
  assert.equal((await getPortalAccess(db, evalId)).allowed, true);
});

test('assignEvaluator rejects CLOSED temporary evaluators and clears closure flags on REOPEN_PENDING', async () => {
  process.env.SUPABASE_URL = 'https://x';
  let user = { id: evalId, role: 'EVALUATOR', department_id: null, is_temporary_evaluator: true, evaluator_closes_at: '2020-01-01T00:00:00.000Z', evaluator_reopened_at: null };
  const proposal = {
    id: propId, status: 'PENDING_ASSIGNMENT', current_round: 1, proponent_id: 'prop-1',
    funding_classification: 'INSTITUTIONAL', detailed_file_url: 'https://x/storage/v1/object/sign/proposals/m.pdf',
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
        insert: () => q,
        update(v) { patch = v; return q; },
        async maybeSingle() {
          if (table === 'users') return { data: user, error: null };
          return { data: proposal, error: null };
        },
        async single() {
          return { data: { id: 'rev-1' }, error: null };
        },
        then(resolve) {
          if (table === 'users' && patch) user = { ...user, ...patch };
          return Promise.resolve({ data: [user], count: 1, error: null }).then(resolve);
        },
      };
      return q;
    },
  };

  await assert.rejects(actions.assignEvaluator(db, { proposalId: propId, evaluatorId: evalId, actorId: 'head-1' }), { status: 409, message: /closed/ });

  user.evaluator_reopened_at = '2026-11-18T01:00:00.000Z';
  const assigned = await actions.assignEvaluator(db, { proposalId: propId, evaluatorId: evalId, actorId: 'head-1' });
  assert.equal(assigned.proposal.id, propId);
  assert.equal(user.evaluator_closes_at, null);
  assert.equal(user.evaluator_reopened_at, null);
});

test('temporary evaluator creation and reopen routes enforce RPDU Head or ADMIN authority', async (t) => {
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
  t.mock.method(supabase.admin, 'from', (table) => {
    assert.equal(table, 'users');
    let id;
    const q = { select: () => q, eq: (_, v) => { id = v; return q; }, maybeSingle: async () => ({ data: callers[id], error: null }) };
    return q;
  });
  t.mock.method(temp, 'createTemporaryEvaluator', async () => ({ evaluator: { id: evalId }, credentials: { email: 'a@b.c', temporaryPassword: 'pw' } }));
  t.mock.method(temp, 'reopenTemporaryEvaluator', async () => ({ activatedImmediately: false, evaluator: { id: evalId } }));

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

  for (const [caller, expectedCreate, expectedReopen] of [['staff', 403, 403], ['evaluator', 403, 403], ['head', 201, 200], ['admin', 201, 200], ['', 401, 401]]) {
    const headers = caller ? { Authorization: `Bearer ${caller}`, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' };
    const createRes = await fetch(`${base}/evaluators/temporary`, { method: 'POST', headers, body: JSON.stringify({}) });
    assert.equal(createRes.status, expectedCreate, `${caller}: create temporary`);
    const reopenRes = await fetch(`${base}/evaluators/${evalId}/reopen`, { method: 'POST', headers });
    assert.equal(reopenRes.status, expectedReopen, `${caller}: reopen temporary`);
  }

  for (let i = 0; i < 9; i++) {
    const okRes = await fetch(`${base}/evaluators/temporary`, {
      method: 'POST',
      headers: { Authorization: 'Bearer head', 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(okRes.status, 201);
  }
  const limited = await fetch(`${base}/evaluators/temporary`, {
    method: 'POST',
    headers: { Authorization: 'Bearer head', 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
});

test('sendTemporaryEvaluatorInvitation sends link, stores hashed token, revokes prior invites, and rolls back on SMTP errors', async () => {
  const { createHash } = require('node:crypto');
  const invites = [];
  let sentMail = null;
  let smtpFail = false;

  const db = {
    from(table) {
      let ilikeEmail = null;
      let eqId = null;
      let insertPayload = null;
      let updatePayload = null;
      let isDelete = false;
      const q = {
        select: () => q,
        ilike(_, val) { ilikeEmail = val; return q; },
        eq(col, val) { if (col === 'id') eqId = val; return q; },
        is: () => q,
        gt: () => q,
        order: () => q,
        insert(val) { insertPayload = val; return q; },
        update(val) { updatePayload = val; return q; },
        delete() { isDelete = true; return q; },
        async maybeSingle() {
          return { data: ilikeEmail === 'existing@example.org' ? { id: 'u1' } : null, error: null };
        },
        async single() {
          const row = { id: `00000000-0000-4000-8000-00000000009${invites.length + 1}`, ...insertPayload };
          invites.push(row);
          return { data: row, error: null };
        },
        then(resolve) {
          if (table === 'temporary_evaluator_email_invitations' && isDelete && eqId) {
            const idx = invites.findIndex((item) => item.id === eqId);
            if (idx >= 0) invites.splice(idx, 1);
          }
          if (table === 'temporary_evaluator_email_invitations' && updatePayload && ilikeEmail) {
            for (const row of invites) {
              if (row.email.toLowerCase() === ilikeEmail.toLowerCase() && !row.accepted_at && !row.revoked_at) {
                row.revoked_at = updatePayload.revoked_at;
              }
            }
          }
          return Promise.resolve({ data: null, error: null }).then(resolve);
        },
      };
      return q;
    },
  };

  await assert.rejects(
    temp.sendTemporaryEvaluatorInvitation(db, { body: { email: 'ev@example.org' }, actorId: 'head-1' }, { emailConfigured: () => false }),
    { status: 503 },
  );
  assert.equal(invites.length, 0);

  await assert.rejects(
    temp.sendTemporaryEvaluatorInvitation(db, { body: { email: 'existing@example.org' }, actorId: 'head-1' }, { emailConfigured: () => true }),
    { status: 409 },
  );

  smtpFail = true;
  await assert.rejects(
    temp.sendTemporaryEvaluatorInvitation(db, { body: { email: 'ev@example.org' }, actorId: 'head-1' }, {
      emailConfigured: () => true,
      async sendNotificationEmail() { if (smtpFail) throw new Error('SMTP rejected'); },
    }),
    { status: 503 },
  );
  assert.equal(invites.length, 0, 'failed email cleans up pending invite row');

  smtpFail = false;
  const first = await temp.sendTemporaryEvaluatorInvitation(db, {
    body: { email: '  Dr.Reyes@Gmail.com ' },
    actorId: 'head-1',
    origin: 'http://localhost:5174',
  }, {
    emailConfigured: () => true,
    async sendNotificationEmail(payload) { sentMail = payload; return 'msg-1'; },
  });

  assert.equal(first.invitation.email, 'dr.reyes@gmail.com');
  assert.equal(first.invitation.emailStatus, 'SENT');
  assert.ok(first.inviteUrl.startsWith('http://localhost:5174/evaluator-invite?token='));
  const token = new URL(first.inviteUrl).searchParams.get('token');
  assert.equal(invites[0].token_hash, createHash('sha256').update(token).digest('hex'));
  assert.ok(sentMail.html.includes(first.inviteUrl));
  assert.ok(sentMail.text.includes(first.inviteUrl));

  // Sending again revokes the first pending invitation cleanly.
  const second = await temp.sendTemporaryEvaluatorInvitation(db, {
    body: { email: 'dr.reyes@gmail.com' },
    actorId: 'head-1',
    origin: 'https://evil.example',
  }, {
    emailConfigured: () => true,
    async sendNotificationEmail(payload) { sentMail = payload; return 'msg-2'; },
  });
  assert.ok(invites[0].revoked_at);
  assert.equal(invites[1].revoked_at, undefined);
  assert.ok(second.inviteUrl.startsWith('http://localhost:5173/evaluator-invite?token='), 'untrusted non-localhost Origin is ignored');
});

test('invited evaluator completes self-onboarding (name, specialization, password) via single-use token', async () => {
  const { createHash } = require('node:crypto');
  const rawToken = 'valid-token-value-1234567890abcdef';
  const tokenHash = createHash('sha256').update(rawToken).digest('hex');
  const inviteRow = {
    id: '00000000-0000-4000-8000-000000000077',
    email: 'invited@gmail.com',
    token_hash: tokenHash,
    created_at: '2026-11-18T00:00:00.000Z',
    expires_at: '2099-11-25T00:00:00.000Z',
    accepted_at: null,
    revoked_at: null,
    accepted_user_id: null,
  };
  let createdUserRow = null;
  let createdProfileRow = null;
  let createdPassword = null;
  const usersByEmail = new Set();

  const db = {
    auth: {
      admin: {
        async createUser(payload) {
          createdPassword = payload.password;
          return { data: { user: { id: evalId } }, error: null };
        },
        async deleteUser() { return { error: null }; },
      },
    },
    from(table) {
      const filters = {};
      let patch = null;
      let upsertVal = null;
      const q = {
        select: () => q,
        eq(c, v) { filters[c] = v; return q; },
        ilike(c, v) { filters[`ilike_${c}`] = v; return q; },
        is(c, v) { filters[`is_${c}`] = v; return q; },
        gt() { return q; },
        delete: () => q,
        upsert(val) { upsertVal = val; return q; },
        update(val) { patch = val; return q; },
        async maybeSingle() {
          if (table === 'temporary_evaluator_email_invitations' && patch) {
            if (filters.id === inviteRow.id && inviteRow.accepted_at === null && inviteRow.revoked_at === null) {
              inviteRow.accepted_at = patch.accepted_at;
              return { data: { id: inviteRow.id }, error: null };
            }
            return { data: null, error: null };
          }
          if (table === 'temporary_evaluator_email_invitations') {
            return { data: filters.token_hash === tokenHash ? { ...inviteRow } : null, error: null };
          }
          if (table === 'users') {
            return { data: usersByEmail.has((filters.ilike_email || '').toLowerCase()) ? { id: evalId } : null, error: null };
          }
          return { data: null, error: null };
        },
        async single() {
          if (table === 'users') {
            createdUserRow = { created_at: '2026-11-18T05:00:00.000Z', ...upsertVal };
            usersByEmail.add(createdUserRow.email.toLowerCase());
            return { data: createdUserRow, error: null };
          }
          createdProfileRow = upsertVal;
          return { data: createdProfileRow, error: null };
        },
        then(resolve) {
          if (table === 'temporary_evaluator_email_invitations' && patch && filters.id === inviteRow.id) {
            Object.assign(inviteRow, patch);
          }
          return Promise.resolve({ data: null, error: null }).then(resolve);
        },
      };
      return q;
    },
  };

  const inspected = await temp.getTemporaryEvaluatorInvitation(db, rawToken);
  assert.equal(inspected.email, 'invited@gmail.com');

  await assert.rejects(
    temp.getTemporaryEvaluatorInvitation(db, 'bad'),
    { status: 404 },
  );

  await assert.rejects(
    temp.completeTemporaryEvaluatorInvitation(db, {
      token: rawToken,
      body: { firstName: 'marco', lastName: 'polo', specialization: 'AI', password: 'short' },
    }),
    { status: 400 },
  );

  const completed = await temp.completeTemporaryEvaluatorInvitation(db, {
    token: rawToken,
    body: {
      firstName: 'marco',
      middleInitial: 'a.',
      lastName: 'polo',
      specialization: 'AI, Data Science',
      password: 'StrongPassword!9',
    },
  });
  assert.equal(completed.email, 'invited@gmail.com');
  assert.equal(completed.evaluator.name, 'Marco A. Polo');
  assert.deepEqual(completed.evaluator.disciplines, ['AI', 'Data Science']);
  assert.equal(completed.evaluator.temporaryPassword, undefined, 'evaluator-chosen password is not stored/returned');
  assert.equal(createdUserRow.evaluator_temp_password, null);
  assert.equal(createdPassword, 'StrongPassword!9');
  assert.equal(inviteRow.accepted_user_id, evalId);

  // Token cannot be inspected or completed again once used.
  await assert.rejects(temp.getTemporaryEvaluatorInvitation(db, rawToken), { status: 409 });
  await assert.rejects(temp.completeTemporaryEvaluatorInvitation(db, {
    token: rawToken,
    body: { firstName: 'marco', lastName: 'polo', specialization: 'AI', password: 'StrongPassword!9' },
  }), { status: 409 });
});

test('public invitation onboarding endpoints work unauthenticated while Head invite routes enforce Head/ADMIN', async (t) => {
  const express = require('express');
  const auth = require('../src/middlewares/auth/requireAuth');
  const supabase = require('../src/config/supabase');
  const callers = { staff: { role: 'RPDU', is_rpdu_head: false }, head: { role: 'RPDU', is_rpdu_head: true }, admin: { role: 'ADMIN' } };
  t.mock.method(auth, 'requireAuth', (req, res, next) => {
    const id = req.headers.authorization?.replace('Bearer ', '');
    if (!callers[id]) return res.sendStatus(401);
    req.user = { id };
    next();
  });
  t.mock.method(supabase.admin, 'from', (table) => {
    assert.equal(table, 'users');
    let id;
    const q = { select: () => q, eq: (_, v) => { id = v; return q; }, maybeSingle: async () => ({ data: callers[id], error: null }) };
    return q;
  });
  t.mock.method(temp, 'listPendingTemporaryEvaluatorInvitations', async () => []);
  t.mock.method(temp, 'sendTemporaryEvaluatorInvitation', async () => ({ invitation: { id: evalId, email: 'a@b.com', emailStatus: 'SENT' }, inviteUrl: 'http://localhost:5173/evaluator-invite?token=abc' }));
  t.mock.method(temp, 'getTemporaryEvaluatorInvitation', async () => ({ email: 'a@b.com', createdAt: '2026-11-18T00:00:00Z', expiresAt: '2026-11-25T00:00:00Z' }));
  t.mock.method(temp, 'completeTemporaryEvaluatorInvitation', async () => ({ email: 'a@b.com', evaluator: { id: evalId } }));

  const pipelineRouterPath = require.resolve('../src/routes/pipeline');
  const publicRouterPath = require.resolve('../src/routes/pipeline/evaluatorInvitePublicRoutes');
  const rpduRouterPath = require.resolve('../src/routes/pipeline/rpduRoutes');
  delete require.cache[pipelineRouterPath];
  delete require.cache[publicRouterPath];
  delete require.cache[rpduRouterPath];
  t.after(() => {
    delete require.cache[pipelineRouterPath];
    delete require.cache[publicRouterPath];
    delete require.cache[rpduRouterPath];
  });

  const app = express();
  app.use(express.json());
  app.use(require(pipelineRouterPath));
  app.use((error, req, res, next) => res.status(error.status || 500).json({ success: false, message: error.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;

  // Public onboarding endpoints work without Authorization
  const publicGet = await fetch(`${base}/evaluator-invitations/valid-token-value-1234567890abcdef`);
  assert.equal(publicGet.status, 200);
  const publicPost = await fetch(`${base}/evaluator-invitations/valid-token-value-1234567890abcdef/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(publicPost.status, 201);

  // RPDU Head invite management enforces role
  for (const [caller, expected] of [['', 401], ['staff', 403], ['head', 201], ['admin', 201]]) {
    const headers = caller ? { Authorization: `Bearer ${caller}`, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' };
    const res = await fetch(`${base}/evaluators/temporary/invitations`, { method: 'POST', headers, body: JSON.stringify({}) });
    assert.equal(res.status, expected);
  }
});

test('listPendingTemporaryEvaluatorInvitations deletes and excludes expired invitations', async () => {
  const now = new Date('2026-11-18T12:00:00Z');
  const rows = [
    { id: 'inv-active', email: 'active@example.org', created_at: '2026-11-18T11:00:00Z', expires_at: '2026-11-25T11:00:00Z', accepted_at: null, revoked_at: null },
    { id: 'inv-expired', email: 'expired@example.org', created_at: '2026-11-10T11:00:00Z', expires_at: '2026-11-18T11:59:00Z', accepted_at: null, revoked_at: null },
  ];
  let deletedExpired = false;
  const db = {
    from(table) {
      assert.equal(table, 'temporary_evaluator_email_invitations');
      let isDelete = false;
      const q = {
        select: () => q,
        delete() { isDelete = true; return q; },
        is: () => q,
        lte: () => q,
        gt: () => q,
        order: () => q,
        then(resolve) {
          if (isDelete) {
            deletedExpired = true;
            for (let i = rows.length - 1; i >= 0; i--) {
              if (Date.parse(rows[i].expires_at) <= now.getTime()) rows.splice(i, 1);
            }
            return Promise.resolve({ data: null, error: null }).then(resolve);
          }
          return Promise.resolve({ data: [...rows], error: null }).then(resolve);
        },
      };
      return q;
    },
  };

  const pending = await temp.listPendingTemporaryEvaluatorInvitations(db, now);
  assert.equal(deletedExpired, true);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].email, 'active@example.org');
});
