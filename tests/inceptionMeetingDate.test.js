const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const configPath = require.resolve('../src/config/supabase');
const supabase = { admin: null };
require.cache[configPath] = { id: configPath, filename: configPath, loaded: true, exports: supabase };
const authPath = require.resolve('../src/middlewares/auth/requireAuth');
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: {
  requireAuth(req, res, next) {
    req.user = { id: 'rpdu' };
    next();
  },
} };

const { manilaToday, validateMeetingDate } = require('../src/services/inceptionRosterMinutes');

test('manilaToday follows the Manila calendar day, not UTC', () => {
  assert.equal(manilaToday(new Date('2026-10-31T17:30:00Z')), '2026-11-01');
  assert.equal(manilaToday(new Date('2026-10-31T15:59:00Z')), '2026-10-31');
});

test('validateMeetingDate accepts today and later in Manila and rejects a past date', () => {
  const now = new Date('2026-10-31T04:00:00Z');
  assert.equal(validateMeetingDate('2026-10-31', { now }).ok, true);
  assert.equal(validateMeetingDate('2026-11-15', { now }).ok, true);
  const past = validateMeetingDate('2026-10-30', { now });
  assert.equal(past.ok, false);
  assert.match(past.message, /today or a later date/);
  assert.equal(validateMeetingDate('not-a-date', { now }).ok, false);
});

test('validateMeetingDate keeps an unchanged past date when editing, but not a different past date', () => {
  const now = new Date('2026-10-31T04:00:00Z');
  assert.equal(validateMeetingDate('2026-10-20', { previousDate: '2026-10-20', now }).ok, true);
  assert.equal(validateMeetingDate('2026-10-21', { previousDate: '2026-10-20', now }).ok, false);
});

// --- Route level: POST and PUT reject a past date with 400 -------------------------------------

const meetingId = '33333333-3333-4333-8333-333333333333';
let state;
const db = {
  from(table) {
    let updates = null;
    const query = {
      select() { return query; },
      eq() { return query; },
      limit() { return query; },
      update(value) { updates = value; state.updates.push(value); return query; },
      upsert(value) { state.upserts.push(value); return query; },
      async maybeSingle() {
        if (table === 'users') return { data: { role: 'RPDU' }, error: null };
        if (table === 'project_implementations') return { data: state.existing, error: null };
        if (table === 'detailed_proposals') return { data: { id: '44444444-4444-4444-8444-444444444444' }, error: null };
        return { data: null, error: null };
      },
      async single() {
        const base = state.existing || {};
        return { data: { ...base, ...(updates || {}), id: base.id || meetingId, created_at: '2026-10-01T00:00:00Z' }, error: null };
      },
    };
    return query;
  },
};

let server;
let base;
before(async () => {
  supabase.admin = db;
  const app = express();
  app.use(express.json());
  app.use('/scheduling', require('../src/routes/rpdu/inceptionRoutes'));
  app.use((error, req, res, next) => res.status(error.status || 500).json({ success: false, message: error.message }));
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}/scheduling`;
});
after(async () => { await new Promise((resolve) => server.close(resolve)); });
beforeEach(() => {
  state = {
    updates: [],
    upserts: [],
    existing: {
      id: meetingId,
      status: 'scheduled',
      inception_meeting_date: '2020-01-10T01:30:00.000Z',
      special_order_file_url: JSON.stringify({ meetingTitle: 'Old meeting', meetingDate: '2020-01-10', meetingTime: '09:30', venue: 'Room' }),
    },
  };
});

const send = (method, path, body) => fetch(`${base}${path}`, {
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

const createBody = (meetingDate) => ({
  projectTitle: 'Project', meetingTitle: 'Inception', meetingDate, meetingTime: '09:30', venue: 'Room',
});

test('POST /meetings rejects a past date with 400 and saves nothing', async () => {
  const res = await send('POST', '/meetings', createBody('2020-01-01'));
  assert.equal(res.status, 400);
  assert.match((await res.json()).message, /today or a later date/);
  assert.equal(state.upserts.length, 0);
});

test('POST /meetings accepts a future date', async () => {
  const res = await send('POST', '/meetings', createBody('2099-01-01'));
  assert.equal(res.status, 201);
  assert.equal(state.upserts.length, 1);
});

test('PUT /meetings/:id rejects moving a meeting to a different past date', async () => {
  const res = await send('PUT', `/meetings/${meetingId}`, { meetingDate: '2020-01-05', meetingTime: '09:30' });
  assert.equal(res.status, 400);
  assert.equal(state.updates.length, 0);
});

test('PUT /meetings/:id keeps an unchanged past date so other fields still save', async () => {
  const res = await send('PUT', `/meetings/${meetingId}`, { meetingDate: '2020-01-10', meetingTime: '09:30', venue: 'New room' });
  assert.equal(res.status, 200);
  assert.equal(state.updates.length, 1);
  assert.equal(JSON.parse(state.updates[0].special_order_file_url).venue, 'New room');
});
