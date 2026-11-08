const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validateAttendance, readAttendance, saveAttendance } = require('../src/services/aihrAttendance');
const id = '00000000-0000-4000-8000-000000000001';
const row = { id, name: 'Test participant', role: 'Guest', affiliation: '', note: '', status: 'PENDING' };

test('attendance validates dates, statuses, required names and stable IDs without merging names', () => {
  const input = { presentedOn: '2026-10-29', participants: [row, { ...row, id: '00000000-0000-4000-8000-000000000002' }] };
  assert.equal(validateAttendance(input).participants.length, 2);
  for (const invalid of [{ ...input, presentedOn: '2026-02-30' }, { ...input, participants: [row, row] }, { ...input, participants: [{ ...row, name: '' }] }, { ...input, participants: [{ ...row, status: 'unknown' }] }]) assert.throws(() => validateAttendance(invalid), { status: 400 });
});

test('attendance persists before a verdict and uses optimistic concurrency to reject a stale roster', async () => {
  let stored = null;
  const db = { from(table) {
    let write, expected;
    const q = { select: () => q, eq(key, value) { if (key === 'updated_at') expected = value; return q; }, in: () => q,
      insert(value) { write = value; return q; }, update(value) { write = value; return q; },
      async maybeSingle() {
        if (table === 'concept_proposals') return { data: { id } };
        if (!write) return { data: stored };
        if (expected && expected !== stored?.updated_at) return { data: null };
        stored = { ...stored, ...write }; return { data: stored };
      }, single() { return q.maybeSingle(); } };
    return q;
  } };
  assert.equal(await readAttendance(db, id), null);
  const saved = await saveAttendance(db, id, 'staff', { presentedOn: '2026-10-29', participants: [row] });
  assert.equal(saved.updated_by, 'staff');
  assert.equal((await readAttendance(db, id)).participants[0].status, 'PENDING');
  await assert.rejects(saveAttendance(db, id, 'staff', { presentedOn: '2026-10-29', participants: [], expectedUpdatedAt: 'stale' }), { status: 409 });
  assert.equal(stored.participants.length, 1);
});

test('saveAttendance simplifies present/absent recording using invitation date and proponent/proxy', async (t) => {
  const queries = require('../src/services/aihrQueries');
  let stored = null;
  const mockConcept = {
    id,
    title: 'Test proposal',
    proponent: { id: 'proponent-1', name: 'Dr. Santos', department: 'CS' },
    invitation: {
      event_date: '2026-11-10',
      event_time: '09:00:00',
      venue: 'Hall A',
      proxy_requests: [{ id: 'proxy-1', proxy_name: 'Mr. Reyes', proxy_position: 'Lecturer', status: 'APPROVED' }],
    },
  };
  t.mock.method(queries, 'loadAihrConcept', async () => mockConcept);

  const db = { from(table) {
    let write;
    const q = { select: () => q, eq: () => q, in: () => q,
      insert(value) { write = value; return q; }, update(value) { write = value; return q; },
      async maybeSingle() {
        if (!write) return { data: stored };
        stored = { ...stored, ...write }; return { data: stored };
      }, single() { return q.maybeSingle(); } };
    return q;
  } };

  // Approved proxy is prioritized as attendee
  const res1 = await saveAttendance(db, id, 'staff', { status: 'PRESENT' });
  assert.equal(res1.status, 'PRESENT');
  assert.equal(res1.presented_on, '2026-11-10');
  assert.equal(res1.attendee_name, 'Mr. Reyes (Lecturer)');
  assert.equal(res1.attendee_role, 'PROXY');

  // Prior-round proxy approval must not authorize the next invitation.
  mockConcept.invitation.round_number = 2;
  const nextRound = await saveAttendance(db, id, 'staff', { status: 'PRESENT' });
  assert.equal(nextRound.attendee_role, 'PROPONENT');

  // Without approved proxy, uses proponent
  mockConcept.invitation.proxy_requests = [];
  const res2 = await saveAttendance(db, id, 'staff', { status: 'ABSENT' });
  assert.equal(res2.status, 'ABSENT');
  assert.equal(res2.attendee_name, 'Dr. Santos');
  assert.equal(res2.attendee_role, 'PROPONENT');

  // Without invitation and presentedOn, throws 400
  mockConcept.invitation = null;
  await assert.rejects(saveAttendance(db, id, 'staff', { status: 'PRESENT' }), { status: 400 });
});
