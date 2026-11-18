const { test } = require('node:test');
const assert = require('node:assert/strict');
const log = require('../src/services/revisionLog');
const { render } = require('../src/services/revisionLogDocx');

const proposal = { id: 'abcdef12-0000-4000-8000-000000000000', submitted_at: '2026-09-01T02:00:00Z', detailed_file_url: 'https://x/a.pdf' };
const names = { u1: 'A. Cruz', u2: 'B. Reyes' };
const system = () => log.buildSystemEntries({
  proposal,
  versions: [{ id: 'v1', version_number: 2, stage: 'AIHR', file_url: 'https://x/v.pdf', submitted_at: '2026-09-20T02:00:00Z' }],
  revisions: [
    { id: 'r1', revision_number: 1, revised_file_url: 'https://x/r.pdf', action_sheet_file_url: null, revision_history_file_url: 'https://x/h.pdf', proponent_notes: 'Done', submitted_at: '2026-10-01T02:00:00Z', checked_by: 'u1', checked_at: '2026-10-02T02:00:00Z', check_note: 'ok', returned_at: null },
    { id: 'r2', revision_number: 2, submitted_at: '2026-10-10T02:00:00Z', returned_at: '2026-10-11T02:00:00Z', returned_by: 'u2', return_items: ['Action Sheet'], return_note: 'missing', corrected_at: null },
  ],
  postDocs: [
    { id: 'p1', kind: 'WORK_PLAN', version: 2, file_url: 'https://x/w.pdf', uploaded_by: 'u1', uploaded_at: '2026-11-01T02:00:00Z', status: 'CHECKED', checked_by: 'u2', checked_at: '2026-11-02T02:00:00Z' },
    { id: 'p2', kind: 'TECHNICAL_CERTIFICATE', version: 1, file_url: 'https://x/c.pdf', uploaded_by: 'u1', uploaded_at: '2026-11-03T02:00:00Z', status: 'SUBMITTED' },
  ],
  summaries: [{ round: 1, outcome: 'REVISION_REQUESTED', published_at: '2026-09-25T02:00:00Z' }, { round: 2, outcome: 'APPROVED', published_at: null }],
  names,
});

test('system entries carry stable refKeys and derived details', () => {
  const entries = system();
  assert.deepEqual(entries.map((e) => e.refKey), ['submission', 'manuscript:v1', 'revision:r1', 'revision:r2', 'post-approval:p1', 'post-approval:p2', 'outcome:1']);
  const r1 = entries.find((e) => e.refKey === 'revision:r1');
  assert.ok(r1.details.some((d) => d.startsWith('Cross-checked by A. Cruz')));
  assert.equal(r1.files.length, 2);
  assert.ok(entries.find((e) => e.refKey === 'revision:r2').details.some((d) => d.startsWith('Returned for correction: Action Sheet')));
  assert.equal(entries.find((e) => e.refKey === 'outcome:1').title, 'Round 1 outcome: Revision requested');
  assert.equal(entries.find((e) => e.refKey === 'post-approval:p1').defaultLabel, 'Work Plan v2');
  assert.equal(entries.find((e) => e.refKey === 'post-approval:p2').defaultLabel, 'Technical Certificate v1');
});

test('mergeLog sorts oldest first, applies stored remarks and labels, and adds manual entries', () => {
  const stored = [
    { id: 's1', ref_key: 'revision:r1', version_label: 'v1.1', remarks: 'Hard copy ok', created_by: 'u1', updated_by: 'u2', created_at: '2026-10-03T00:00:00Z', updated_at: '2026-10-04T00:00:00Z' },
    { id: 'm1', ref_key: null, version_label: 'Office', entry_date: '2026-09-05', remarks: 'Hard copy received', created_by: 'u1', created_at: '2026-09-05T08:00:00Z' },
  ];
  const merged = log.mergeLog({ systemEntries: system(), stored, names });
  assert.deepEqual(merged.map((e) => e.key), ['submission', 'manual:m1', 'manuscript:v1', 'outcome:1', 'revision:r1', 'revision:r2', 'post-approval:p1', 'post-approval:p2']);
  const r1 = merged.find((e) => e.key === 'revision:r1');
  assert.equal(r1.versionLabel, 'v1.1');
  assert.equal(r1.remarks, 'Hard copy ok');
  assert.equal(r1.remarksBy, 'B. Reyes');
  assert.equal(r1.entryId, 's1');
  assert.deepEqual(r1.editable, { remarks: true, versionLabel: true, date: false, deletable: false });
  const manual = merged.find((e) => e.kind === 'MANUAL');
  assert.equal(manual.refKey, null);
  assert.equal(manual.editable.deletable, true);
  assert.equal(merged.find((e) => e.key === 'submission').remarks, '');
});

test('validateCreateInput: manual entries need a past date and remarks', () => {
  const opts = { validRefKeys: new Set(['submission']), today: '2026-11-17' };
  assert.equal(log.validateCreateInput({ entryDate: '2026-11-18', remarks: 'abc' }, opts).ok, false);
  assert.equal(log.validateCreateInput({ entryDate: '2026-02-30', remarks: 'abc' }, opts).ok, false);
  assert.equal(log.validateCreateInput({ entryDate: '2026-11-01', remarks: 'ab' }, opts).ok, false);
  assert.equal(log.validateCreateInput({ entryDate: '2026-11-01', remarks: 'x'.repeat(2001) }, opts).ok, false);
  assert.equal(log.validateCreateInput({ entryDate: '2026-11-01', remarks: 'a'.repeat(3), versionLabel: 'v'.repeat(41) }, opts).ok, false);
  const ok = log.validateCreateInput({ entryDate: '2026-11-17', remarks: '  Received  ', versionLabel: ' v2 ' }, opts);
  assert.deepEqual(ok.value, { mode: 'manual', entryDate: '2026-11-17', remarks: 'Received', versionLabel: 'v2' });
});

test('validateCreateInput: remarks on a system entry need a known refKey and may be empty', () => {
  const opts = { validRefKeys: new Set(['submission']), today: '2026-11-17' };
  assert.equal(log.validateCreateInput({ refKey: 'revision:nope', remarks: 'x' }, opts).ok, false);
  const ok = log.validateCreateInput({ refKey: 'submission', remarks: '' }, opts);
  assert.equal(ok.ok, true);
  assert.equal(ok.value.mode, 'remark');
});

test('validateUpdateInput guards dates and short manual remarks', () => {
  const manual = { id: 'm', ref_key: null };
  const system = { id: 's', ref_key: 'submission' };
  assert.equal(log.validateUpdateInput({ remarks: 'ab' }, manual).ok, false);
  assert.equal(log.validateUpdateInput({ remarks: '' }, system).ok, true);
  assert.equal(log.validateUpdateInput({ entryDate: '2026-11-01' }, system).ok, false);
  assert.equal(log.validateUpdateInput({}, manual).ok, false);
  assert.deepEqual(log.validateUpdateInput({ versionLabel: '  ' }, system).value, { version_label: null });
});

test('export renders a non-empty docx and tolerates an empty log', async () => {
  const entries = log.mergeLog({ systemEntries: system(), stored: [], names });
  const buffer = await render({ code: 'TR-2026-ABCDEF', title: 'Smart Flood Monitoring', entries, date: '2026-11-17' });
  assert.ok(Buffer.isBuffer(buffer) && buffer.length > 1000);
  assert.equal(buffer.subarray(0, 2).toString('latin1'), 'PK');
  const empty = await render({ code: 'TR-2026-ABCDEF', title: 'T', entries: [], date: '2026-11-17' });
  assert.equal(empty.subarray(0, 2).toString('latin1'), 'PK');
});
