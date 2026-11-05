const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.SUPABASE_URL = 'https://example.supabase.co';
const queries = require('../src/services/aihrQueries');
const { logVerdict } = require('../src/services/aihrActions');

test('AIHR verdict saves its institutional or outsource route in one RPC', async (t) => {
  const stored = [];
  const row = {
    id: 'concept', title: 'Study', screening: { decision: 'PASS' },
    invitation: { event_date: '2000-01-01', recipients: [{ status: 'sent', sentAt: '1999-12-01T00:00:00Z', messageId: 'accepted' }] },
    detail: { id: 'detail', status: 'PENDING_ASSIGNMENT', funding_classification: null, detailed_file_url: 'https://example.supabase.co/storage/v1/object/sign/proposals/detail/manuscript.pdf', reviews: [] },
    aihr: { verdict: 'FAIL', score: null, presented_on: '2000-01-01', remarks: '', scoresheet_file_url: 'https://example.supabase.co/storage/v1/object/sign/proposals/concepts/concept/aihr.pdf' },
    en_banc: null, proponent: { id: 'owner', first_name: 'Ana', last_name: 'Reyes' }, letters: [],
  };
  t.mock.method(queries, 'loadAihrConcept', async () => row);
  const db = { async rpc(name, args) { stored.push([name, args]); return { error: null }; } };
  await logVerdict(db, { conceptId: 'concept', actorId: 'staff', body: { verdict: 'CONDITIONALLY_APPROVED', fundingClassification: 'OUTSOURCE', presentedOn: '2000-01-01', score: '', remarks: '' }, file: null });
  assert.equal(stored[0][0], 'rpdu_record_aihr_verdict');
  assert.equal(stored[0][1].funding_classification_value, 'OUTSOURCE');
  assert.equal(stored[0][1].verdict_value, 'CONDITIONALLY_APPROVED');
});
