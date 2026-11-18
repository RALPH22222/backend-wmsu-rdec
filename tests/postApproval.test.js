const { test } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const rules = require('../src/services/postApprovalRules');
const templates = require('../src/services/postApprovalTemplates');

const row = (kind, version, status = 'SUBMITTED', extra = {}) => ({ id: `${kind}-${version}`, kind, version, file_url: `https://x/${kind}${version}`, uploaded_at: '2026-11-17T00:00:00Z', status, checked_at: null, check_note: null, ...extra });

test('upload is gated on APPROVED or FORWARDED_TO_REO', () => {
  for (const proposalStatus of ['PENDING_ASSIGNMENT', 'UNDER_REVIEW', 'AWAITING_SUMMARY', 'REVISION_REQUESTED', 'REJECTED']) {
    assert.equal(rules.canUploadKind({ proposalStatus, current: null }).ok, false, proposalStatus);
  }
  for (const proposalStatus of ['APPROVED', 'FORWARDED_TO_REO']) assert.equal(rules.canUploadKind({ proposalStatus, current: null }).ok, true, proposalStatus);
});

test('a CHECKED document is locked; SUBMITTED and RETURNED can be replaced', () => {
  const gate = (status) => rules.canUploadKind({ proposalStatus: 'APPROVED', current: row('WORK_PLAN', 1, status) });
  assert.equal(gate('SUBMITTED').ok, true);
  assert.equal(gate('RETURNED').ok, true);
  assert.equal(gate('CHECKED').ok, false);
  assert.match(gate('CHECKED').reason, /already checked/);
});

test('nextVersion is the highest version of that kind plus one', () => {
  const rows = [row('WORK_PLAN', 1, 'RETURNED'), row('WORK_PLAN', 2), row('ACTION_SHEET', 1)];
  assert.equal(rules.nextVersion(rows, 'WORK_PLAN'), 3);
  assert.equal(rules.nextVersion(rows, 'ACTION_SHEET'), 2);
  assert.equal(rules.nextVersion([], 'ACTION_SHEET'), 1);
  assert.equal(rules.currentOf(rows, 'WORK_PLAN').version, 2);
});

test('kindsInRequest handles any combination of the three post-approval files', () => {
  assert.deepEqual(rules.kindsInRequest({}), []);
  assert.deepEqual(rules.kindsInRequest(undefined), []);
  assert.deepEqual(rules.kindsInRequest({ work_plan_file: [{}] }), ['WORK_PLAN']);
  assert.deepEqual(rules.kindsInRequest({ work_plan_file: [{}], action_sheet_file: [{}] }), ['ACTION_SHEET', 'WORK_PLAN']);
  assert.deepEqual(rules.kindsInRequest({ technical_certificate_file: [{}] }), ['TECHNICAL_CERTIFICATE']);
});

test('parseTemplateKind maps only system templates; the externally issued certificate has no template', () => {
  assert.equal(rules.parseTemplateKind('action-sheet'), 'ACTION_SHEET');
  assert.equal(rules.parseTemplateKind('work-plan'), 'WORK_PLAN');
  assert.equal(rules.parseTemplateKind('technical-certificate'), null);
  assert.equal(rules.parseTemplateKind('nope'), null);
  assert.equal(rules.hasTemplateForKind('ACTION_SHEET'), true);
  assert.equal(rules.hasTemplateForKind('WORK_PLAN'), true);
  assert.equal(rules.hasTemplateForKind('TECHNICAL_CERTIFICATE'), false);
});

test('toProponentDocuments always returns three entries with current and history, and no checker identity', () => {
  const rows = [
    row('WORK_PLAN', 1, 'RETURNED', { checked_at: '2026-11-18T00:00:00Z', check_note: 'Add timeline', checked_by: 'secret-user' }),
    row('WORK_PLAN', 2),
  ];
  const result = rules.toProponentDocuments({ proposalStatus: 'APPROVED', rows });
  assert.equal(result.canUpload, true);
  assert.equal(result.documents.length, 3);
  assert.equal(result.documents[0].kind, 'ACTION_SHEET');
  assert.equal(result.documents[0].current, null);
  assert.deepEqual(result.documents[0].history, []);
  const plan = result.documents[1];
  assert.equal(plan.current.version, 2);
  assert.equal(plan.current.status, 'SUBMITTED');
  assert.equal(plan.history.length, 1);
  assert.equal(plan.history[0].status, 'RETURNED');
  assert.equal(result.documents[2].kind, 'TECHNICAL_CERTIFICATE');
  assert.equal(result.documents[2].current, null);
  assert.equal(JSON.stringify(result).includes('secret-user'), false);
});

test('canUpload and reason reflect proposal status and locked documents', () => {
  const closed = rules.toProponentDocuments({ proposalStatus: 'UNDER_REVIEW', rows: [] });
  assert.equal(closed.canUpload, false);
  assert.ok(closed.reason);
  assert.equal(closed.documents.length, 3);
  const locked = rules.toProponentDocuments({
    proposalStatus: 'FORWARDED_TO_REO',
    rows: [row('ACTION_SHEET', 1, 'CHECKED'), row('WORK_PLAN', 1, 'CHECKED'), row('TECHNICAL_CERTIFICATE', 1, 'CHECKED')],
  });
  assert.equal(locked.canUpload, false);
  const twoCheckedOnly = rules.toProponentDocuments({
    proposalStatus: 'APPROVED',
    rows: [row('ACTION_SHEET', 1, 'CHECKED'), row('WORK_PLAN', 1, 'CHECKED')],
  });
  assert.equal(twoCheckedOnly.canUpload, true);
  const partial = rules.toProponentDocuments({ proposalStatus: 'APPROVED', rows: [row('ACTION_SHEET', 1, 'CHECKED')] });
  assert.equal(partial.canUpload, true);
});

const documentXml = (buffer) => {
  let offset = 0;
  while (offset < buffer.length - 30 && buffer.readUInt32LE(offset) === 0x04034b50) {
    const method = buffer.readUInt16LE(offset + 8);
    const size = buffer.readUInt32LE(offset + 18);
    const nameLength = buffer.readUInt16LE(offset + 26);
    const extraLength = buffer.readUInt16LE(offset + 28);
    const name = buffer.subarray(offset + 30, offset + 30 + nameLength).toString('utf8');
    const start = offset + 30 + nameLength + extraLength;
    const data = buffer.subarray(start, start + size);
    if (name === 'word/document.xml') return (method === 8 ? zlib.inflateRawSync(data) : data).toString('utf8');
    offset = start + size;
  }
  throw new Error('word/document.xml not found');
};

test('the Work Plan template renders a docx with the title, form code and columns', async () => {
  const buffer = await templates.render('WORK_PLAN', { title: 'Smart Flood Monitoring' });
  assert.ok(Buffer.isBuffer(buffer) && buffer.length > 1000);
  assert.equal(buffer.subarray(0, 2).toString('latin1'), 'PK');
  const xml = documentXml(buffer);
  assert.ok(xml.includes('Smart Flood Monitoring'));
  assert.ok(xml.includes('WMSU-RPDU-FR-010.00'));
  for (const column of templates.WORK_PLAN_COLUMNS) assert.ok(xml.includes(column), column);
});

test('the Action Sheet template renders a docx with the form code', async () => {
  const buffer = await templates.render('ACTION_SHEET', { title: 'Smart Flood Monitoring' });
  assert.ok(Buffer.isBuffer(buffer) && buffer.length > 1000);
  assert.equal(buffer.subarray(0, 2).toString('latin1'), 'PK');
  const xml = documentXml(buffer);
  assert.ok(xml.includes('WMSU-RPDU-FR-007.00'));
  assert.ok(xml.includes('Smart Flood Monitoring'));
});
