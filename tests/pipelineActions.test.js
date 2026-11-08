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
