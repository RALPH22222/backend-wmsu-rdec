const { test } = require('node:test');
const assert = require('node:assert/strict');
const { clearanceProblem } = require('../src/services/technicalClearance');

const detail = (overrides = {}) => ({ id: 'd-1', detailed_file_url: 'https://files.example/detailed.pdf', ...overrides });
const seat = (overrides = {}) => ({
  id: `r-${overrides.evaluator_id || 'e-1'}`,
  evaluator_id: 'e-1',
  status: 'APPROVED',
  assessment_file_url: 'https://files.example/assessment.pdf',
  action_sheet_url: 'https://files.example/action-sheet.pdf',
  ...overrides,
});
const panel = (overrides = [{}, {}, {}]) => ['e-1', 'e-2', 'e-3'].map((evaluator_id, index) => seat({ evaluator_id, ...(overrides[index] || {}) }));
const revision = (overrides = {}) => ({
  id: 'rev-1',
  revision_number: 1,
  revised_file_url: 'https://files.example/revised.pdf',
  revision_history_file_url: 'https://files.example/history.pdf',
  ...overrides,
});

test('three APPROVED seats with both files and no revision (approved in round 1) is clearable', () => {
  assert.equal(clearanceProblem(detail(), panel(), null), null);
  assert.equal(clearanceProblem(detail(), panel(), undefined), null);
});

test('three APPROVED seats with a complete latest revision is clearable', () => {
  assert.equal(clearanceProblem(detail(), panel(), revision()), null);
});

test('a REVISION_REQUESTED seat blocks the certificate even with a complete revision', () => {
  const problem = clearanceProblem(detail(), panel([{}, { status: 'REVISION_REQUESTED' }, {}]), revision());
  assert.match(problem, /recommend Approval/);
});

test('a REJECTED or PENDING seat blocks the certificate', () => {
  assert.match(clearanceProblem(detail(), panel([{ status: 'REJECTED' }, {}, {}]), null), /recommend Approval/);
  assert.match(clearanceProblem(detail(), panel([{}, {}, { status: 'PENDING' }]), null), /recommend Approval/);
});

test('revisions present but the latest missing a file blocks the certificate', () => {
  assert.match(clearanceProblem(detail(), panel(), revision({ revision_history_file_url: null })), /latest revised proposal and revision history/);
  assert.match(clearanceProblem(detail(), panel(), revision({ revised_file_url: '  ' })), /latest revised proposal and revision history/);
});

test('fewer than three distinct seats or a seat missing a file blocks the certificate', () => {
  assert.match(clearanceProblem(detail(), panel().slice(0, 2), null), /three distinct evaluators/);
  assert.match(clearanceProblem(detail(), panel([{}, { evaluator_id: 'e-1' }, {}]), null), /three distinct evaluators/);
  assert.match(clearanceProblem(detail(), panel([{}, {}, { action_sheet_url: null }]), null), /three distinct evaluators/);
  assert.match(clearanceProblem(detail(), panel([{ assessment_file_url: '' }, {}, {}]), null), /three distinct evaluators/);
  assert.match(clearanceProblem(detail(), null, null), /three distinct evaluators/);
});

test('a missing detailed proposal manuscript blocks the certificate first', () => {
  assert.match(clearanceProblem(detail({ detailed_file_url: null }), panel(), revision()), /detailed proposal is required/);
  assert.match(clearanceProblem(null, panel(), revision()), /detailed proposal is required/);
});

test('an AWAITING_SUMMARY proposal (seats still PENDING with both files) is not eligible for the certificate', () => {
  const pending = panel([{ status: 'PENDING' }, { status: 'PENDING' }, { status: 'PENDING' }]);
  assert.equal(clearanceProblem(detail({ status: 'AWAITING_SUMMARY' }), pending, null), 'All three evaluators must recommend Approval before the certificate can be issued.');
});
