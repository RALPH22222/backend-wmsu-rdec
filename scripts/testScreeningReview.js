const assert = require('node:assert/strict');
const { formatScreeningProposal, fetchScreeningProposals } = require('../src/services/screeningProposals');
const id = '12345678-1234-4234-8234-123456789abc';
const original = {
  id, proponent_id: 'person', call_id: 'call', title: 'Research title', proposed_budget: '12500',
  research_agenda: 'TECHNOLOGY', custom_research_agenda: 'Digital research', submitted_at: '2025-12-31T16:01:00Z',
  concept_paper_file_url: '/uploads/concept.pdf', endorsement_file_url: 'https://storage.example/endorsement.docx',
  call: { title: 'Research Call' },
  proponent: { first_name: 'Maria', middle_name: 'D.', last_name: 'Santos', suffix: 'PhD', email: 'maria@example.test', college_department: 'College of Computing', departments: { name: 'Computer Science' } },
  screening: { decision: 'FAIL', rejection_reason: 'Revise the budget.', reviewed_at: '2026-01-02T01:00:00Z', reviewer: { first_name: 'Juan', last_name: 'Reyes' } },
};
const formatted = formatScreeningProposal(original);
assert.equal(formatted.college, 'College of Computing');
assert.equal(formatted.department, 'Computer Science');
assert.equal(formatted.leadInvestigator, 'Maria D. Santos PhD');
assert.equal(formatted.submittedAt, '2026-01-01');
assert.equal(formatted.submittedTime, '00:01');
assert.equal(formatted.screeningRemarks, 'Revise the budget.');
assert.equal(formatted.screenedBy, 'Juan Reyes');
assert.equal(formatted.screenedTimestamp, original.screening.reviewed_at);
assert.equal(formatted.budgetRequested, 12500);
assert.deepEqual(formatted.attachments.map((file) => file.type), ['PDF', 'DOCX']);
assert.equal(formatted.attachments[0].dataUrl, original.concept_paper_file_url);
assert.equal(formatScreeningProposal({ ...original, screening: null, endorsement_file_url: null }).attachments.length, 1);
assert.equal(formatScreeningProposal({ ...original, screening: null }).screeningStatus, 'pending');

let rows = [structuredClone(original)];
let role = 'ADMIN';
let writes = 0;
let readError = null;
const db = { from(table) {
  return {
    select() { return this; }, order() { return this; },
    eq(column, value) { this.id = value; return this; },
    async range(start, end) { return { data: rows.slice(start, end + 1), error: readError }; },
    async maybeSingle() { return { data: table === 'users' ? { role } : rows.find((row) => row.id === this.id) || null, error: readError }; },
    upsert(payload, options) {
      assert.equal(table, 'preliminary_screenings');
      assert.equal(options.onConflict, 'proposal_id');
      writes++;
      rows.find((row) => row.id === payload.proposal_id).screening = { ...payload, reviewer: { first_name: 'Reviewer', last_name: 'Staff' } };
      return { select: async () => ({ data: [{ id: 'screening' }] }) };
    },
  };
} };
const configPath = require.resolve('../src/config/supabase');
require.cache[configPath] = { id: configPath, filename: configPath, loaded: true, exports: { admin: db } };
const router = require('../src/routes/rpdu/screeningRoutes');
const staffGuard = router.stack[1].handle;
const get = router.stack.find((layer) => layer.route?.path === '/proposals/:id' && layer.route.methods.get).route.stack[0].handle;
const put = router.stack.find((layer) => layer.route?.path === '/proposals/:id' && layer.route.methods.put).route.stack[0].handle;
async function invoke(handler, params = { id }, body = {}) {
  const result = { status: 200 };
  await handler({ screeningDb: db, user: { id: 'reviewer' }, params, body }, {
    status(value) { result.status = value; return this; },
    json(value) { result.body = value; },
  }, (error) => { if (error) throw error; result.allowed = true; });
  return result;
}

(async () => {
  const detail = await invoke(get);
  assert.deepEqual(detail.body.data, formatted);
  assert.equal((await invoke(get, { id: 'invalid' })).status, 400);
  assert.equal((await invoke(get, { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })).status, 404);
  assert.equal((await invoke(put, { id }, { decision: 'FAIL', remarks: '  ' })).status, 400);
  assert.equal((await invoke(put, { id }, { decision: 'FAIL', remarks: 'x'.repeat(5001) })).status, 400);
  assert.equal(writes, 0);
  const saved = await invoke(put, { id }, { decision: 'PASS', remarks: 'Ready for detailed submission.' });
  assert.equal(saved.body.data.screeningStatus, 'passed');
  assert.equal(saved.body.data.screeningRemarks, 'Ready for detailed submission.');
  assert.equal(saved.body.data.screenedBy, 'Reviewer Staff');
  assert.ok(saved.body.data.screenedTimestamp);
  assert.equal(writes, 1);
  const reread = await invoke(get);
  assert.deepEqual(reread.body.data, saved.body.data);
  for (role of ['ADMIN', 'RPDU']) assert.equal((await invoke(staffGuard)).allowed, true);
  for (role of ['PROPONENT', 'EVALUATOR']) assert.equal((await invoke(staffGuard)).status, 403);
  rows = Array.from({ length: 201 }, (_, index) => ({ ...original, id: `${index}` }));
  assert.equal((await fetchScreeningProposals(db)).length, 201);
  readError = new Error('Database unavailable');
  await assert.rejects(invoke(get), /Database unavailable/);
  console.log('Passed: actual files/metadata, Manila dates, saved decisions/reviewer, direct lookup, pagination, validation, and staff authorization.');
})().catch((error) => { console.error(error); process.exitCode = 1; });
