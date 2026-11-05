const { test } = require('node:test');
const assert = require('node:assert/strict');
const { listOutsourcedProjects, getOutsourcedProject } = require('../src/services/outsourcedProjects');

const row = {
  id: 'detail', concept_proposal_id: 'concept', status: 'OUTSOURCED', funding_classification: 'OUTSOURCE',
  submitted_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-05T00:00:00Z', detailed_file_url: 'https://example.test/current.pdf',
  manuscript_versions: [{ id: 'v1', version_number: 1, stage: 'INITIAL_AIHR', file_url: 'https://example.test/v1.pdf', submitted_at: '2026-11-01T00:00:00Z' }],
  proponent: { id: 'owner', first_name: 'Ana', last_name: 'Reyes', email: 'ana@example.org', departments: { name: 'College of Science' } },
  concept: { id: 'concept', title: 'Coastal Study', research_agenda: 'OTHER', custom_research_agenda: 'Climate resilience', proposed_budget: '125000',
    endorsement_file_url: 'https://example.test/endorsement.pdf', concept_paper_file_url: 'https://example.test/concept.pdf', college_memo_file_url: null,
    aihr: { verdict: 'CONDITIONALLY_APPROVED', presented_on: '2026-11-04', remarks: 'Endorse externally.', scoresheet_file_url: 'https://example.test/aihr.pdf', logged_at: '2026-11-05T00:00:00Z' } },
};

function queryFixture(result) {
  const operations = [];
  const q = { select(value) { operations.push(['select', value]); return q; }, eq(...args) { operations.push(['eq', ...args]); return q; }, order(...args) { operations.push(['order', ...args]); return q; },
    maybeSingle: async () => ({ data: result, error: null }), then(resolve, reject) { return Promise.resolve({ data: Array.isArray(result) ? result : [result], error: null }).then(resolve, reject); } };
  return { db: { from(table) { operations.push(['from', table]); return q; } }, operations };
}

test('outsourced compilation returns every proposal document and filters terminal outsource rows', async () => {
  const fixture = queryFixture([row]);
  const [project] = await listOutsourcedProjects(fixture.db);
  assert.equal(project.title, 'Coastal Study');
  assert.equal(project.proponent.name, 'Ana Reyes');
  assert.equal(project.documents.length, 5);
  assert.deepEqual(project.documents.map((item) => item.kind), ['COLLEGE_ENDORSEMENT', 'CONCEPT_PAPER', 'MANUSCRIPT_VERSION', 'CURRENT_MANUSCRIPT', 'AIHR_RESULT']);
  assert.ok(fixture.operations.some((op) => op[0] === 'eq' && op[1] === 'funding_classification' && op[2] === 'OUTSOURCE'));
  assert.ok(fixture.operations.some((op) => op[0] === 'eq' && op[1] === 'status' && op[2] === 'OUTSOURCED'));
});

test('outsourced detail returns 404 when the filtered project does not exist', async () => {
  const fixture = queryFixture(null);
  await assert.rejects(getOutsourcedProject(fixture.db, 'missing'), { status: 404 });
});
