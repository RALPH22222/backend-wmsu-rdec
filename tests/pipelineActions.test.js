const { test } = require('node:test');
const assert = require('node:assert/strict');

const actions = require('../src/services/pipelineActions');

// A chainable PostgREST stand-in (as in enBancNotice.test.js): every call is recorded; terminal reads resolve from `responses[table](call)`.
const fakeDb = (responses = {}) => {
  const calls = [];
  const from = (table) => {
    const call = { table, ops: [] };
    calls.push(call);
    const builder = {};
    for (const op of ['select', 'eq', 'is', 'in', 'order', 'limit', 'update', 'insert', 'delete', 'upsert', 'contains']) {
      builder[op] = (...args) => { call.ops.push([op, ...args]); return builder; };
    }
    const result = () => {
      const handler = responses[table];
      return typeof handler === 'function' ? handler(call) : (handler || { data: null, error: null });
    };
    builder.maybeSingle = () => { call.ops.push(['maybeSingle']); return Promise.resolve(result()); };
    builder.single = () => { call.ops.push(['single']); return Promise.resolve(result()); };
    builder.then = (resolve, reject) => Promise.resolve(result()).then(resolve, reject);
    return builder;
  };
  return { from, calls };
};

const kinds = (call) => call.ops.map(([op]) => op);
const has = (call, op) => kinds(call).includes(op);
const callsOf = (db, table, op) => db.calls.filter((c) => c.table === table && has(c, op));

const REVIEW_ID = 'r-1';
const graph = { id: 'p-1', status: 'UNDER_REVIEW', current_round: 1, proponent_id: 'prop-1', reviews: [{ id: REVIEW_ID, evaluator_id: 'ev-1', accepted_at: null, submissions: [] }] };

/** technical_reviews handler: the assignment read, the seat delete, the panel count and the accept update, each overridable. */
/** `reread` answers the second single-seat read (the re-read after a zero-row write); by default the seat is still there. */
const reviewsHandler = ({ deleted = { data: [{ id: REVIEW_ID }], error: null }, count = { count: 2, error: null }, updated = { data: [{ id: REVIEW_ID }], error: null }, reread } = {}) => {
  let reads = 0;
  const seat = { data: { id: REVIEW_ID, detailed_proposal_id: 'p-1', evaluator_id: 'ev-1', accepted_at: null }, error: null };
  return (call) => {
    if (has(call, 'delete')) return deleted;
    if (has(call, 'update')) return updated;
    if (has(call, 'maybeSingle')) { reads += 1; return reads > 1 && reread ? reread : seat; }
    return count;
  };
};
const declinesHandler = ({ undo = { data: null, error: null } } = {}) => (call) => {
  if (has(call, 'insert')) return { data: { id: 'd-1' }, error: null };
  if (has(call, 'delete')) return undo;
  return { data: [], error: null };
};
const decline = { accept: false, reason: 'UNAVAILABLE', note: '' };

test('checkAnonymity stamps the checker, undo clears both columns, and closed or unsubmitted proposals refuse (409)', async () => {
  const previous = process.env.SUPABASE_URL;
  process.env.SUPABASE_URL = 'https://x';
  try {
    const base = { id: 'p-1', status: 'PENDING_ASSIGNMENT', current_round: 1, proponent_id: 'prop-1', detailed_file_url: 'https://x/storage/v1/object/sign/proposals/m.pdf', reviews: [], revisions: [], history: [] };
    const run = async (row, checked) => {
      const db = fakeDb({ detailed_proposals: (call) => (has(call, 'update') ? { data: [{ id: 'p-1' }], error: null } : { data: row, error: null }) });
      const result = await actions.checkAnonymity(db, { proposalId: 'p-1', actorId: 'rpdu-1', checked, expectedUpdatedAt: null });
      return { result, patch: callsOf(db, 'detailed_proposals', 'update')[0].ops.find(([op]) => op === 'update')[1] };
    };
    const marked = await run(base, true);
    assert.equal(marked.patch.anonymity_checked_by, 'rpdu-1');
    assert.ok(Number.isFinite(Date.parse(marked.patch.anonymity_checked_at)));
    assert.equal(marked.result.id, 'p-1');
    const undone = await run({ ...base, anonymity_checked_by: 'rpdu-1', anonymity_checked_at: '2026-10-29T00:00:00Z' }, false);
    assert.deepEqual([undone.patch.anonymity_checked_by, undone.patch.anonymity_checked_at], [null, null]);
    for (const row of [{ ...base, status: 'REJECTED' }, { ...base, status: 'FORWARDED_TO_REO' }, { ...base, detailed_file_url: 'pending-upload' }]) {
      const db = fakeDb({ detailed_proposals: { data: row, error: null } });
      await assert.rejects(actions.checkAnonymity(db, { proposalId: 'p-1', actorId: 'rpdu-1', checked: true, expectedUpdatedAt: null }), { status: 409 });
      assert.equal(callsOf(db, 'detailed_proposals', 'update').length, 0, 'nothing written');
    }
  } finally {
    if (previous === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = previous;
  }
});

test('decline: when settling the panel fails after the seat is deleted, the decline row is kept (I-1)', async () => {
  const db = fakeDb({
    detailed_proposals: { data: graph, error: null },
    technical_reviews: reviewsHandler({ count: { count: null, error: { message: 'count down' } } }),
    technical_review_declines: declinesHandler(),
  });
  await assert.rejects(actions.respondToInvitation(db, { reviewId: REVIEW_ID, userId: 'ev-1', body: decline }), (error) => error.status === 503);
  const [seatDelete] = callsOf(db, 'technical_reviews', 'delete');
  assert.ok(seatDelete, 'the seat was deleted');
  assert.deepEqual(seatDelete.ops.filter(([op]) => op === 'is'), [['is', 'accepted_at', null]], 'the decline deletes only an unaccepted seat');
  assert.equal(callsOf(db, 'technical_review_declines', 'insert').length, 1);
  assert.equal(callsOf(db, 'technical_review_declines', 'delete').length, 0, 'the decline must not be undone once the seat is gone');
});

test('decline: when the seat delete matches nothing (accepted meanwhile), the decline row is undone and 409 is returned', async () => {
  const db = fakeDb({
    detailed_proposals: { data: graph, error: null },
    technical_reviews: reviewsHandler({ deleted: { data: [], error: null } }),
    technical_review_declines: declinesHandler(),
  });
  await assert.rejects(actions.respondToInvitation(db, { reviewId: REVIEW_ID, userId: 'ev-1', body: decline }), (error) => error.status === 409);
  const undo = callsOf(db, 'technical_review_declines', 'delete');
  assert.equal(undo.length, 1);
  assert.deepEqual(undo[0].ops.find(([op]) => op === 'eq'), ['eq', 'id', 'd-1']);
});

test('decline: a failed undo is logged and the original error still surfaces', async () => {
  const db = fakeDb({
    detailed_proposals: { data: graph, error: null },
    technical_reviews: reviewsHandler({ deleted: { data: null, error: { code: 'XX000', message: 'db down' } } }),
    technical_review_declines: declinesHandler({ undo: { data: null, error: { message: 'undo down' } } }),
  });
  const warned = [];
  const original = console.warn;
  console.warn = (...args) => warned.push(args.join(' '));
  try {
    await assert.rejects(actions.respondToInvitation(db, { reviewId: REVIEW_ID, userId: 'ev-1', body: decline }), (error) => error.status === 503 && /db down/.test(error.message));
  } finally {
    console.warn = original;
  }
  assert.equal(warned.length, 1);
  assert.match(warned[0], /undo down/);
});

test('decline: a successful decline settles the panel back to PENDING_ASSIGNMENT', async () => {
  const db = fakeDb({
    detailed_proposals: (call) => (has(call, 'update') ? { data: [{ id: 'p-1', status: 'PENDING_ASSIGNMENT' }], error: null } : { data: graph, error: null }),
    technical_reviews: reviewsHandler({ count: { count: 2, error: null } }),
    technical_review_declines: declinesHandler(),
    detailed_proposal_status_history: { data: { id: 'h-1' }, error: null },
  });
  assert.deepEqual(await actions.respondToInvitation(db, { reviewId: REVIEW_ID, userId: 'ev-1', body: decline }), { accepted: false });
  const [update] = callsOf(db, 'detailed_proposals', 'update');
  assert.equal(update.ops.find(([op]) => op === 'update')[1].status, 'PENDING_ASSIGNMENT');
  assert.equal(callsOf(db, 'technical_review_declines', 'delete').length, 0);
});

test('accept: the compare-and-set answers 409 when no row was updated', async () => {
  const db = fakeDb({
    detailed_proposals: { data: graph, error: null },
    technical_reviews: reviewsHandler({ updated: { data: [], error: null } }),
  });
  await assert.rejects(actions.respondToInvitation(db, { reviewId: REVIEW_ID, userId: 'ev-1', body: { accept: true, declaration: true } }), (error) => error.status === 409);
  const [update] = callsOf(db, 'technical_reviews', 'update');
  assert.deepEqual(update.ops.filter(([op]) => op === 'is'), [['is', 'accepted_at', null]]);
});

test('decline: when the seat vanished (RPDU removed it meanwhile), the decline row is undone and 404 is returned', async () => {
  const db = fakeDb({
    detailed_proposals: { data: graph, error: null },
    technical_reviews: reviewsHandler({ deleted: { data: [], error: null }, reread: { data: null, error: null } }),
    technical_review_declines: declinesHandler(),
  });
  await assert.rejects(actions.respondToInvitation(db, { reviewId: REVIEW_ID, userId: 'ev-1', body: decline }), (error) => error.status === 404 && error.message === 'Assigned review not found.');
  assert.equal(callsOf(db, 'technical_review_declines', 'delete').length, 1);
});

test('accept: the compare-and-set answers 404 when the seat was removed before the write', async () => {
  const db = fakeDb({
    detailed_proposals: { data: graph, error: null },
    technical_reviews: reviewsHandler({ updated: { data: [], error: null }, reread: { data: null, error: null } }),
  });
  await assert.rejects(actions.respondToInvitation(db, { reviewId: REVIEW_ID, userId: 'ev-1', body: { accept: true, declaration: true } }), (error) => error.status === 404 && error.message === 'Assigned review not found.');
});

test('removeSeat is no longer exported', () => {
  assert.equal('removeSeat' in actions, false);
});

test('anonymity check rejects a stale screen and a manuscript replacement during save', async (t) => {
  const previous = process.env.SUPABASE_URL;
  process.env.SUPABASE_URL = 'https://example.supabase.co';
  t.after(() => { if (previous === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = previous; });
  const row = { id: 'p-1', status: 'PENDING_ASSIGNMENT', updated_at: '2026-10-29T02:00:00Z', detailed_file_url: `${process.env.SUPABASE_URL}/storage/v1/object/sign/proposals/current.pdf` };
  const db = fakeDb({ detailed_proposals: (call) => has(call, 'update') ? { data: [], error: null } : { data: row, error: null } });
  const input = { proposalId: row.id, actorId: 'rpdu-1', checked: true };
  await assert.rejects(actions.checkAnonymity(db, { ...input, expectedUpdatedAt: '2026-10-28T02:00:00Z' }), { status: 409 });
  assert.equal(callsOf(db, 'detailed_proposals', 'update').length, 0);
  await assert.rejects(actions.checkAnonymity(db, { ...input, expectedUpdatedAt: row.updated_at }), { status: 409 });
  const [update] = callsOf(db, 'detailed_proposals', 'update');
  assert.ok(update.ops.some(([op, key, value]) => op === 'eq' && key === 'detailed_file_url' && value === row.detailed_file_url));
  assert.ok(update.ops.some(([op, key, value]) => op === 'eq' && key === 'updated_at' && value === row.updated_at));
});
