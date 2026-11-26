const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  parseProposalFilters,
  filterScreeningProposals,
  filterProponentConceptProposals,
  filterPipelineProposals,
} = require('../src/services/proposalFilters');

test('parseProposalFilters normalizes aliases, whitespace, and all sentinels', () => {
  assert.deepEqual(parseProposalFilters(), { q: '', status: '', agenda: '', college: '', callId: '' });
  assert.deepEqual(parseProposalFilters(null), { q: '', status: '', agenda: '', college: '', callId: '' });
  assert.deepEqual(
    parseProposalFilters({ q: '  mangrove  ', status: ' ALL ', agenda: 'all', college: 'All', call_id: '  ALL  ' }),
    { q: 'mangrove', status: '', agenda: '', college: '', callId: '' },
  );
  assert.deepEqual(
    parseProposalFilters({ search: ' rice ', status: ' passed ', agenda: ' Food Security ', college: ' CCS ', callId: ' call-2 ' }),
    { q: 'rice', status: 'passed', agenda: 'Food Security', college: 'CCS', callId: 'call-2' },
  );
  assert.equal(parseProposalFilters({ call_for_proposal_id: ' call-3 ' }).callId, 'call-3');
  assert.equal(parseProposalFilters({ call_id: 'call-1', callId: 'call-2', call_for_proposal_id: 'call-3' }).callId, 'call-1');
  assert.equal(parseProposalFilters({ q: 'alpha', search: 'beta' }).q, 'alpha');
  assert.equal(parseProposalFilters({ q: ['  first  ', 'second'] }).q, 'first');
});

test('filterScreeningProposals matches search fields, status, multi-agenda, college/department, callId, and combined filters', () => {
  const proposals = [
    {
      id: 'p1',
      code: 'CP-2026-AAAA1111',
      title: 'Coastal Mangrove Restoration',
      callId: 'call-2026',
      callTitle: 'FY 2026 Call',
      leadInvestigator: 'Dr. Maria Santos',
      college: 'College of Science and Mathematics',
      department: 'Biology',
      screeningStatus: 'passed',
      researchAgendas: ['Environment and Climate', 'Coastal Resources'],
    },
    {
      id: 'p2',
      code: 'CP-2026-BBBB2222',
      title: 'Adaptive Reading Analytics',
      callId: 'call-2025',
      callTitle: 'FY 2025 Call',
      leadInvestigator: 'Prof. Juan Dela Cruz',
      college: 'College of Computing Studies',
      department: 'Computer Science',
      screeningStatus: 'pending',
      researchAgendas: ['Education Innovation'],
    },
    {
      id: 'p3',
      code: 'CP-2026-CCCC3333',
      title: 'Community Dengue Surveillance',
      callId: 'call-2026',
      callTitle: 'FY 2026 Call',
      leadInvestigator: 'Dr. Elena Reyes',
      college: 'College of Nursing',
      department: 'Public Health',
      screeningStatus: 'failed',
      researchAgendas: ['Health Systems', 'Environment and Climate'],
    },
  ];

  // Empty filters preserve exact list and order.
  assert.deepEqual(filterScreeningProposals(proposals, {}), proposals);

  // Search across title, code, proponent, college, department, callTitle, and agendas.
  assert.deepEqual(filterScreeningProposals(proposals, { q: 'mangrove' }).map((p) => p.id), ['p1']);
  assert.deepEqual(filterScreeningProposals(proposals, { q: 'bbbb2222' }).map((p) => p.id), ['p2']);
  assert.deepEqual(filterScreeningProposals(proposals, { q: 'elena reyes' }).map((p) => p.id), ['p3']);
  assert.deepEqual(filterScreeningProposals(proposals, { q: 'computing studies' }).map((p) => p.id), ['p2']);
  assert.deepEqual(filterScreeningProposals(proposals, { q: 'public health' }).map((p) => p.id), ['p3']);
  assert.deepEqual(filterScreeningProposals(proposals, { q: 'fy 2025' }).map((p) => p.id), ['p2']);
  assert.deepEqual(filterScreeningProposals(proposals, { q: 'coastal resources' }).map((p) => p.id), ['p1']);

  // Facets: status, multi-agenda, college/department, callId.
  assert.deepEqual(filterScreeningProposals(proposals, { status: 'PASSED' }).map((p) => p.id), ['p1']);
  assert.deepEqual(filterScreeningProposals(proposals, { agenda: 'environment and climate' }).map((p) => p.id), ['p1', 'p3']);
  assert.deepEqual(filterScreeningProposals(proposals, { agenda: 'coastal resources' }).map((p) => p.id), ['p1']);
  assert.deepEqual(filterScreeningProposals(proposals, { college: 'college of nursing' }).map((p) => p.id), ['p3']);
  assert.deepEqual(filterScreeningProposals(proposals, { college: 'biology' }).map((p) => p.id), ['p1']);
  assert.deepEqual(filterScreeningProposals(proposals, { callId: 'call-2026' }).map((p) => p.id), ['p1', 'p3']);

  // Combined filters.
  assert.deepEqual(
    filterScreeningProposals(proposals, { callId: 'call-2026', agenda: 'Environment and Climate', status: 'failed', q: 'dengue' }).map((p) => p.id),
    ['p3'],
  );
});

test('filterProponentConceptProposals handles screening shapes, multi-agenda, legacy fallback, callId, and search', () => {
  const rows = [
    {
      id: '11111111-aaaa-4aaa-8aaa-111111111111',
      call_id: 'call-1',
      title: 'Solar Irrigation Controller',
      submitted_at: '2026-03-10T02:00:00.000Z',
      research_agendas: ['Smart Agriculture', 'Renewable Energy'],
      research_agenda: 'AGRICULTURE',
      custom_research_agenda: 'Smart Agriculture',
      call: { title: '2026 Regular Call' },
      preliminary_screenings: [{ decision: 'PASS' }],
    },
    {
      id: '22222222-bbbb-4bbb-8bbb-222222222222',
      call_id: 'call-2',
      title: 'Rural Maternal Care',
      submitted_at: '2025-11-15T04:00:00.000Z',
      research_agendas: null,
      research_agenda: 'HEALTH',
      custom_research_agenda: 'Maternal Health',
      call: { title: '2025 Special Call' },
      preliminary_screenings: { decision: 'FAIL' },
    },
    {
      id: '33333333-cccc-4ccc-8ccc-333333333333',
      call_id: 'call-1',
      title: 'Bilingual Literacy Toolkit',
      submitted_at: '2026-04-01T01:00:00.000Z',
      research_agendas: [],
      research_agenda: 'EDUCATION',
      custom_research_agenda: null,
      call: [{ title: '2026 Regular Call' }],
      preliminary_screenings: [],
    },
  ];

  assert.deepEqual(filterProponentConceptProposals(rows, {}), rows);

  // Screening status mapping: array PASS, object FAIL, empty pending.
  assert.deepEqual(filterProponentConceptProposals(rows, { status: 'passed' }).map((r) => r.id), [rows[0].id]);
  assert.deepEqual(filterProponentConceptProposals(rows, { status: 'FAILED' }).map((r) => r.id), [rows[1].id]);
  assert.deepEqual(filterProponentConceptProposals(rows, { status: 'pending' }).map((r) => r.id), [rows[2].id]);

  // Multi-agenda + legacy custom + legacy enum fallback.
  assert.deepEqual(filterProponentConceptProposals(rows, { agenda: 'renewable energy' }).map((r) => r.id), [rows[0].id]);
  assert.deepEqual(filterProponentConceptProposals(rows, { agenda: 'maternal health' }).map((r) => r.id), [rows[1].id]);
  assert.deepEqual(filterProponentConceptProposals(rows, { agenda: 'education' }).map((r) => r.id), [rows[2].id]);

  // Call filter and search (title, computed code, call title, agenda).
  assert.deepEqual(filterProponentConceptProposals(rows, { call_id: 'call-1' }).map((r) => r.id), [rows[0].id, rows[2].id]);
  assert.deepEqual(filterProponentConceptProposals(rows, { q: 'CP-2026-11111111' }).map((r) => r.id), [rows[0].id]);
  assert.deepEqual(filterProponentConceptProposals(rows, { q: '2025 special' }).map((r) => r.id), [rows[1].id]);
  assert.deepEqual(filterProponentConceptProposals(rows, { q: 'maternal health' }).map((r) => r.id), [rows[1].id]);
  assert.deepEqual(filterProponentConceptProposals(rows, { q: 'literacy' }).map((r) => r.id), [rows[2].id]);
});

test('filterPipelineProposals filters by status (including PENDING_ASSIGNMENT readiness), agenda, and search', () => {
  const proposals = [
    {
      id: 'd1',
      code: 'TR-2026-1111',
      title: 'Automated Water Quality Sensor',
      status: 'PENDING_ASSIGNMENT',
      technicalReviewReady: true,
      researchAgendas: ['Environment', 'IoT Systems'],
      proponent: { name: 'Ana Cruz', department: 'Engineering' },
    },
    {
      id: 'd2',
      code: 'TR-2026-2222',
      title: 'Waiting For En Banc Study',
      status: 'PENDING_ASSIGNMENT',
      technicalReviewReady: false,
      researchAgendas: ['Environment'],
      proponent: { name: 'Ben Lim', department: 'Science' },
    },
    {
      id: 'd3',
      code: 'TR-2026-3333',
      title: 'Clinical Triage Assistant',
      status: 'UNDER_REVIEW',
      technicalReviewReady: true,
      researchAgendas: ['Health Tech'],
      proponent: { name: 'Carla Gomez', department: 'Nursing' },
    },
  ];

  // Empty filters return all proposals including non-ready PENDING_ASSIGNMENT.
  assert.deepEqual(filterPipelineProposals(proposals, {}), proposals);

  // PENDING_ASSIGNMENT filter requires technicalReviewReady === true.
  assert.deepEqual(filterPipelineProposals(proposals, { status: 'PENDING_ASSIGNMENT' }).map((p) => p.id), ['d1']);
  assert.deepEqual(filterPipelineProposals(proposals, { status: 'under_review' }).map((p) => p.id), ['d3']);

  // Multi-agenda and search across title, code, proponent name/department, and agenda.
  assert.deepEqual(filterPipelineProposals(proposals, { agenda: 'iot systems' }).map((p) => p.id), ['d1']);
  assert.deepEqual(filterPipelineProposals(proposals, { q: 'tr-2026-3333' }).map((p) => p.id), ['d3']);
  assert.deepEqual(filterPipelineProposals(proposals, { q: 'ana cruz' }).map((p) => p.id), ['d1']);
  assert.deepEqual(filterPipelineProposals(proposals, { q: 'nursing' }).map((p) => p.id), ['d3']);
  assert.deepEqual(filterPipelineProposals(proposals, { q: 'water quality' }).map((p) => p.id), ['d1']);
  assert.deepEqual(filterPipelineProposals(proposals, { q: 'health tech' }).map((p) => p.id), ['d3']);
});
