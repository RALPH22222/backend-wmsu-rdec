const { test } = require('node:test');
const assert = require('node:assert/strict');

process.env.SUPABASE_URL = 'https://example.supabase.co';
const { toAihrConcept } = require('../src/services/aihrQueries');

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
  assert.deepEqual(concept.proponent, { id: 'Ana-id', name: 'Ana Reyes', department: 'CCS' });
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
