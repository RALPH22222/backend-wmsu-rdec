const test = require('node:test');
const assert = require('node:assert/strict');
process.env.SUPABASE_URL = 'https://storage.example';
const { buildProponent11StepTracker } = require('../src/services/proposalTracking');
const REAL_DOC = 'https://storage.example/storage/v1/object/sign/proposals/doc.pdf';

const baseProposal = (overrides = {}) => ({
  id: 'concept-1',
  title: 'Smart Flood Monitoring',
  submitted_at: '2026-11-01T08:00:00Z',
  call: { title: '2026 Call for Proposals' },
  screening: null,
  aihr: null,
  en_banc: null,
  detail: null,
  ...overrides,
});

test('pending screening places proponent at step 3 of 11', () => {
  const tracker = buildProponent11StepTracker(baseProposal());
  assert.equal(tracker.totalSteps, 11);
  assert.equal(tracker.currentStep, 3);
  assert.equal(tracker.outcome, 'in_progress');
  assert.equal(tracker.steps[0].state, 'complete');
  assert.equal(tracker.steps[1].state, 'complete');
  assert.equal(tracker.steps[2].state, 'active');
  assert.equal(tracker.steps[3].state, 'upcoming');
});

test('failed screening halts tracker at step 3', () => {
  const tracker = buildProponent11StepTracker(baseProposal({ screening: { decision: 'FAIL' } }));
  assert.equal(tracker.currentStep, 3);
  assert.equal(tracker.outcome, 'halted');
  assert.equal(tracker.steps[2].state, 'failed');
  assert.equal(tracker.steps[5].state, 'upcoming');
});

test('passed screening without detailed proposal highlights step 6 upload', () => {
  const tracker = buildProponent11StepTracker(baseProposal({ screening: { decision: 'PASS' } }));
  assert.equal(tracker.currentStep, 6);
  assert.equal(tracker.steps[2].state, 'complete');
  assert.equal(tracker.steps[5].state, 'active');
  assert.equal(tracker.nextActionHref, '/proponent/detailed-proposals');
});

test('detailed proposal submitted activates step 4 AIHR while step 6 is complete', () => {
  const tracker = buildProponent11StepTracker(baseProposal({
    screening: { decision: 'PASS' },
    detail: { id: 'det-1', status: 'PENDING_ASSIGNMENT', current_round: 1, detailed_file_url: REAL_DOC },
  }));
  assert.equal(tracker.currentStep, 4);
  assert.equal(tracker.steps[3].state, 'active');
  assert.equal(tracker.steps[5].state, 'complete');
  assert.equal(tracker.nextActionHref, '/proponent/aihr-invitations');
});

test('outsourced AIHR marks step 5 as outsourced', () => {
  const tracker = buildProponent11StepTracker(baseProposal({
    screening: { decision: 'PASS' },
    aihr: { verdict: 'CONDITIONALLY_APPROVED' },
    detail: { id: 'det-1', status: 'OUTSOURCED', funding_classification: 'OUTSOURCE', detailed_file_url: REAL_DOC },
  }));
  assert.equal(tracker.currentStep, 5);
  assert.equal(tracker.outcome, 'outsourced');
  assert.equal(tracker.steps[4].state, 'outsourced');
});

test('technical review revision requested activates step 7 with revision CTA', () => {
  const tracker = buildProponent11StepTracker(baseProposal({
    screening: { decision: 'PASS' },
    aihr: { verdict: 'CONDITIONALLY_APPROVED' },
    en_banc: { outcome: 'APPROVED_FOR_IMPLEMENTATION' },
    detail: {
      id: 'det-1',
      status: 'REVISION_REQUESTED',
      current_round: 2,
      detailed_file_url: REAL_DOC,
      reviews: [{ id: 'r1' }, { id: 'r2' }, { id: 'r3' }],
    },
  }));
  assert.equal(tracker.currentStep, 7);
  assert.equal(tracker.steps[6].state, 'active');
  assert.match(tracker.steps[6].detail, /Revision requested \(Round 2\)/);
  assert.equal(tracker.nextActionHref, '/proponent/revisions');
});

test('full completion through Special Order marks all 11 steps complete', () => {
  const tracker = buildProponent11StepTracker(baseProposal({
    screening: { decision: 'PASS' },
    aihr: { verdict: 'CONDITIONALLY_APPROVED' },
    en_banc: { outcome: 'APPROVED_FOR_IMPLEMENTATION' },
    detail: {
      id: 'det-1',
      status: 'FORWARDED_TO_REO',
      current_round: 1,
      detailed_file_url: REAL_DOC,
      clearance: { issued_at: '2026-11-10T00:00:00Z' },
      budget: { id: 'b1', is_approved: true },
      contract: { id: 'c1', is_notarized: true },
      implementation: {
        id: 'i1',
        status: 'completed',
        inception_meeting_date: '2026-11-15T09:00:00Z',
        special_order_file_url: JSON.stringify({ specialOrderStatus: 'so_issued', specialOrderNumber: 'SO-2026-014' }),
      },
    },
  }));
  assert.equal(tracker.outcome, 'completed');
  assert.equal(tracker.completedSteps, 11);
  assert.equal(tracker.steps.every((s) => s.state === 'complete'), true);
  assert.match(tracker.steps[10].detail, /SO-2026-014/);
});
