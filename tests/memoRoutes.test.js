const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const configPath = require.resolve('../src/config/supabase');
const supabase = { admin: null };
require.cache[configPath] = { id: configPath, filename: configPath, loaded: true, exports: supabase };
const authPath = require.resolve('../src/middlewares/auth/requireAuth');
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: {
  requireAuth(req, res, next) {
    if (!req.headers['x-test-user']) return res.sendStatus(401);
    req.user = { id: req.headers['x-test-user'], user_metadata: { role: 'ADMIN' } };
    next();
  },
} };

const proposalId = '11111111-1111-4111-8111-111111111111';
const otherProposalId = '22222222-2222-4222-8222-222222222222';
let state;
const result = (table, filters, inserted, deleting = false) => {
  if (table === 'memorandums' && inserted && state.failInsert) return { data: null, error: new Error('Memo storage unavailable') };
  if (table === 'memorandums' && !inserted && state.failRead) return { data: null, error: new Error('Memo storage unavailable') };
  const rows = inserted ? [{ ...inserted }] : state.tables[table];
  assert.ok(rows, `Unexpected table ${table}`);
  const data = rows.filter((row) => filters.every(([key, value]) => key === 'preliminary_screenings.decision'
    ? row.preliminary_screenings?.decision === value : row[key] === value));
  if (inserted) state.tables.memorandums.push(...data);
  if (deleting) state.tables[table] = state.tables[table].filter((row) => !data.includes(row));
  return { data, error: null };
};
const db = {
  from(table) {
    const filters = [];
    let inserted;
    let deleting = false;
    const query = {
      select(columns) {
        assert.doesNotMatch(columns || '', /fiscal_year/);
        return query;
      },
      eq(key, value) { filters.push([key, value]); return query; },
      order() { return query; },
      insert(value) { inserted = value; return query; },
      delete() { deleting = true; return query; },
      async maybeSingle() { const response = result(table, filters, inserted, deleting); return { ...response, data: response.data?.[0] || null }; },
      async single() { return query.maybeSingle(); },
      then(resolve, reject) { return Promise.resolve(result(table, filters, inserted)).then(resolve, reject); },
    };
    return query;
  },
  storage: { from(bucket) {
    assert.equal(bucket, 'proposals');
    return {
      async upload(path, buffer, options) { state.uploads.set(path, { buffer, options }); return { error: null }; },
      async createSignedUrl(path) { return { data: { signedUrl: `https://storage.example.test/proposals/${path}?token=test` }, error: null }; },
      async remove(paths) { paths.forEach((path) => state.uploads.delete(path)); return { error: null }; },
    };
  } },
};

const payload = (templateId = 'agency-in-house-review') => ({
  templateId, conceptProposalId: proposalId,
  project: { title: 'Forged title', requestedBudget: 1 },
  fields: {
    memoNumber: 'RPDU-2026-010', dateIssued: '2026-10-21', to: 'Approving Office', through: 'Routing Office',
    from: 'Requesting Office', signatoryName: 'Authorized Signatory', signatoryTitle: 'RPDU Head',
    eventDate: '2026-11-02', eventTime: '09:30', venue: 'University Conference Room',
    implementationStart: '2027-01-01', implementationEnd: '2027-12-31', designation: 'Project Leader',
  },
});

let server;
let base;
before(async () => {
  supabase.admin = db;
  const app = express();
  app.use(express.json());
  app.use('/memos', require('../src/routes/rpdu/memoRoutes'));
  app.use((error, req, res, next) => res.status(error.status || 500).json({ success: false, message: error.message }));
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}/memos`;
});
after(async () => { await new Promise((resolve) => server.close(resolve)); });
beforeEach(() => {
  state = { failInsert: false, uploads: new Map(), tables: {
    users: [{ id: 'rpdu', role: 'RPDU' }, { id: 'admin', role: 'ADMIN' }, { id: 'owner', role: 'PROPONENT' }, { id: 'other', role: 'PROPONENT' }, { id: 'evaluator', role: 'EVALUATOR' }],
    call_for_proposals: [{ id: 'call', title: 'Research Call', status: 'OPEN' }],
    concept_proposals: [{
      id: proposalId, title: 'Database Research Title', call_id: 'call', proponent_id: 'owner', proposed_budget: '100000.00',
      preliminary_screenings: { decision: 'PASS' }, users: { first_name: 'Research', last_name: 'Leader', college_department: 'Legacy Department', departments: { name: 'College of Science' } },
      detailed_proposals: { budget_allocations: { total_approved_amount: '120000.50', is_approved: false, budget_line_items: [
        { category: 'MAINTENANCE', description: JSON.stringify({ id: 'supplies', description: 'Research supplies', classType: 'MOOE', year1: 120000.50, year2: 0, total: 120000.50 }), amount: '120000.50' },
        { category: 'OTHER', description: JSON.stringify({ type: 'METADATA', studyLeader: 'Research Leader' }), amount: 0 },
        { category: 'OTHER', description: JSON.stringify({ type: 'REVIEW', status: 'PENDING' }), amount: 0 },
        { category: 'EQUIPMENT', description: JSON.stringify({ description: 'Unused standard item', total: 0 }), amount: 0 },
      ] }, project_implementations: { inception_meeting_date: '2026-11-02T01:30:00Z' } },
    }], memorandums: [],
  } };
});
const request = (path = '', user = 'rpdu', body) => fetch(`${base}${path}`, {
  method: body === undefined ? 'GET' : 'POST',
  headers: { ...(user ? { 'x-test-user': user } : {}), 'Content-Type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

test('catalog and recipient data are staff-only and role metadata cannot grant access', async () => {
  assert.equal((await request('/templates', null)).status, 401);
  for (const user of ['owner', 'evaluator']) {
    for (const path of ['/templates', '/recipients']) assert.equal((await request(path, user)).status, 403);
    for (const path of ['/generate', '/generate/docx', '/generate/save']) assert.equal((await request(path, user, payload())).status, 403);
  }
  for (const user of ['rpdu', 'admin']) {
    const response = await request('/templates', user);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).data.map((template) => template.step), ['4.1', '8.1', '10.1', '11.1']);
  }
  const response = await request('/recipients');
  assert.equal(response.status, 200);
  const proposal = (await response.json()).data.proposals[0];
  assert.equal(proposal.requestedBudget, '120000.50');
  assert.equal(proposal.approvedBudget, null);
  assert.equal(proposal.department, 'College of Science');
  assert.equal(proposal.inceptionMeetingDate, '2026-11-02T01:30:00Z');
});

test('all four templates generate using database proposal and allocation values', async () => {
  for (const id of ['agency-in-house-review', 'budget-implementation-approval', 'inception-special-order', 'designation-line-item-budget']) {
    const response = await request('/generate', 'rpdu', payload(id));
    assert.equal(response.status, 200);
    const { data } = await response.json();
    assert.equal(data.templateId, id);
    assert.match(data.html, /Database Research Title/);
    assert.match(data.html, /Research Leader/);
    assert.match(data.html, /College of Science/);
    assert.doesNotMatch(data.html, /Forged title/);
    if (id.includes('budget') || id.includes('designation')) {
      assert.match(data.html, /120,000\.50/);
      assert.match(data.html, /Research supplies/);
      assert.doesNotMatch(data.html, /METADATA|REVIEW|classType|Unused standard item/);
    }
  }
  assert.equal(state.uploads.size, 0, 'preview must not save or upload anything');
});

test('legacy plain-text budget entries remain printable and negative entries are rejected', async () => {
  const allocation = state.tables.concept_proposals[0].detailed_proposals.budget_allocations;
  allocation.budget_line_items = [{ category: 'MAINTENANCE', description: 'Legacy research supplies', amount: '120000.50' }];
  const response = await request('/generate', 'rpdu', payload('designation-line-item-budget'));
  assert.equal(response.status, 200);
  assert.match((await response.json()).data.html, /Legacy research supplies/);
  allocation.budget_line_items[0].amount = -1;
  assert.equal((await request('/generate', 'rpdu', payload('designation-line-item-budget'))).status, 400);
});

test('malformed, unknown and unqualified generation requests fail without writes', async () => {
  const missingField = payload();
  missingField.fields.to = '';
  for (const input of [{ ...payload(), conceptProposalId: 'bad' }, payload('unknown'), missingField, { ...payload(), fields: [] }]) {
    assert.equal((await request('/generate', 'rpdu', input)).status, 400);
  }
  assert.equal((await request('/generate', 'rpdu', { ...payload(), conceptProposalId: otherProposalId })).status, 404);
  state.tables.concept_proposals[0].preliminary_screenings.decision = 'FAIL';
  assert.equal((await request('/generate', 'rpdu', payload())).status, 404);
  assert.equal(state.tables.memorandums.length, 0);
  assert.equal(state.uploads.size, 0);
});

test('Word endpoint returns an actual DOCX attachment', async () => {
  const response = await request('/generate/docx', 'admin', payload());
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /wordprocessingml/);
  assert.match(response.headers.get('content-disposition'), /attachment;.*\.docx/);
  assert.equal(Buffer.from(await response.arrayBuffer()).subarray(0, 2).toString(), 'PK');
});

test('saved memo retains printable HTML and is visible only to staff and the proposal owner', async () => {
  const input = payload();
  input.fields.additionalNotes = '<script>alert(1)</script>';
  const response = await request('/generate/save', 'rpdu', input);
  assert.equal(response.status, 201);
  const memo = (await response.json()).data;
  assert.equal(memo.projectTitle, 'Database Research Title');
  assert.equal(memo.proponentName, 'Research Leader');
  assert.match(memo.fileName, /\.html$/);
  const stored = [...state.uploads.values()][0];
  assert.match(stored.options.contentType, /text\/html/);
  assert.match(stored.buffer.toString(), /&lt;script&gt;/);
  assert.doesNotMatch(stored.buffer.toString(), /<script>/);
  assert.equal(state.tables.memorandums[0].uploaded_by, 'rpdu');
  for (const user of ['rpdu', 'admin', 'owner']) assert.equal((await request(`/${memo.id}`, user)).status, 200);
  assert.equal((await request(`/${memo.id}`, 'other')).status, 404);
  assert.equal((await request(`/${memo.id}`, 'evaluator')).status, 403);
  assert.equal((await (await request('', 'owner')).json()).data.length, 1);
  assert.equal((await (await request('', 'other')).json()).data.length, 0);
});

test('failed memo persistence reports failure and removes the generated file', async () => {
  state.failInsert = true;
  const response = await request('/generate/save', 'rpdu', payload());
  assert.equal(response.status, 500);
  assert.equal((await response.json()).success, false);
  assert.equal(state.tables.memorandums.length, 0);
  assert.equal(state.uploads.size, 0);
});

test('database read failures return an error and leave generation available', async () => {
  state.failRead = true;
  assert.equal((await request()).status, 500);
  assert.equal((await request('/unknown')).status, 500);
  assert.equal((await request('/generate', 'rpdu', payload())).status, 200);
});

const uploadRequest = (fileName = 'signed-memo.pdf', overrides = {}) => {
  const form = new FormData();
  form.set('memoSubject', 'Signed internal memorandum');
  form.set('conceptProposalId', proposalId);
  for (const [key, value] of Object.entries(overrides)) form.set(key, value);
  form.set('memo_file', new Blob(['%PDF-1.7 test'], { type: 'application/pdf' }), fileName);
  return fetch(base, { method: 'POST', headers: { 'x-test-user': 'rpdu' }, body: form });
};

test('manual uploads remain supported and failed persistence cannot report success', async () => {
  let response = await uploadRequest();
  assert.equal(response.status, 201);
  assert.equal((await response.json()).data.projectTitle, 'Database Research Title');
  state.failInsert = true;
  response = await uploadRequest();
  assert.equal(response.status, 500);
  assert.equal(state.uploads.size, 1, 'failed upload file must be removed while the saved file remains');
  assert.equal(state.tables.memorandums.length, 1);
});

test('manual uploads reject HTML, unknown projects and impossible dates before storage', async () => {
  assert.equal((await uploadRequest('memo.html')).status, 400);
  assert.equal((await uploadRequest('memo.pdf', { conceptProposalId: otherProposalId })).status, 404);
  assert.equal((await uploadRequest('memo.pdf', { dateIssued: '2026-02-30' })).status, 400);
  assert.equal(state.uploads.size, 0);
});

test('recalling a generated memo removes its row and stored file', async () => {
  const response = await request('/generate/save', 'rpdu', payload());
  const { data: memo } = await response.json();
  const denied = await fetch(`${base}/${memo.id}`, { method: 'DELETE', headers: { 'x-test-user': 'owner' } });
  assert.equal(denied.status, 403);
  assert.equal(state.uploads.size, 1);
  const deleted = await fetch(`${base}/${memo.id}`, { method: 'DELETE', headers: { 'x-test-user': 'rpdu' } });
  assert.equal(deleted.status, 200);
  assert.equal(state.tables.memorandums.length, 0);
  assert.equal(state.uploads.size, 0);
  assert.equal((await request(`/${memo.id}`, 'owner')).status, 404);
});

test('recipient project details carry the RPDU-set implementation dates', async () => {
  let proposal = (await (await request('/recipients')).json()).data.proposals[0];
  assert.equal(proposal.implementationStart, null);
  assert.equal(proposal.implementationEnd, null);
  Object.assign(state.tables.concept_proposals[0].detailed_proposals, { implementation_start: '2027-02-01', implementation_end: '2028-07-31' });
  proposal = (await (await request('/recipients')).json()).data.proposals[0];
  assert.equal(proposal.implementationStart, '2027-02-01');
  assert.equal(proposal.implementationEnd, '2028-07-31');
});
