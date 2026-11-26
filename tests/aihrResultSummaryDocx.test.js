const { test } = require('node:test');
const assert = require('node:assert/strict');
const JSZip = require('jszip');
const summaryDocx = require('../src/services/aihrResultSummaryDocx');

const sampleConcepts = [
  {
    id: '11111111-1111-4111-8111-111111111111',
    callId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    callTitle: 'Institutional Research Call 2026',
    title: 'Solar Dryers for Copra Processing',
    researchAgenda: 'Agriculture & Food Security',
    proposedBudget: 150000,
    proponent: { name: 'Andre Lee Cuyugan', department: 'College of Engineering' },
    fundingClassification: null,
    aihr: { verdict: 'FAIL', score: 62.5, presentedOn: '2026-11-15', remarks: 'Methodology needs major rework.' },
    enBanc: null,
  },
  {
    id: '22222222-2222-4222-8222-222222222222',
    callId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    callTitle: 'Institutional Research Call 2026',
    title: 'AI-Powered Rice Leaf Disease Classification',
    researchAgenda: 'Digital Innovation',
    proposedBudget: 250000,
    proponent: { name: 'James Wong', department: 'College of Computing Studies' },
    fundingClassification: 'INSTITUTIONAL',
    aihr: { verdict: 'CONDITIONALLY_APPROVED', score: 88.5, presentedOn: '2026-11-15', remarks: 'Clarify field sampling size before En Banc.' },
    enBanc: null,
  },
  {
    id: '33333333-3333-4333-8333-333333333333',
    callId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    callTitle: 'Institutional Research Call 2026',
    title: 'Coastal Mangrove Carbon Mapping',
    researchAgenda: 'Environment & Climate',
    proposedBudget: 400000,
    proponent: { name: 'Maria Santos', department: 'College of Science and Mathematics' },
    fundingClassification: 'OUTSOURCE',
    aihr: { verdict: 'CONDITIONALLY_APPROVED', score: 91, presentedOn: '2026-11-15', remarks: 'Endorse to DOST-PCAARRD.' },
    enBanc: null,
  },
  {
    id: '44444444-4444-4444-8444-444444444444',
    callId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    callTitle: 'Institutional Research Call 2026',
    title: 'Unscored Proposal Pending Verdict',
    researchAgenda: 'Education',
    proposedBudget: 100000,
    proponent: { name: 'Juan Dela Cruz', department: 'College of Education' },
    fundingClassification: null,
    aihr: null,
    enBanc: null,
  },
];

test('selectSummaryItems filters out unlogged concepts and orders En Banc institutional proposals first', () => {
  const all = summaryDocx.selectSummaryItems(sampleConcepts, { scope: 'all' });
  assert.deepEqual(all.map((item) => item.title), [
    'AI-Powered Rice Leaf Disease Classification',
    'Coastal Mangrove Carbon Mapping',
    'Solar Dryers for Copra Processing',
  ]);

  const enBancOnly = summaryDocx.selectSummaryItems(sampleConcepts, { scope: 'enbanc' });
  assert.deepEqual(enBancOnly.map((item) => item.title), [
    'AI-Powered Rice Leaf Disease Classification',
  ]);
  assert.equal(summaryDocx.fileNameFor('all'), '5 AIHR-Result-Summary.docx');
  assert.equal(summaryDocx.fileNameFor('enbanc'), '5 AIHR-Result-Summary-En-Banc.docx');
});

test('render produces a valid 5 AIHR-Result-Summary.docx with logged scores, routing, budgets, and WMSU-RPDU-FR-003.00 header', async () => {
  const items = summaryDocx.selectSummaryItems(sampleConcepts, { scope: 'all' });
  const buffer = await summaryDocx.render({
    items,
    scope: 'all',
    generatedBy: 'James Pangks',
    generatedAt: '2026-11-26T10:00:00Z',
  });

  assert.equal(Buffer.isBuffer(buffer), true);
  assert.equal(buffer.subarray(0, 4).toString('hex'), '504b0304');

  const zip = await JSZip.loadAsync(buffer);
  const xml = await zip.file('word/document.xml').async('string');

  assert.match(xml, /WMSU-RPDU-FR-003\.00/);
  assert.match(xml, /AGENCY IN-HOUSE REVIEW \(AIHR\) RESULT SUMMARY/);
  assert.match(xml, /Institutional Research Call 2026/);
  assert.match(xml, /AI-Powered Rice Leaf Disease Classification/);
  assert.match(xml, /88\.5/);
  assert.match(xml, /Conditionally Approved \(Institutional/);
  assert.match(xml, /Conditionally Approved \(Outsource\)/);
  assert.match(xml, /PHP 250,000\.00/);
  assert.match(xml, /Clarify field sampling size before En Banc\./);
  assert.match(xml, /James Pangks/);
  assert.doesNotMatch(xml, /Unscored Proposal Pending Verdict/);
});

test('render rejects empty logged result sets with HTTP 409', async () => {
  await assert.rejects(
    () => summaryDocx.render({ items: [], scope: 'enbanc' }),
    (err) => err.status === 409 && /En Banc/.test(err.message),
  );
});
