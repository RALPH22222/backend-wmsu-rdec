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

const checks = require('../src/services/documentChecks');

test('TECHNICAL_CERTIFICATE undo is blocked once forwarded to REO or a Line-Item Budget exists', () => {
  const cert = { id: 'c1', kind: 'TECHNICAL_CERTIFICATE', version: 1, status: 'CHECKED' };
  assert.equal(rules.canCheckPostApproval({ status: 'APPROVED', document: cert, currentVersion: 1, outcome: 'SUBMITTED' }).ok, true);
  assert.equal(rules.canCheckPostApproval({ status: 'FORWARDED_TO_REO', document: cert, currentVersion: 1, outcome: 'SUBMITTED' }).ok, false);
  assert.equal(rules.canCheckPostApproval({ status: 'APPROVED', document: cert, currentVersion: 1, outcome: 'SUBMITTED', hasBudget: true }).ok, false);
});

const stubDb = (state) => ({
  from(table) {
    const query = {
      _filters: {},
      _op: 'select',
      _patch: null,
      select() { return query; },
      order() { return Promise.resolve({ data: table === 'proposal_revisions' ? [] : table === 'post_approval_documents' ? state.docs : [], error: null }); },
      limit() { return Promise.resolve({ data: table === 'budget_allocations' && state.hasBudget ? [{ id: 'b1' }] : [], error: null }); },
      in() { return Promise.resolve({ data: [{ id: 'staff-1', first_name: 'Ana', last_name: 'Cruz' }], error: null }); },
      eq(col, val) { query._filters[col] = val; return query; },
      maybeSingle() {
        if (table === 'detailed_proposals') return Promise.resolve({ data: state.proposal, error: null });
        if (table === 'official_letters') return Promise.resolve({ data: state.legacyLetter || null, error: null });
        return Promise.resolve({ data: null, error: null });
      },
      update(patch) {
        query._op = 'update';
        query._patch = patch;
        return {
          eq(col, val) {
            query._filters[col] = val;
            return this;
          },
          select() {
            if (table === 'technical_clearances') {
              state.clearance = { ...(state.clearance || {}), ...query._patch };
              return Promise.resolve({ data: [{ id: 'tc-1' }], error: null });
            }
            const target = state.docs.find((d) => d.id === query._filters.id
              && (!query._filters.status || d.status === query._filters.status));
            if (!target) return Promise.resolve({ data: [], error: null });
            Object.assign(target, query._patch);
            return Promise.resolve({ data: [{ id: target.id }], error: null });
          },
        };
      },
      upsert(row) {
        if (table === 'technical_clearances' && state.failClearance) {
          return { select: () => Promise.resolve({ data: null, error: { message: 'clearance down' } }) };
        }
        if (table === 'technical_clearances') state.clearance = row;
        return { select: () => Promise.resolve({ data: [{ id: 'tc-1' }], error: null }) };
      },
      delete() {
        return {
          eq() { return this; },
          select() {
            state.clearance = null;
            return Promise.resolve({ data: [{ id: 'tc-1' }], error: null });
          },
        };
      },
      insert(row) {
        if (table === 'detailed_proposal_status_history') state.history.push(row);
        return { select: () => ({ single: () => Promise.resolve({ data: { id: 'h-1' }, error: null }) }) };
      },
    };
    return query;
  },
});

test('approving an uploaded TECHNICAL_CERTIFICATE records technical_clearances, return leaves it empty, undo removes it', async () => {
  const state = {
    proposal: { id: 'dp-1', concept_proposal_id: 'cp-1', proponent_id: 'p-1', status: 'APPROVED', current_round: 1, detailed_file_url: 'https://x/m.pdf' },
    docs: [{ id: 'doc-1', detailed_proposal_id: 'dp-1', kind: 'TECHNICAL_CERTIFICATE', version: 1, file_url: 'https://x/cert-v1.pdf', uploaded_by: 'p-1', uploaded_at: '2026-11-18T00:00:00Z', status: 'SUBMITTED', checked_by: null, checked_at: null, check_note: null }],
    clearance: null,
    hasBudget: false,
    history: [],
  };
  const db = stubDb(state);

  await checks.checkPostApprovalDocument(db, { proposalId: 'dp-1', documentId: 'doc-1', actorId: 'staff-1', outcome: 'RETURNED', note: 'Missing RPDU Head signature' });
  assert.equal(state.clearance, null);
  assert.equal(state.docs[0].status, 'RETURNED');

  await checks.checkPostApprovalDocument(db, { proposalId: 'dp-1', documentId: 'doc-1', actorId: 'staff-1', outcome: 'SUBMITTED', note: '' });
  assert.equal(state.docs[0].status, 'SUBMITTED');

  const payload = await checks.checkPostApprovalDocument(db, { proposalId: 'dp-1', documentId: 'doc-1', actorId: 'staff-1', outcome: 'CHECKED', note: '' });
  assert.equal(state.docs[0].status, 'CHECKED');
  assert.equal(state.clearance.clearance_file_url, 'https://x/cert-v1.pdf');
  assert.equal(state.clearance.issued_by, 'staff-1');
  const certGroup = payload.postApproval.find((g) => g.kind === 'TECHNICAL_CERTIFICATE');
  assert.equal(certGroup.current.canUndo, true);

  await checks.checkPostApprovalDocument(db, { proposalId: 'dp-1', documentId: 'doc-1', actorId: 'staff-1', outcome: 'SUBMITTED', note: '' });
  assert.equal(state.docs[0].status, 'SUBMITTED');
  assert.equal(state.clearance, null);
});

test('clearance sync failure rolls back the post-approval document status', async () => {
  const state = {
    proposal: { id: 'dp-1', concept_proposal_id: 'cp-1', proponent_id: 'p-1', status: 'APPROVED', current_round: 1, detailed_file_url: 'https://x/m.pdf' },
    docs: [{ id: 'doc-1', detailed_proposal_id: 'dp-1', kind: 'TECHNICAL_CERTIFICATE', version: 1, file_url: 'https://x/cert-v1.pdf', uploaded_by: 'p-1', uploaded_at: '2026-11-18T00:00:00Z', status: 'SUBMITTED', checked_by: null, checked_at: null, check_note: null }],
    clearance: null,
    failClearance: true,
    hasBudget: false,
    history: [],
  };
  await assert.rejects(
    () => checks.checkPostApprovalDocument(stubDb(state), { proposalId: 'dp-1', documentId: 'doc-1', actorId: 'staff-1', outcome: 'CHECKED', note: '' }),
    /clearance down/,
  );
  assert.equal(state.docs[0].status, 'SUBMITTED');
  assert.equal(state.docs[0].checked_by, null);
});

test('undoing an approved TECHNICAL_CERTIFICATE refuses when a budget exists and restores legacy Letter Desk clearance if present', async () => {
  const doc = { id: 'doc-1', detailed_proposal_id: 'dp-1', kind: 'TECHNICAL_CERTIFICATE', version: 1, file_url: 'https://x/cert-v1.pdf', uploaded_by: 'p-1', uploaded_at: '2026-11-18T00:00:00Z', status: 'CHECKED', checked_by: 'staff-1', checked_at: '2026-11-18T01:00:00Z', check_note: null };
  const budgetState = {
    proposal: { id: 'dp-1', concept_proposal_id: 'cp-1', proponent_id: 'p-1', status: 'APPROVED', current_round: 1, detailed_file_url: 'https://x/m.pdf' },
    docs: [{ ...doc }],
    clearance: { detailed_proposal_id: 'dp-1', clearance_file_url: 'https://x/cert-v1.pdf' },
    hasBudget: true,
    history: [],
  };
  await assert.rejects(
    () => checks.checkPostApprovalDocument(stubDb(budgetState), { proposalId: 'dp-1', documentId: 'doc-1', actorId: 'staff-1', outcome: 'SUBMITTED', note: '' }),
    /Line-Item Budget/,
  );
  assert.equal(budgetState.docs[0].status, 'CHECKED');

  const legacyState = {
    proposal: { id: 'dp-1', concept_proposal_id: 'cp-1', proponent_id: 'p-1', status: 'APPROVED', current_round: 1, detailed_file_url: 'https://x/m.pdf' },
    docs: [{ ...doc }],
    clearance: { detailed_proposal_id: 'dp-1', clearance_file_url: 'https://x/cert-v1.pdf' },
    legacyLetter: { id: 'let-1', issued_by: 'head-1', issued_at: '2026-11-01T00:00:00Z' },
    hasBudget: false,
    history: [],
  };
  const payload = await checks.checkPostApprovalDocument(stubDb(legacyState), { proposalId: 'dp-1', documentId: 'doc-1', actorId: 'staff-1', outcome: 'SUBMITTED', note: '' });
  assert.equal(legacyState.docs[0].status, 'SUBMITTED');
  assert.equal(legacyState.clearance.clearance_file_url, '/rpdu/letters?issued=let-1');
  assert.equal(payload.postApproval.find((g) => g.kind === 'TECHNICAL_CERTIFICATE').current.canUndo, false);
});
