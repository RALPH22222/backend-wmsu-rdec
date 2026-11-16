const { test } = require('node:test');
const assert = require('node:assert/strict');
const rules = require('../src/services/documentCheckRules');

const revs = [{ id: 'r1', revisionNumber: 1 }, { id: 'r2', revisionNumber: 2 }];
const rev = (o = {}) => ({ id: 'r2', revisionNumber: 2, checkedAt: null, returnedAt: null, ...o });

test('only the latest, unchecked, unreturned revision can be returned', () => {
  assert.equal(rules.canReturnRevision({ status: 'UNDER_REVIEW', revision: rev(), revisions: revs }).ok, true);
  assert.equal(rules.canReturnRevision({ status: 'UNDER_REVIEW', revision: rev({ id: 'r1', revisionNumber: 1 }), revisions: revs }).ok, false);
  assert.equal(rules.canReturnRevision({ status: 'UNDER_REVIEW', revision: rev({ checkedAt: 'x' }), revisions: revs }).ok, false);
  assert.equal(rules.canReturnRevision({ status: 'UNDER_REVIEW', revision: rev({ returnedAt: 'x' }), revisions: revs }).ok, false);
  for (const status of ['REJECTED', 'FORWARDED_TO_REO', 'OUTSOURCED']) assert.equal(rules.canReturnRevision({ status, revision: rev(), revisions: revs }).ok, false);
  assert.equal(rules.canReturnRevision({ status: 'APPROVED', revision: rev(), revisions: revs }).ok, true);
});

test('return input needs items and a 10-2000 character note', () => {
  assert.equal(rules.validateReturnInput({ note: 'Fix the page numbers', items: [] }).ok, false);
  assert.equal(rules.validateReturnInput({ note: 'short', items: ['MANUSCRIPT'] }).ok, false);
  assert.equal(rules.validateReturnInput({ note: 'x'.repeat(2001), items: ['MANUSCRIPT'] }).ok, false);
  const ok = rules.validateReturnInput({ note: '  Fix the page numbers  ', items: ['REVISION_HISTORY', 'BOGUS', 'MANUSCRIPT', 'MANUSCRIPT'] });
  assert.deepEqual(ok, { ok: true, note: 'Fix the page numbers', items: ['MANUSCRIPT', 'REVISION_HISTORY'] });
});

test('withdraw needs an open return; correction needs the owner and an open return', () => {
  assert.equal(rules.canWithdrawReturn({ status: 'UNDER_REVIEW', revision: rev() }).ok, false);
  assert.equal(rules.canWithdrawReturn({ status: 'UNDER_REVIEW', revision: rev({ returnedAt: 'x' }) }).ok, true);
  assert.equal(rules.canCorrectRevision({ status: 'UNDER_REVIEW', revision: { returnedAt: 'x' }, proponentId: 'p', userId: 'p' }).ok, true);
  assert.equal(rules.canCorrectRevision({ status: 'UNDER_REVIEW', revision: { returnedAt: 'x' }, proponentId: 'p', userId: 'q' }).ok, false);
  assert.equal(rules.canCorrectRevision({ status: 'UNDER_REVIEW', revision: { returnedAt: null }, proponentId: 'p', userId: 'p' }).ok, false);
});

test('a correction must replace every returned item', () => {
  assert.deepEqual(rules.missingCorrectionItems({ returnedItems: ['MANUSCRIPT', 'ACTION_SHEET'], files: { MANUSCRIPT: {} } }), ['ACTION_SHEET']);
  assert.deepEqual(rules.missingCorrectionItems({ returnedItems: ['MANUSCRIPT'], files: { MANUSCRIPT: {}, REVISION_HISTORY: {} } }), []);
});

test('revision state: returned beats checked beats submitted', () => {
  assert.equal(rules.revisionState({ checkedAt: null, returnedAt: null }), 'SUBMITTED');
  assert.equal(rules.revisionState({ checkedAt: 'x', returnedAt: null }), 'CHECKED');
  assert.equal(rules.revisionState({ checkedAt: null, returnedAt: 'x' }), 'RETURNED');
});

test('post-approval checks apply to the current version of an approved proposal', () => {
  const doc = (o = {}) => ({ id: 'd', kind: 'WORK_PLAN', version: 2, status: 'SUBMITTED', ...o });
  const gate = (o) => rules.canCheckPostApproval({ status: 'APPROVED', document: doc(), currentVersion: 2, outcome: 'CHECKED', ...o });
  assert.equal(gate().ok, true);
  assert.equal(gate({ status: 'FORWARDED_TO_REO' }).ok, true);
  assert.equal(gate({ status: 'UNDER_REVIEW' }).ok, false);
  assert.equal(gate({ document: doc({ version: 1 }) }).ok, false);
  assert.equal(gate({ document: doc({ status: 'CHECKED' }) }).ok, false);
  assert.equal(gate({ document: doc({ status: 'CHECKED' }), outcome: 'SUBMITTED' }).ok, true);
  assert.equal(gate({ outcome: 'SUBMITTED' }).ok, false);
  assert.equal(gate({ outcome: 'NOPE' }).ok, false);
});

test('post-approval input: returned needs a note, checked does not', () => {
  assert.equal(rules.validatePostApprovalInput({ outcome: 'RETURNED', note: '' }).ok, false);
  assert.equal(rules.validatePostApprovalInput({ outcome: 'RETURNED', note: 'Budget table is missing' }).ok, true);
  assert.equal(rules.validatePostApprovalInput({ outcome: 'CHECKED' }).ok, true);
  assert.equal(rules.validatePostApprovalInput({ outcome: 'CHECKED', note: 'x'.repeat(2001) }).ok, false);
  assert.equal(rules.validatePostApprovalInput({ outcome: 'SUBMITTED', note: 'ignored' }).note, '');
});

test('currentVersionOf and summarize', () => {
  const docs = [{ kind: 'WORK_PLAN', version: 1 }, { kind: 'WORK_PLAN', version: 3 }, { kind: 'ACTION_SHEET', version: 2 }];
  assert.equal(rules.currentVersionOf(docs, 'WORK_PLAN'), 3);
  assert.equal(rules.currentVersionOf(docs, 'NONE'), 0);
  assert.deepEqual(rules.summarize({ revisions: [{ state: 'SUBMITTED' }, { state: 'CHECKED' }], current: [{ status: 'RETURNED' }, { status: 'SUBMITTED' }] }), { pending: 2, returned: 1, checked: 1 });
});
