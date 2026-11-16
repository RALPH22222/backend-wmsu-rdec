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
    for (const op of ['select', 'eq', 'is', 'in', 'order', 'limit', 'update', 'insert', 'delete', 'upsert', 'contains', 'or']) {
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

// ---- NDA gate ---------------------------------------------------------------

const rules = require('../src/services/pipelineRules');

/** Adds a Supabase storage stand-in to a fake db: uploads are recorded and signed as `https://x/storage/v1/object/sign/<bucket>/<path>`. */
const withStorage = (db, { uploadError = null } = {}) => {
  db.uploads = [];
  db.removed = [];
  db.storage = {
    from: (bucket) => ({
      upload: async (path) => { db.uploads.push({ bucket, path }); return { error: uploadError }; },
      createSignedUrl: async (path) => ({ data: { signedUrl: `https://x/storage/v1/object/sign/${bucket}/${path}` }, error: null }),
      remove: async (paths) => { db.removed.push(...paths); return { error: null }; },
    }),
  };
  return db;
};
const opArgs = (call, op) => call.ops.filter(([name]) => name === op).map(([, ...args]) => args);
const ndaFile = { buffer: Buffer.from('%PDF'), originalname: 'nda.pdf', mimetype: 'application/pdf' };
const ndaSeat = (extra = {}) => ({ id: REVIEW_ID, detailed_proposal_id: 'p-1', evaluator_id: 'ev-1', accepted_at: '2026-11-01T00:00:00Z', nda_file_url: null, nda_uploaded_at: null, nda_check_outcome: null, ...extra });
const ndaGraph = (seat) => ({ ...graph, reviews: [{ ...seat, submissions: [] }] });
/** technical_reviews handler for the NDA actions: the seat read answers `seat`, the compare-and-set answers `updated`. */
const ndaReviews = (seat, updated = { data: [{ id: REVIEW_ID }], error: null }) => (call) => (has(call, 'update') ? updated : { data: seat, error: null });
const withSupabaseUrl = (t) => {
  const previous = process.env.SUPABASE_URL;
  process.env.SUPABASE_URL = 'https://x';
  t.after(() => { if (previous === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = previous; });
};

test('uploadNda stores the scan as round 0 and resets the check with a compare-and-set that skips a verified NDA', async (t) => {
  withSupabaseUrl(t);
  const seat = ndaSeat();
  const db = withStorage(fakeDb({ detailed_proposals: { data: ndaGraph(seat), error: null }, technical_reviews: ndaReviews(seat) }));
  const review = await actions.uploadNda(db, { reviewId: REVIEW_ID, userId: 'ev-1', file: ndaFile });
  assert.equal(review.id, REVIEW_ID);
  assert.equal(db.uploads.length, 1);
  assert.equal(db.uploads[0].bucket, 'reviews');
  assert.match(db.uploads[0].path, /^r-1\/round-0-nda-[0-9a-f-]+\.pdf$/);
  const [update] = callsOf(db, 'technical_reviews', 'update');
  const patch = opArgs(update, 'update')[0][0];
  assert.equal(patch.nda_file_url, `https://x/storage/v1/object/sign/reviews/${db.uploads[0].path}`);
  assert.ok(Number.isFinite(Date.parse(patch.nda_uploaded_at)));
  assert.deepEqual([patch.nda_checked_at, patch.nda_checked_by, patch.nda_check_outcome, patch.nda_check_note], [null, null, null, '']);
  assert.deepEqual(opArgs(update, 'eq'), [['id', REVIEW_ID]]);
  assert.deepEqual(opArgs(update, 'or'), [['nda_check_outcome.is.null,nda_check_outcome.eq.REJECTED']]);
});

test('uploadNda answers 409 and removes the stored scan when the NDA was verified meanwhile', async (t) => {
  withSupabaseUrl(t);
  const seat = ndaSeat({ nda_file_url: 'https://x/storage/v1/object/sign/reviews/r-1/old.pdf', nda_uploaded_at: '2026-11-02T00:00:00Z' });
  const db = withStorage(fakeDb({ detailed_proposals: { data: ndaGraph(seat), error: null }, technical_reviews: ndaReviews(seat, { data: [], error: null }) }));
  await assert.rejects(actions.uploadNda(db, { reviewId: REVIEW_ID, userId: 'ev-1', file: ndaFile }), { status: 409, message: 'The NDA was already verified' });
  assert.deepEqual(db.removed, [db.uploads[0].path]);
});

test('uploadNda removes the replaced scan only after the compare-and-set wins; a first upload and the waived sentinel remove nothing', async (t) => {
  withSupabaseUrl(t);
  const run = async (seat) => {
    const db = withStorage(fakeDb({ detailed_proposals: { data: ndaGraph(seat), error: null }, technical_reviews: ndaReviews(seat) }));
    await actions.uploadNda(db, { reviewId: REVIEW_ID, userId: 'ev-1', file: ndaFile });
    return db.removed;
  };
  const prior = 'https://x/storage/v1/object/sign/reviews/r-1/round-0-nda-old.pdf';
  assert.deepEqual(await run(ndaSeat({ nda_file_url: prior, nda_uploaded_at: '2026-11-02T00:00:00Z', nda_check_outcome: 'REJECTED' })), ['r-1/round-0-nda-old.pdf']);
  assert.deepEqual(await run(ndaSeat({ nda_file_url: prior, nda_uploaded_at: '2026-11-02T00:00:00Z' })), ['r-1/round-0-nda-old.pdf']);
  assert.deepEqual(await run(ndaSeat()), []);
  assert.deepEqual(await run(ndaSeat({ nda_file_url: rules.NDA_WAIVED_SENTINEL, nda_check_outcome: 'REJECTED' })), []);
});

test('uploadNda refuses another evaluator\'s seat (404), a missing file (400) and a verified or unaccepted seat (409) before storing anything', async () => {
  const run = async (seat, input) => {
    const db = withStorage(fakeDb({ detailed_proposals: { data: ndaGraph(seat || ndaSeat()), error: null }, technical_reviews: ndaReviews(seat) }));
    let caught;
    await assert.rejects(actions.uploadNda(db, { reviewId: REVIEW_ID, userId: 'ev-1', file: ndaFile, ...input }), (error) => { caught = error; return true; });
    assert.equal(db.uploads.length, 0, 'nothing stored');
    assert.equal(callsOf(db, 'technical_reviews', 'update').length, 0, 'nothing written');
    return caught;
  };
  const foreign = await run(ndaSeat({ evaluator_id: 'ev-2' }), {});
  assert.deepEqual([foreign.status, foreign.message], [404, 'Assigned review not found.']);
  assert.equal((await run(null, {})).status, 404);
  assert.equal((await run(ndaSeat(), { file: undefined })).status, 400);
  const verified = await run(ndaSeat({ nda_file_url: 'https://x/a.pdf', nda_uploaded_at: '2026-11-02T00:00:00Z', nda_check_outcome: 'VERIFIED' }), {});
  assert.deepEqual([verified.status, verified.message], [409, 'The NDA was already verified']);
  assert.equal((await run(ndaSeat({ accepted_at: null }), {})).status, 409);
});

test('checkNda records the outcome with a compare-and-set on the loaded upload and an unchecked state', async () => {
  const seat = ndaSeat({ nda_file_url: 'https://x/a.pdf', nda_uploaded_at: '2026-11-02T00:00:00Z' });
  const db = fakeDb({ detailed_proposals: { data: ndaGraph(seat), error: null }, technical_reviews: ndaReviews(seat) });
  const proposal = await actions.checkNda(db, { reviewId: REVIEW_ID, actorId: 'rpdu-1', outcome: 'REJECTED', note: '  Unsigned page 2  ' });
  assert.equal(proposal.id, 'p-1');
  const [update] = callsOf(db, 'technical_reviews', 'update');
  const { nda_checked_at: checkedAt, ...patch } = opArgs(update, 'update')[0][0];
  assert.ok(Number.isFinite(Date.parse(checkedAt)));
  assert.deepEqual(patch, { nda_checked_by: 'rpdu-1', nda_check_outcome: 'REJECTED', nda_check_note: 'Unsigned page 2' });
  assert.deepEqual(opArgs(update, 'eq'), [['id', REVIEW_ID], ['nda_uploaded_at', '2026-11-02T00:00:00Z']]);
  assert.deepEqual(opArgs(update, 'is'), [['nda_check_outcome', null]]);
});

test('checkNda answers 409 when the NDA changed under the check, 400 on bad input, 404 for a missing seat and 409 when there is nothing to check', async () => {
  const pending = ndaSeat({ nda_file_url: 'https://x/a.pdf', nda_uploaded_at: '2026-11-02T00:00:00Z' });
  const raced = fakeDb({ detailed_proposals: { data: ndaGraph(pending), error: null }, technical_reviews: ndaReviews(pending, { data: [], error: null }) });
  await assert.rejects(actions.checkNda(raced, { reviewId: REVIEW_ID, actorId: 'rpdu-1', outcome: 'VERIFIED', note: '' }), { status: 409, message: 'The NDA changed. Refresh and check again' });
  for (const [seat, input, status] of [
    [pending, { outcome: 'MAYBE' }, 400],
    [pending, { outcome: 'REJECTED', note: '   ' }, 400],
    [ndaSeat(), { outcome: 'VERIFIED' }, 409],
    [{ ...pending, nda_check_outcome: 'VERIFIED' }, { outcome: 'VERIFIED' }, 409],
    [null, { outcome: 'VERIFIED' }, 404],
  ]) {
    const db = fakeDb({ detailed_proposals: { data: ndaGraph(seat || pending), error: null }, technical_reviews: ndaReviews(seat) });
    await assert.rejects(actions.checkNda(db, { reviewId: REVIEW_ID, actorId: 'rpdu-1', note: '', ...input }), { status });
    assert.equal(callsOf(db, 'technical_reviews', 'update').length, 0, 'nothing written');
  }
});

test('submitReview passes ndaVerified from the seat: an unchecked NDA refuses (409), a verified one reaches storage', async () => {
  const checklist = Object.fromEntries(rules.ASSESSMENT_POINTS.map((point) => [point.id, { present: 'NA', pageRef: '', comment: '' }]));
  const body = { recommendation: 'APPROVAL', checklist: JSON.stringify(checklist), remarks: 'A sufficiently long justification.' };
  const files = { assessment_file: [ndaFile], action_sheet_file: [ndaFile] };
  const run = (seat) => {
    const db = withStorage(fakeDb({ detailed_proposals: { data: ndaGraph({ ...seat, status: 'PENDING' }), error: null }, technical_reviews: ndaReviews(seat) }), { uploadError: { message: 'stop here' } });
    return { db, result: actions.submitReview(db, { reviewId: REVIEW_ID, userId: 'ev-1', body, files }) };
  };
  const unchecked = run(ndaSeat({ nda_file_url: 'https://x/a.pdf', nda_uploaded_at: '2026-11-02T00:00:00Z' }));
  await assert.rejects(unchecked.result, { status: 409, message: 'Your NDA must be verified by RPDU before you can evaluate' });
  assert.equal(unchecked.db.uploads.length, 0);
  const verified = run(ndaSeat({ nda_file_url: 'https://x/a.pdf', nda_uploaded_at: '2026-11-02T00:00:00Z', nda_check_outcome: 'VERIFIED' }));
  await assert.rejects(verified.result, { status: 503, message: /stop here/ });
  assert.ok(verified.db.uploads.length > 0, 'the gate let a verified NDA through');
});

// ---- Round completion: reconcileRound waits for RPDU's Evaluation Summary ---

const seatWith = (n, recommendation, status = 'PENDING') => ({
  id: `r-${n}`, evaluator_id: `ev-${n}`, status, assessment_file_url: null, action_sheet_url: null,
  submissions: recommendation ? [{ round: 1, recommendation, assessment_file_url: `https://x/a-${n}.pdf`, action_sheet_url: `https://x/s-${n}.pdf` }] : [],
});
const roundGraph = (status, recommendations) => ({ ...graph, status, reviews: recommendations.map((rec, i) => seatWith(i + 1, rec)) });
/** detailed_proposals handler: the graph read answers `row`; the compare-and-set update answers one matched row. */
const proposalsHandler = (row) => (call) => (has(call, 'update') ? { data: [{ id: row.id, status: 'X' }], error: null } : { data: row, error: null });
const historyHandler = { data: { id: 'h-1' }, error: null };
const updateArgs = (db, table) => callsOf(db, table, 'update').map((call) => opArgs(call, 'update')[0][0]);

test('reconcileRound: three current-round submissions on UNDER_REVIEW move the proposal to AWAITING_SUMMARY without mirroring seat status', async () => {
  const row = roundGraph('UNDER_REVIEW', ['APPROVAL', 'MAJOR_MODIFICATIONS', 'DISAPPROVAL']);
  const db = fakeDb({ detailed_proposals: proposalsHandler(row), detailed_proposal_status_history: historyHandler, technical_reviews: { data: [{ id: 'r' }], error: null } });
  const result = await actions.reconcileRound(db, 'p-1');
  assert.equal(result, null);
  const proposalUpdates = callsOf(db, 'detailed_proposals', 'update');
  assert.equal(proposalUpdates.length, 1);
  assert.equal(opArgs(proposalUpdates[0], 'update')[0][0].status, 'AWAITING_SUMMARY');
  assert.ok(opArgs(proposalUpdates[0], 'eq').some(([col, val]) => col === 'status' && val === 'UNDER_REVIEW'), 'compare-and-set on UNDER_REVIEW');
  const history = callsOf(db, 'detailed_proposal_status_history', 'insert');
  assert.equal(history.length, 1);
  const entry = opArgs(history[0], 'insert')[0][0];
  assert.equal(entry.note, 'Round 1 evaluations complete');
  assert.equal(entry.status, 'AWAITING_SUMMARY');
  assert.equal(entry.changed_by, null);
  const seatUpdates = updateArgs(db, 'technical_reviews');
  assert.equal(seatUpdates.length, 3, 'file links are still synced');
  for (const update of seatUpdates) {
    assert.ok(!('status' in update) || update.status === 'PENDING', `no non-PENDING seat status written: ${JSON.stringify(update)}`);
    assert.match(update.assessment_file_url, /^https:\/\/x\/a-\d\.pdf$/);
    assert.match(update.action_sheet_url, /^https:\/\/x\/s-\d\.pdf$/);
  }
});

test('reconcileRound: AWAITING_SUMMARY is left alone (no proposal update), seats without a submission reset to PENDING', async () => {
  const row = roundGraph('AWAITING_SUMMARY', ['APPROVAL', 'APPROVAL', 'APPROVAL']);
  const db = fakeDb({ detailed_proposals: proposalsHandler(row), detailed_proposal_status_history: historyHandler, technical_reviews: { data: [{ id: 'r' }], error: null } });
  assert.equal(await actions.reconcileRound(db, 'p-1'), null);
  assert.equal(callsOf(db, 'detailed_proposals', 'update').length, 0);
  assert.ok(updateArgs(db, 'technical_reviews').every((u) => !('status' in u)));

  const partial = { ...roundGraph('UNDER_REVIEW', ['APPROVAL', null, null]) };
  partial.reviews[1].status = 'APPROVED';
  const db2 = fakeDb({ detailed_proposals: proposalsHandler(partial), technical_reviews: { data: [{ id: 'r' }], error: null } });
  assert.equal(await actions.reconcileRound(db2, 'p-1'), null);
  assert.equal(callsOf(db2, 'detailed_proposals', 'update').length, 0, 'an incomplete round does not move');
  const updates = updateArgs(db2, 'technical_reviews');
  assert.deepEqual(updates.filter((u) => 'status' in u).map((u) => u.status), ['PENDING'], 'only the stale seat is reset');
});

test('reconcileRound: PENDING_ASSIGNMENT (partial panel) never mirrors recommendations onto seats', async () => {
  const row = roundGraph('PENDING_ASSIGNMENT', ['APPROVAL', 'DISAPPROVAL']);
  row.reviews[1].status = 'REJECTED';
  const db = fakeDb({ detailed_proposals: proposalsHandler(row), technical_reviews: { data: [{ id: 'r' }], error: null } });
  assert.equal(await actions.reconcileRound(db, 'p-1'), null);
  assert.equal(callsOf(db, 'detailed_proposals', 'update').length, 0);
  const updates = updateArgs(db, 'technical_reviews');
  assert.equal(updates.length, 2, 'file links are synced');
  assert.deepEqual(updates.filter((u) => 'status' in u).map((u) => u.status), ['PENDING'], 'the stale seat is reset, nothing is mirrored');
});

test('reconcileRound: two seats on UNDER_REVIEW, both submitted, does not move the proposal', async () => {
  const row = roundGraph('UNDER_REVIEW', ['APPROVAL', 'APPROVAL']);
  const db = fakeDb({ detailed_proposals: proposalsHandler(row), technical_reviews: { data: [{ id: 'r' }], error: null } });
  assert.equal(await actions.reconcileRound(db, 'p-1'), null);
  assert.equal(callsOf(db, 'detailed_proposals', 'update').length, 0);
});

test('syncSeatStatuses mirrors each current-round recommendation onto its seat', async () => {
  const row = roundGraph('REVISION_REQUESTED', ['APPROVAL', 'MAJOR_MODIFICATIONS', 'DISAPPROVAL']);
  const db = fakeDb({ technical_reviews: { data: [{ id: 'r' }], error: null } });
  await actions.syncSeatStatuses(db, row);
  assert.deepEqual(updateArgs(db, 'technical_reviews').map((u) => u.status), ['APPROVED', 'REVISION_REQUESTED', 'REJECTED']);
  const ids = callsOf(db, 'technical_reviews', 'update').map((call) => opArgs(call, 'eq').find(([col]) => col === 'id')[1]);
  assert.deepEqual(ids, ['r-1', 'r-2', 'r-3']);
});

test('syncSeatStatuses writes nothing when seats already match, and resets a seat without a submission to PENDING', async () => {
  const row = roundGraph('APPROVED', ['APPROVAL', null]);
  Object.assign(row.reviews[0], { status: 'APPROVED', assessment_file_url: 'https://x/a-1.pdf', action_sheet_url: 'https://x/s-1.pdf' });
  row.reviews[1].status = 'REJECTED';
  const db = fakeDb({ technical_reviews: { data: [{ id: 'r' }], error: null } });
  await actions.syncSeatStatuses(db, row);
  assert.deepEqual(updateArgs(db, 'technical_reviews').map((u) => u.status), ['PENDING']);
});

test('submitReview returns roundOutcome null after a successful submission', async () => {
  const checklist = Object.fromEntries(rules.ASSESSMENT_POINTS.map((point) => [point.id, { present: 'NA', pageRef: '', comment: '' }]));
  const body = { recommendation: 'APPROVAL', checklist: JSON.stringify(checklist), remarks: 'A sufficiently long justification.' };
  const files = { assessment_file: [ndaFile], action_sheet_file: [ndaFile] };
  const seat = ndaSeat({ nda_file_url: 'https://x/a.pdf', nda_uploaded_at: '2026-11-02T00:00:00Z', nda_check_outcome: 'VERIFIED' });
  const db = withStorage(fakeDb({
    detailed_proposals: { data: ndaGraph({ ...seat, status: 'PENDING' }), error: null },
    technical_reviews: ndaReviews(seat),
    technical_review_submissions: { data: null, error: null },
  }));
  const result = await actions.submitReview(db, { reviewId: REVIEW_ID, userId: 'ev-1', body, files });
  assert.ok('roundOutcome' in result);
  assert.equal(result.roundOutcome, null);
  assert.ok(result.review);
  assert.equal(callsOf(db, 'detailed_proposals', 'update').length, 0);
});

test('reconcileRound: an open-round seat with a submission and a stale non-PENDING status is reset to PENDING', async () => {
  const row = roundGraph('UNDER_REVIEW', ['APPROVAL', 'APPROVAL']);
  Object.assign(row.reviews[0], { status: 'APPROVED', assessment_file_url: 'https://x/a-1.pdf', action_sheet_url: 'https://x/s-1.pdf' });
  const db = fakeDb({ detailed_proposals: proposalsHandler(row), technical_reviews: { data: [{ id: 'r' }], error: null } });
  assert.equal(await actions.reconcileRound(db, 'p-1'), null);
  const first = callsOf(db, 'technical_reviews', 'update').find((call) => opArgs(call, 'eq').some(([col, val]) => col === 'id' && val === 'r-1'));
  assert.ok(first, 'the stale seat is written');
  assert.equal(opArgs(first, 'update')[0][0].status, 'PENDING');
  assert.ok(updateArgs(db, 'technical_reviews').every((u) => !('status' in u) || u.status === 'PENDING'), 'PENDING is the only status written');
});

// ---- Evaluation Summary: save and publish -----------------------------------

const summaryBody = { points: { sampling_design: 'Justify the sampling frame.' }, remarks: 'Tighten the sampling section.', coverNote: 'Please address the sampling plan.' };
const summaryGraph = (recommendations, summaries = []) => ({ ...roundGraph('AWAITING_SUMMARY', recommendations), concept: { title: 'Smart Flood Monitoring' }, summaries });
/** round_summaries handler: a draft insert answers `s-new`; the publish compare-and-set answers `published` (one row by default). */
const summariesHandler = ({ published = { data: [{ id: 's-1' }], error: null } } = {}) => (call) => {
  if (has(call, 'insert')) return { data: { id: 's-new' }, error: null };
  if (has(call, 'update')) return published;
  if (has(call, 'upsert')) return { data: [{ id: 's-1' }], error: null };
  return { data: null, error: null };
};
const publishDb = (row, handlers = {}) => withStorage(fakeDb({
  detailed_proposals: proposalsHandler(row),
  detailed_proposal_status_history: historyHandler,
  technical_reviews: { data: [{ id: 'r' }], error: null },
  round_summaries: summariesHandler(),
  proposal_action_sheets: { data: [{ id: 'as-1' }], error: null },
  users: { data: { first_name: 'Rhea', last_name: 'Po' }, error: null },
  ...handlers,
}));
const draft = { id: 's-1', round: 1, outcome: null, points: {}, remarks: '', cover_note: '', file_url: null, published_at: null };

test('publishSummary: CAS-publishes the summary, mirrors the seats, applies the outcome and generates the Action Sheet when revision is requested', async (t) => {
  withSupabaseUrl(t);
  const db = publishDb(summaryGraph(['APPROVAL', 'MAJOR_MODIFICATIONS', 'DISAPPROVAL'], [draft]));
  const result = await actions.publishSummary(db, { proposalId: 'p-1', round: 1, actorId: 'head-1', body: summaryBody });
  assert.equal(result.warning, null);
  assert.equal(result.proposal.id, 'p-1');
  const order = db.calls.filter((c) => has(c, 'update') || has(c, 'insert') || has(c, 'upsert')).map((c) => c.table);
  assert.deepEqual(order.slice(0, 6), ['round_summaries', 'technical_reviews', 'technical_reviews', 'technical_reviews', 'detailed_proposals', 'detailed_proposal_status_history']);
  const [cas] = callsOf(db, 'round_summaries', 'update');
  const patch = opArgs(cas, 'update')[0][0];
  assert.equal(patch.outcome, 'REVISION_REQUESTED');
  assert.equal(patch.cover_note, 'Please address the sampling plan.');
  assert.equal(patch.published_by, 'head-1');
  assert.match(patch.file_url, /^https:\/\/x\/storage\/v1\/object\/sign\/proposals\/p-1\/evaluation-summary-round-1-/);
  assert.deepEqual(opArgs(cas, 'eq'), [['id', 's-1']]);
  assert.deepEqual(opArgs(cas, 'is'), [['published_at', null]]);
  assert.equal(callsOf(db, 'round_summaries', 'insert').length, 0, 'the existing draft is reused');
  assert.deepEqual(updateArgs(db, 'technical_reviews').map((u) => u.status), ['APPROVED', 'REVISION_REQUESTED', 'REJECTED']);
  const [proposalUpdate] = callsOf(db, 'detailed_proposals', 'update');
  assert.equal(opArgs(proposalUpdate, 'update')[0][0].status, 'REVISION_REQUESTED');
  assert.ok(opArgs(proposalUpdate, 'eq').some(([col, val]) => col === 'status' && val === 'AWAITING_SUMMARY'));
  const entry = opArgs(callsOf(db, 'detailed_proposal_status_history', 'insert')[0], 'insert')[0][0];
  assert.equal(entry.note, 'Round 1 evaluation summary published');
  assert.equal(entry.changed_by, 'head-1');
  assert.equal(callsOf(db, 'proposal_action_sheets', 'upsert').length, 1);
  assert.equal(db.uploads.length, 2, 'the summary report and the action sheet');
});

test('publishSummary: without a draft row it inserts one first, then publishes it; APPROVED generates no Action Sheet', async (t) => {
  withSupabaseUrl(t);
  const db = publishDb(summaryGraph(['APPROVAL', 'APPROVAL', 'APPROVAL']));
  const result = await actions.publishSummary(db, { proposalId: 'p-1', round: 1, actorId: 'head-1', body: summaryBody });
  assert.equal(result.warning, null);
  assert.equal(callsOf(db, 'round_summaries', 'insert').length, 1);
  const [cas] = callsOf(db, 'round_summaries', 'update');
  assert.deepEqual(opArgs(cas, 'eq'), [['id', 's-new']]);
  assert.equal(opArgs(cas, 'update')[0][0].outcome, 'APPROVED');
  assert.equal(opArgs(callsOf(db, 'detailed_proposals', 'update')[0], 'update')[0][0].status, 'APPROVED');
  assert.equal(callsOf(db, 'proposal_action_sheets', 'upsert').length, 0);
});

test('publishSummary: a compare-and-set that matches nothing removes the stored report and answers 409 without a status write', async (t) => {
  withSupabaseUrl(t);
  const db = publishDb(summaryGraph(['APPROVAL', 'APPROVAL', 'APPROVAL'], [draft]), { round_summaries: summariesHandler({ published: { data: [], error: null } }) });
  await assert.rejects(actions.publishSummary(db, { proposalId: 'p-1', round: 1, actorId: 'head-1', body: summaryBody }), { status: 409, message: 'This summary was already published' });
  assert.equal(db.removed.length, 1);
  assert.equal(db.removed[0], db.uploads[0].path);
  assert.equal(callsOf(db, 'detailed_proposals', 'update').length, 0);
  assert.equal(callsOf(db, 'technical_reviews', 'update').length, 0);
});

test('publishSummary: a lost status compare-and-set answers 409 asking to press Publish again', async (t) => {
  withSupabaseUrl(t);
  const row = summaryGraph(['APPROVAL', 'APPROVAL', 'APPROVAL'], [draft]);
  const db = publishDb(row, { detailed_proposals: (call) => (has(call, 'update') ? { data: [], error: null } : { data: row, error: null }) });
  await assert.rejects(actions.publishSummary(db, { proposalId: 'p-1', round: 1, actorId: 'head-1', body: summaryBody }), { status: 409, message: 'The summary is published but the proposal status did not update. Press Publish again to finish.' });
});

test('publishSummary: a stale round whose summary is published does not apply its outcome to the current round (409)', async (t) => {
  withSupabaseUrl(t);
  const round1 = { ...draft, outcome: 'REVISION_REQUESTED', published_at: '2026-11-01T00:00:00Z' };
  const row = { ...summaryGraph(['APPROVAL', 'APPROVAL', 'APPROVAL'], [round1]), current_round: 2 };
  const db = publishDb(row);
  await assert.rejects(actions.publishSummary(db, { proposalId: 'p-1', round: 1, actorId: 'head-1', body: summaryBody }), { status: 409 });
  assert.equal(callsOf(db, 'detailed_proposals', 'update').length, 0);
  assert.equal(callsOf(db, 'technical_reviews', 'update').length, 0);
});

test('publishSummary retry: REVISION_REQUESTED builds the missing Action Sheet from the stored summary; an existing sheet is left alone', async (t) => {
  withSupabaseUrl(t);
  const published = { ...draft, outcome: 'REVISION_REQUESTED', published_at: '2026-11-08T00:00:00Z', points: { sampling_design: 'Stored comment.' }, remarks: 'Stored remarks.' };
  const missing = publishDb(summaryGraph(['APPROVAL', 'MINOR_MODIFICATIONS', 'APPROVAL'], [published]));
  const result = await actions.publishSummary(missing, { proposalId: 'p-1', round: 1, actorId: 'head-1', body: {} });
  assert.equal(result.warning, null);
  const upserts = callsOf(missing, 'proposal_action_sheets', 'upsert');
  assert.equal(upserts.length, 1);
  const values = opArgs(upserts[0], 'upsert')[0][0];
  assert.deepEqual(values.points, { sampling_design: 'Stored comment.' });
  assert.equal(values.other_comments, 'Stored remarks.');
  assert.equal(opArgs(callsOf(missing, 'detailed_proposals', 'update')[0], 'update')[0][0].status, 'REVISION_REQUESTED');

  const withSheet = { ...summaryGraph(['APPROVAL', 'MINOR_MODIFICATIONS', 'APPROVAL'], [published]), action_sheets: [{ id: 'as-1', round: 1 }] };
  const present = publishDb(withSheet);
  await actions.publishSummary(present, { proposalId: 'p-1', round: 1, actorId: 'head-1', body: {} });
  assert.equal(callsOf(present, 'proposal_action_sheets', 'upsert').length, 0);
  assert.equal(present.uploads.length, 0);
});

test('publishSummary: a half-published round (summary published, status still AWAITING_SUMMARY) only finishes the transition', async (t) => {
  withSupabaseUrl(t);
  // email_status already recorded: the finishing pass must not mail the proponent a second time.
  const published = { ...draft, outcome: 'APPROVED', published_at: '2026-11-08T00:00:00Z', email_status: 'SENT', file_url: 'https://x/storage/v1/object/sign/proposals/p-1/s.docx' };
  const db = publishDb(summaryGraph(['APPROVAL', 'APPROVAL', 'APPROVAL'], [published]));
  const result = await actions.publishSummary(db, { proposalId: 'p-1', round: 1, actorId: 'head-1', body: {} });
  assert.equal(result.warning, null);
  assert.equal(callsOf(db, 'round_summaries', 'update').length, 0);
  assert.equal(db.uploads.length, 0);
  assert.deepEqual(updateArgs(db, 'technical_reviews').map((u) => u.status), ['APPROVED', 'APPROVED', 'APPROVED']);
  assert.equal(opArgs(callsOf(db, 'detailed_proposals', 'update')[0], 'update')[0][0].status, 'APPROVED');
});

test('publishSummary: refuses a missing cover note (400) and a proposal not awaiting its summary (409) before storing anything', async (t) => {
  withSupabaseUrl(t);
  const db = publishDb(summaryGraph(['APPROVAL', 'APPROVAL', 'APPROVAL'], [draft]));
  await assert.rejects(actions.publishSummary(db, { proposalId: 'p-1', round: 1, actorId: 'head-1', body: { ...summaryBody, coverNote: '  ' } }), { status: 400 });
  const closed = publishDb({ ...summaryGraph(['APPROVAL', 'APPROVAL', 'APPROVAL']), status: 'APPROVED' });
  await assert.rejects(actions.publishSummary(closed, { proposalId: 'p-1', round: 1, actorId: 'head-1', body: summaryBody }), { status: 409 });
  assert.equal(db.uploads.length + closed.uploads.length, 0);
});

test('publishSummary: an Action Sheet failure becomes a warning, not an error', async (t) => {
  withSupabaseUrl(t);
  const db = publishDb(summaryGraph(['APPROVAL', 'MINOR_MODIFICATIONS', 'APPROVAL'], [draft]), { proposal_action_sheets: { data: null, error: { message: 'sheet down' } } });
  const result = await actions.publishSummary(db, { proposalId: 'p-1', round: 1, actorId: 'head-1', body: summaryBody });
  assert.match(result.warning, /^Summary published, but the Action Sheet could not be generated: .*sheet down.*\. Rebuild it from the Proposal Action Sheet card\.$/);
  assert.equal(opArgs(callsOf(db, 'detailed_proposals', 'update')[0], 'update')[0][0].status, 'REVISION_REQUESTED');
});

test('saveSummary inserts a missing draft, then writes it with a compare-and-set on an unpublished row; an empty cover note is fine', async () => {
  const db = publishDb(summaryGraph(['APPROVAL', 'APPROVAL', 'APPROVAL']));
  const result = await actions.saveSummary(db, { proposalId: 'p-1', round: 1, actorId: 'head-1', body: { ...summaryBody, coverNote: '' } });
  assert.equal(result.id, 'p-1');
  assert.equal(callsOf(db, 'round_summaries', 'upsert').length, 0, 'no unconditional upsert');
  const [insert] = callsOf(db, 'round_summaries', 'insert');
  const inserted = opArgs(insert, 'insert')[0][0];
  assert.equal(inserted.detailed_proposal_id, 'p-1');
  assert.equal(inserted.round, 1);
  const [cas] = callsOf(db, 'round_summaries', 'update');
  const values = opArgs(cas, 'update')[0][0];
  assert.deepEqual(values.points, summaryBody.points);
  assert.equal(values.remarks, 'Tighten the sampling section.');
  assert.equal(values.cover_note, '');
  assert.equal(values.prepared_by, 'head-1');
  assert.ok(Number.isFinite(Date.parse(values.updated_at)));
  assert.ok(!('published_at' in values) && !('outcome' in values));
  assert.deepEqual(opArgs(cas, 'eq'), [['id', 's-new']]);
  assert.deepEqual(opArgs(cas, 'is'), [['published_at', null]]);
  assert.equal(callsOf(db, 'detailed_proposals', 'update').length, 0);
});

test('saveSummary updates an existing draft in place (no insert)', async () => {
  const db = publishDb(summaryGraph(['APPROVAL', 'APPROVAL', 'APPROVAL'], [draft]));
  await actions.saveSummary(db, { proposalId: 'p-1', round: 1, actorId: 'head-1', body: summaryBody });
  assert.equal(callsOf(db, 'round_summaries', 'insert').length, 0);
  const [cas] = callsOf(db, 'round_summaries', 'update');
  assert.deepEqual(opArgs(cas, 'eq'), [['id', 's-1']]);
  assert.deepEqual(opArgs(cas, 'is'), [['published_at', null]]);
  assert.equal(opArgs(cas, 'update')[0][0].cover_note, 'Please address the sampling plan.');
});

test('saveSummary: a publish that lands between the gate read and the write answers 409 and overwrites nothing', async () => {
  // The graph read still shows the draft unpublished; the conditional update matches no row because the publish won.
  const db = publishDb(summaryGraph(['APPROVAL', 'APPROVAL', 'APPROVAL'], [draft]), { round_summaries: summariesHandler({ published: { data: [], error: null } }) });
  await assert.rejects(actions.saveSummary(db, { proposalId: 'p-1', round: 1, actorId: 'head-1', body: summaryBody }), { status: 409, message: 'This summary was already published' });
  const writes = db.calls.filter((c) => c.table === 'round_summaries' && (has(c, 'upsert') || has(c, 'insert') || has(c, 'update')));
  assert.equal(writes.length, 1, 'only the conditional update was attempted');
  assert.deepEqual(opArgs(writes[0], 'is'), [['published_at', null]]);
});

test('saveSummary: a concurrent insert (23505) falls through to the same conditional update', async () => {
  const db = publishDb(summaryGraph(['APPROVAL', 'APPROVAL', 'APPROVAL']), {
    round_summaries: (call) => {
      if (has(call, 'insert')) return { data: null, error: { code: '23505', message: 'duplicate key' } };
      if (has(call, 'update')) return { data: [], error: null };
      return { data: { id: 's-raced' }, error: null };
    },
  });
  await assert.rejects(actions.saveSummary(db, { proposalId: 'p-1', round: 1, actorId: 'head-1', body: summaryBody }), { status: 409, message: 'This summary was already published' });
  const [cas] = callsOf(db, 'round_summaries', 'update');
  assert.deepEqual(opArgs(cas, 'eq'), [['id', 's-raced']]);
  assert.deepEqual(opArgs(cas, 'is'), [['published_at', null]]);
});

test('saveSummary refuses a published summary (409) and a stale round (409)', async () => {
  const db = publishDb(summaryGraph(['APPROVAL', 'APPROVAL', 'APPROVAL'], [{ ...draft, published_at: '2026-11-08T00:00:00Z' }]));
  await assert.rejects(actions.saveSummary(db, { proposalId: 'p-1', round: 1, actorId: 'head-1', body: summaryBody }), { status: 409, message: 'This summary was already published' });
  await assert.rejects(actions.saveSummary(publishDb(summaryGraph(['APPROVAL'])), { proposalId: 'p-1', round: 2, actorId: 'head-1', body: summaryBody }), { status: 409 });
  assert.equal(db.calls.filter((c) => c.table === 'round_summaries' && (has(c, 'upsert') || has(c, 'insert') || has(c, 'update'))).length, 0);
});

test('publishSummary: when another request already applied the same outcome, the status step succeeds instead of answering 409', async (t) => {
  withSupabaseUrl(t);
  const row = summaryGraph(['APPROVAL', 'APPROVAL', 'APPROVAL'], [draft]);
  // Lost status compare-and-set: re-reads after the attempted update show the outcome already applied.
  let statusAttempted = false;
  const lost = publishDb(row, { detailed_proposals: (call) => {
    if (has(call, 'update')) { statusAttempted = true; return { data: [], error: null }; }
    return { data: statusAttempted ? { ...row, status: 'APPROVED' } : row, error: null };
  } });
  const result = await actions.publishSummary(lost, { proposalId: 'p-1', round: 1, actorId: 'head-1', body: summaryBody });
  assert.equal(result.warning, null);
  assert.equal(callsOf(lost, 'detailed_proposals', 'update').length, 1);

  // The fresh read after the summary compare-and-set already shows the outcome: no status write at all.
  let summaryPublished = false;
  const done = publishDb(row, {
    detailed_proposals: () => ({ data: summaryPublished ? { ...row, status: 'APPROVED' } : row, error: null }),
    round_summaries: (call) => {
      if (has(call, 'update')) { summaryPublished = true; return { data: [{ id: 's-1' }], error: null }; }
      return { data: null, error: null };
    },
  });
  await actions.publishSummary(done, { proposalId: 'p-1', round: 1, actorId: 'head-1', body: summaryBody });
  assert.equal(callsOf(done, 'detailed_proposals', 'update').length, 0);
});

const periodRow = (extra = {}) => ({ id: 'p-1', status: 'APPROVED', current_round: 2, proponent_id: 'prop-1', reviews: [], revisions: [], history: [], contract: null, ...extra });
const periodDb = (row, updated = { data: [{ id: 'p-1' }], error: null }) => fakeDb({
  detailed_proposals: (call) => (has(call, 'update') ? updated : { data: row, error: null }),
  detailed_proposal_status_history: { data: { id: 'h-1' }, error: null },
});
const patchOf = (call) => call.ops.find(([op]) => op === 'update')[1];
const insertOf = (call) => call.ops.find(([op]) => op === 'insert')[1];

test('setProjectPeriod writes the period with a status compare-and-set and records a "set" history row', async () => {
  const db = periodDb(periodRow());
  const result = await actions.setProjectPeriod(db, { proposalId: 'p-1', actorId: 'rpdu-1', body: { startDate: '2027-01-15', durationMonths: '12' } });
  assert.equal(result.id, 'p-1');
  const [update] = callsOf(db, 'detailed_proposals', 'update');
  const patch = patchOf(update);
  assert.equal(patch.implementation_start, '2027-01-15');
  assert.equal(patch.duration_months, 12);
  assert.equal(patch.implementation_end, '2028-01-14');
  assert.equal(patch.duration_set_by, 'rpdu-1');
  assert.ok(Number.isFinite(Date.parse(patch.duration_set_at)));
  assert.equal(patch.updated_at, patch.duration_set_at);
  assert.equal('status' in patch, false, 'never changes status');
  const eqs = update.ops.filter(([op]) => op === 'eq').map(([, col, val]) => [col, val]);
  assert.deepEqual(eqs, [['id', 'p-1'], ['status', 'APPROVED']]);
  const [history] = callsOf(db, 'detailed_proposal_status_history', 'insert');
  assert.deepEqual(insertOf(history), { detailed_proposal_id: 'p-1', status: 'APPROVED', round: 2, note: 'Project period set: 2027-01-15 → 2028-01-14 (12 months)', changed_by: 'rpdu-1' });
});

test('setProjectPeriod records "changed" when a period already exists', async () => {
  const db = periodDb(periodRow({ status: 'FORWARDED_TO_REO', implementation_start: '2027-01-15', duration_months: 12, implementation_end: '2028-01-14', contract: { id: 'psc-1', is_notarized: false } }));
  await actions.setProjectPeriod(db, { proposalId: 'p-1', actorId: 'rpdu-1', body: { startDate: '2027-02-01', durationMonths: 6 } });
  const [history] = callsOf(db, 'detailed_proposal_status_history', 'insert');
  assert.equal(insertOf(history).note, 'Project period changed: 2027-02-01 → 2027-07-31 (6 months)');
  assert.equal(insertOf(history).status, 'FORWARDED_TO_REO');
});

test('setProjectPeriod refuses a locked or open proposal (409) and bad input (400) without writing', async () => {
  const cases = [
    [periodRow({ implementation_start: '2027-01-15', duration_months: 12, implementation_end: '2028-01-14', contract: [{ id: 'psc-1', is_notarized: true }] }), { startDate: '2027-02-01', durationMonths: 6 }, 409],
    [periodRow({ status: 'UNDER_REVIEW' }), { startDate: '2027-02-01', durationMonths: 6 }, 409],
    [periodRow(), { startDate: '2027-02-30', durationMonths: 6 }, 400],
    [periodRow(), { startDate: '2027-02-01', durationMonths: 0 }, 400],
  ];
  for (const [row, body, status] of cases) {
    const db = periodDb(row);
    await assert.rejects(actions.setProjectPeriod(db, { proposalId: 'p-1', actorId: 'rpdu-1', body }), { status });
    assert.equal(callsOf(db, 'detailed_proposals', 'update').length, 0, 'nothing written');
    assert.equal(callsOf(db, 'detailed_proposal_status_history', 'insert').length, 0, 'no history');
  }
});

test('setProjectPeriod answers 409 when the compare-and-set matches no row, with no history', async () => {
  const db = periodDb(periodRow(), { data: [], error: null });
  await assert.rejects(actions.setProjectPeriod(db, { proposalId: 'p-1', actorId: 'rpdu-1', body: { startDate: '2027-01-15', durationMonths: 12 } }), { status: 409, message: 'The proposal changed. Refresh and try again' });
  assert.equal(callsOf(db, 'detailed_proposal_status_history', 'insert').length, 0);
});
