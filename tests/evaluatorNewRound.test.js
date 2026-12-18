const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_ANON_KEY = 'test-anon-key';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';

const temp = require('../src/services/temporaryEvaluators');
const { uploadRevision } = require('../src/services/pipelineActions');
const { memoryDb } = require('./helpers/memoryDb');

const evalId = '00000000-0000-4000-8000-000000000011';
const now = new Date('2026-11-21T00:00:00Z');
const nextWeek = new Date('2026-11-28T00:00:00Z');
const pdf = () => [{ buffer: Buffer.from('%PDF'), mimetype: 'application/pdf', originalname: 'a.pdf' }];
const files = () => ({ revised_file: pdf(), action_sheet_file: pdf(), revision_history_file: pdf() });

const setup = (person = {}) => {
  const review = { id: 'seat-1', evaluator_id: evalId, detailed_proposal_id: 'dp-1', proposal: { id: 'dp-1', status: 'UNDER_REVIEW', current_round: 1 }, submissions: [{ round: 1 }] };
  return memoryDb({
    users: [{ id: evalId, role: 'EVALUATOR', first_name: 'Maria', last_name: 'Santos', email: 'm@wmsu.edu.ph', is_temporary_evaluator: false, evaluator_closes_at: null, evaluator_reopened_at: null, evaluator_manually_deactivated: false, ...person }],
    technical_reviews: [review],
    detailed_proposals: [{ id: 'dp-1', proponent_id: 'owner', status: 'REVISION_REQUESTED', current_round: 1, submitted_at: '2026-11-01T00:00:00Z', detailed_file_url: 'https://example.test/m.pdf', revisions: [], reviews: [review, { id: 'seat-2', evaluator_id: null, submissions: [] }], history: [] }],
  });
};
const upload = (db) => uploadRevision(db, { proposalId: 'dp-1', userId: 'owner', files: files(), notes: 'Done', anonymityAttested: 'true' });
const closedLater = (db) => temp.isTemporaryEvaluatorClosed(db.tables.users[0], nextWeek.getTime());

for (const isTemporary of [false, true]) {
  test(`a new revision round reopens an account that closed itself (${isTemporary ? 'temporary' : 'permanent'} evaluator)`, async () => {
    const db = setup({ is_temporary_evaluator: isTemporary });
    await temp.syncAfterEvaluationChange(db, evalId, now);
    assert.equal(closedLater(db), true, 'the 12-hour closure still applies between rounds');
    await upload(db);
    assert.equal(db.tables.detailed_proposals[0].current_round, 2);
    assert.equal(closedLater(db), false);
  });
}

test('a new revision round never reopens an account the Head deactivated', async () => {
  const db = setup();
  await temp.deactivateEvaluator(db, evalId, now);
  await upload(db);
  assert.equal(closedLater(db), true);
});

test('an evaluation change does not give a Head-deactivated account another 12 hours', async () => {
  const db = setup();
  await temp.deactivateEvaluator(db, evalId, now);
  await temp.syncAfterEvaluationChange(db, evalId, new Date('2026-11-22T00:00:00Z'));
  assert.equal(db.tables.users[0].evaluator_closes_at, now.toISOString());
});

test('reactivating clears the manual mark, so later automatic closures reopen again', async () => {
  const db = setup();
  await temp.deactivateEvaluator(db, evalId, now);
  await temp.reactivateEvaluator(db, evalId, now);
  await temp.syncAfterEvaluationChange(db, evalId, now);
  await upload(db);
  assert.equal(closedLater(db), false);
});

test('a revision upload still succeeds when reopening the accounts fails', async (t) => {
  const db = setup();
  const from = db.from;
  db.from = (table) => {
    const query = from(table);
    if (table === 'users') query.update = () => { throw new Error('users table down'); };
    return query;
  };
  const warn = t.mock.method(console, 'warn', () => {});
  await upload(db);
  assert.equal(db.tables.detailed_proposals[0].status, 'UNDER_REVIEW');
  assert.equal(warn.mock.callCount(), 1);
});
