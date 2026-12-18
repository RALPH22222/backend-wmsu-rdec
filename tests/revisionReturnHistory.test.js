const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_ANON_KEY = 'test-anon-key';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';

const checks = require('../src/services/documentChecks');
const log = require('../src/services/revisionLog');
const { memoryDb } = require('./helpers/memoryDb');

const stored = (name) => `https://example.supabase.co/storage/v1/object/sign/proposals/${name}?token=t`;
const pdf = () => [{ buffer: Buffer.from('%PDF'), mimetype: 'application/pdf', originalname: 'a.pdf' }];
const NOTE = 'The budget reference is missing';
const setup = () => memoryDb({
  detailed_proposals: [{ id: 'dp-1', proponent_id: 'owner', status: 'UNDER_REVIEW', current_round: 2, submitted_at: '2026-11-01T00:00:00Z', detailed_file_url: stored('original.pdf') }],
  proposal_revisions: [{ id: 'r1', detailed_proposal_id: 'dp-1', revision_number: 1, submitted_at: '2026-11-10T00:00:00Z', revised_file_url: stored('m1.pdf'), action_sheet_file_url: stored('s1.pdf'), revision_history_file_url: stored('h1.pdf'), checked_at: null, returned_at: null, return_items: [], return_history: [], corrected_at: null }],
  users: [{ id: 'staff', first_name: 'Ana', last_name: 'Cruz' }],
});
const giveBack = (db, over = {}) => checks.returnRevision(db, { proposalId: 'dp-1', revisionId: 'r1', actorId: 'staff', returned: true, note: NOTE, items: ['ACTION_SHEET'], ...over });
const correct = (db, uploaded = { action_sheet_file: pdf() }) => checks.correctRevision(db, { proposalId: 'dp-1', revisionId: 'r1', userId: 'owner', uploaded });
const entry = async (db) => (await log.getLog(db, 'dp-1')).entries.find((item) => item.refKey === 'revision:r1');
const count = (details, text) => details.filter((line) => line.includes(text)).length;

test('a corrected revision keeps its return, reason, checker and correction in the internal history', async () => {
  const db = setup();
  await giveBack(db);
  await correct(db);
  const { details } = await entry(db);
  const returned = details.find((line) => line.startsWith('Returned for correction'));
  assert.ok(returned, details.join(' | '));
  for (const part of ['Action Sheet', 'Ana Cruz', NOTE]) assert.ok(returned.includes(part), returned);
  assert.equal(count(details, 'Corrected by the proponent'), 1);
});

test('the replaced file is kept in storage and listed beside the new one', async () => {
  const db = setup();
  await giveBack(db);
  await correct(db);
  assert.deepEqual(db.removed, []);
  const { files } = await entry(db);
  assert.ok(files.some((file) => file.fileUrl === stored('s1.pdf') && /replaced/i.test(file.label)));
  assert.notEqual(files.find((file) => file.label === 'Action Sheet').fileUrl, stored('s1.pdf'));
});

test('every return of the same revision is kept, and an open return is not shown as corrected', async () => {
  const db = setup();
  await giveBack(db);
  await correct(db);
  await giveBack(db, { note: 'The signature page is missing' });
  const { details } = await entry(db);
  assert.equal(count(details, 'Returned for correction'), 2);
  assert.equal(count(details, 'Corrected by the proponent'), 1);
  assert.ok(details.at(-1).includes('The signature page is missing'));
});

test('a withdrawn return stays in the internal history', async () => {
  const db = setup();
  await giveBack(db);
  await checks.returnRevision(db, { proposalId: 'dp-1', revisionId: 'r1', actorId: 'staff', returned: false });
  const { details } = await entry(db);
  assert.equal(count(details, NOTE), 1);
  assert.equal(count(details, 'Return withdrawn by Ana Cruz'), 1);
});

test('a correction made before the history was kept still shows as corrected', () => {
  const [, row] = log.buildSystemEntries({ proposal: {}, revisions: [{ id: 'old', revision_number: 1, corrected_at: '2026-11-17T02:00:00Z' }] });
  assert.equal(count(row.details, 'Corrected by the proponent'), 1);
});

test('the proponent never receives past returns', async () => {
  const db = setup();
  await giveBack(db);
  await correct(db);
  await giveBack(db, { note: 'The signature page is missing' });
  const payload = JSON.stringify(await checks.returnedRevisionsFor(db, 'dp-1', 'owner'));
  assert.ok(payload.includes('The signature page is missing'));
  assert.ok(!payload.includes(NOTE));
});

test('a correction that cannot move the current manuscript restores the return and every original file', async () => {
  const db = setup();
  db.tables.detailed_proposals[0].detailed_file_url = stored('m1.pdf');
  await giveBack(db, { items: ['MANUSCRIPT', 'ACTION_SHEET'] });
  const before = structuredClone(db.tables.proposal_revisions[0]);
  const from = db.from;
  db.from = (table) => {
    const query = from(table);
    if (table === 'detailed_proposals') query.update = () => query.eq('id', 'changed-meanwhile');
    return query;
  };
  await assert.rejects(correct(db, { revised_file: pdf(), action_sheet_file: pdf() }), { status: 409 });
  assert.deepEqual(db.tables.proposal_revisions[0], before);
});
