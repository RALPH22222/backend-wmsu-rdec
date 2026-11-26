const { test } = require('node:test');
const assert = require('node:assert/strict');

process.env.SUPABASE_URL = 'https://example.supabase.co';
const { toAihrConcept, listAihrConcepts, loadAihrConcept } = require('../src/services/aihrQueries');

const person = (first, last) => ({ id: `${first}-id`, first_name: first, middle_name: null, last_name: last, suffix: null, college_department: null, departments: { name: 'CCS' } });

const row = (over = {}) => ({
  id: '5b1f3c2a-9d4e-4f6a-8b7c-1a2b3c4d5e6f', title: 'Smart Flood Monitoring', research_agenda: 'OTHER', custom_research_agenda: 'Disaster resilience',
  proposed_budget: '250000.00', submitted_at: '2026-09-01T00:00:00Z',
  proponent: person('Ana', 'Reyes'),
  screening: [{ decision: 'PASS', reviewed_at: '2026-09-10T00:00:00Z' }],
  aihr: [{
    id: 'a-1', verdict: 'CONDITIONALLY_APPROVED', score: '78.00', presented_on: '2026-10-01', remarks: 'Tighten the budget.',
    scoresheet_file_url: 'https://example.supabase.co/storage/v1/object/sign/proposals/concepts/x/aihr.pdf', logged_by: 'Rico-id',
    logged_at: '2026-10-02T00:00:00Z', updated_at: '2026-10-02T00:00:00Z', logger: person('Rico', 'Santos'),
  }],
  en_banc: [],
  invitation: { event_date: '2020-01-01', recipients: [{ status: 'sent', sentAt: '2019-12-01T00:00:00Z', messageId: 'message' }] },
  detail: [{ id: 'd-1', status: 'PENDING_ASSIGNMENT', detailed_file_url: 'https://wmsu-rdec.ph/proposals/x', submitted_at: '2026-10-03T00:00:00Z' }],
  ...over,
});

test('toAihrConcept shapes a queued conditionally approved concept and ignores a placeholder detailed proposal', () => {
  const concept = toAihrConcept(row());
  assert.equal(concept.stage, 'QUEUED_FOR_EN_BANC');
  assert.equal(concept.aihr.score, 78);
  assert.equal(concept.aihr.loggedBy, 'Rico Santos');
  assert.equal(concept.enBanc, null);
  assert.equal(concept.detailedProposal, null);
  assert.equal(concept.canLogVerdict, false);
  assert.equal(concept.canDeliberate, false);
  assert.equal(concept.researchAgenda, 'Disaster resilience');
  assert.equal(concept.proposedBudget, 250000);
  assert.deepEqual(concept.proponent, { id: 'Ana-id', name: 'Ana Reyes', email: null, department: 'CCS' });
  assert.equal(concept.screenedAt, '2026-09-10T00:00:00Z');
});

test('a real upload preserves the AIHR stage and permits the verdict until technical work starts', () => {
  const base = row();
  const concept = toAihrConcept(row({
    aihr: [{ ...base.aihr[0], verdict: 'PASS' }],
    detail: [{ ...base.detail[0], detailed_file_url: `${process.env.SUPABASE_URL}/storage/v1/object/sign/proposals/d-1/manuscript.pdf` }],
  }));
  assert.equal(concept.stage, 'CLEARED');
  assert.deepEqual(concept.detailedProposal, { id: 'd-1', status: 'PENDING_ASSIGNMENT', submittedAt: '2026-10-03T00:00:00Z', fileUrl: `${process.env.SUPABASE_URL}/storage/v1/object/sign/proposals/d-1/manuscript.pdf` });
  assert.equal(concept.canLogVerdict, true);
  assert.equal(concept.canDeliberate, false);
});

test('enBanc.notice exposes the proponent EN_BANC_NOTICE letter and its email status', () => {
  const enBanc = [{ id: 'e-1', outcome: 'APPROVED_FOR_IMPLEMENTATION', note: '', deliberated_on: '2026-10-10', decided_by: 'Rico-id', decided_at: '2026-10-10T00:00:00Z', decider: person('Rico', 'Santos') }];
  const letters = [
    { id: 'l-0', template_code: 'WMSU-RPDU-LET-001.01', recipient_id: 'Ana-id', issued_at: '2026-09-11T00:00:00Z', dispatch: null },
    { id: 'l-x', template_code: 'EN_BANC_NOTICE', recipient_id: 'someone-else', issued_at: '2026-10-09T00:00:00Z', dispatch: { emailStatus: 'sent' } },
    { id: 'l-1', template_code: 'EN_BANC_NOTICE', recipient_id: 'Ana-id', issued_at: '2026-10-10T01:00:00Z', dispatch: { emailStatus: 'failed' } },
  ];
  assert.deepEqual(toAihrConcept(row({ en_banc: enBanc, letters })).enBanc.notice, { letterId: 'l-1', issuedAt: '2026-10-10T01:00:00Z', emailStatus: 'failed' });
  assert.deepEqual(toAihrConcept(row({ en_banc: enBanc, letters: [{ ...letters[2], dispatch: null }] })).enBanc.notice.emailStatus, 'not_sent');
  assert.equal(toAihrConcept(row({ en_banc: enBanc, letters: [letters[0]] })).enBanc.notice, null);
  assert.equal(toAihrConcept(row({ en_banc: enBanc })).enBanc.notice, null);
});

test('enBanc.notice picks the latest notice for the proponent when there are several', () => {
  const enBanc = [{ id: 'eb-1', outcome: 'APPROVED_FOR_IMPLEMENTATION', note: '', deliberated_on: '2026-10-10', decided_by: 'Rico-id', decided_at: '2026-10-10T00:00:00Z', decider: person('Rico', 'Santos') }];
  const letters = [
    { id: 'l-old', template_code: 'EN_BANC_NOTICE', recipient_id: 'Ana-id', issued_at: '2026-10-08T00:00:00Z', dispatch: { emailStatus: 'sent' } },
    { id: 'l-1', template_code: 'EN_BANC_NOTICE', recipient_id: 'Ana-id', issued_at: '2026-10-10T01:00:00Z', dispatch: { emailStatus: 'failed' } },
  ];
  const expected = { letterId: 'l-1', issuedAt: '2026-10-10T01:00:00Z', emailStatus: 'failed' };
  assert.deepEqual(toAihrConcept(row({ en_banc: enBanc, letters })).enBanc.notice, expected);
  assert.deepEqual(toAihrConcept(row({ en_banc: enBanc, letters: [...letters].reverse() })).enBanc.notice, expected);
});

test('listAihrConcepts and loadAihrConcept embed only qualification notice letters', async () => {
  const calls = [];
  const db = { from: (table) => { const ops = []; calls.push({ table, ops }); const b = {};
    for (const op of ['select', 'eq', 'in', 'order', 'range']) b[op] = (...args) => { ops.push([op, ...args]); return b; };
    b.maybeSingle = () => Promise.resolve({ data: null, error: null });
    b.then = (resolve, reject) => Promise.resolve({ data: [], error: null }).then(resolve, reject);
    return b; } };
  await listAihrConcepts(db);
  await loadAihrConcept(db, 'c-1');
  for (const { ops } of calls) {
    assert.ok(ops.some(([op, column, value]) => op === 'in' && column === 'letters.template_code' && JSON.stringify(value) === JSON.stringify(['EN_BANC_NOTICE', 'AIHR_PASS_NOTICE'])), JSON.stringify(ops));
  }
});

test('bulk invitation selection reads all pages beyond the default API limit', async () => {
  const rows = Array.from({ length: 1001 }, (_, index) => ({ id: String(index).padStart(4, '0') }));
  const ranges = [];
  const db = { from() {
    const q = { select: () => q, eq: () => q, in: () => q, order: () => q,
      range(start, end) { ranges.push([start, end]); return Promise.resolve({ data: rows.slice(start, end + 1) }); } };
    return q;
  } };
  assert.equal((await listAihrConcepts(db)).length, 1001);
  assert.deepEqual(ranges, [[0, 499], [500, 999], [1000, 1499]]);
});

test('listAihrConcepts orders newest submitted project first and falls back to latest screening timestamp', async () => {
  const older = row({ id: '0001', title: 'Alpha Old', submitted_at: '2026-09-01T00:00:00Z', screening: [{ decision: 'PASS', reviewed_at: '2026-10-05T00:00:00Z' }] });
  const newer = row({ id: '0002', title: 'Zeta Latest', submitted_at: '2026-11-20T00:00:00Z', screening: [{ decision: 'PASS', reviewed_at: '2026-11-21T00:00:00Z' }] });
  const sameSubmitLaterScreen = row({ id: '0003', title: 'Middle Newer Screen', submitted_at: '2026-11-20T00:00:00Z', screening: [{ decision: 'PASS', reviewed_at: '2026-11-22T00:00:00Z' }] });
  const db = { from() {
    const q = { select: () => q, eq: () => q, in: () => q, order: () => q,
      range: () => Promise.resolve({ data: [older, newer, sameSubmitLaterScreen] }) };
    return q;
  } };
  const result = await listAihrConcepts(db);
  assert.deepEqual(result.map((item) => item.id), ['0003', '0002', '0001']);
  assert.equal(toAihrConcept(newer).submittedAt, '2026-11-20T00:00:00Z');
});
