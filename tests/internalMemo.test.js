const { test } = require('node:test');
const assert = require('node:assert/strict');
const { inflateRawSync } = require('node:zlib');
const { INTERNAL_MEMO_TEMPLATES, generateInternalMemo, renderInternalMemoDocx, DOCX_MIME } = require('../src/services/internalMemo');

const payload = (templateId = 'agency-in-house-review') => ({
  templateId,
  project: { title: 'Mangrove Research', proponentName: 'Research Proponent', department: 'Science', proposedBudget: '125000.50' },
  fields: {
    memoNumber: 'RPDU-2026-001', dateIssued: '2026-10-21', to: 'Approving Office', through: 'Routing Office',
    from: 'Requesting Office', signatoryName: 'Authorized Signatory', signatoryTitle: 'Unit Head',
    eventDate: '2026-11-02', eventTime: '13:30', venue: 'University Conference Room',
    implementationStart: '2027-01-01', implementationEnd: '2027-12-31', designation: 'Project Leader', additionalNotes: 'Please review the requested arrangements.',
  },
});

test('catalog covers exactly the four process steps without official form codes or assigned names', () => {
  assert.deepEqual(INTERNAL_MEMO_TEMPLATES.map(({ step }) => step), ['4.1', '8.1', '10.1', '11.1']);
  assert.ok(INTERNAL_MEMO_TEMPLATES.every(({ requiredFields }) => requiredFields.includes('memoNumber') && requiredFields.includes('signatoryName')));
  assert.doesNotMatch(JSON.stringify(INTERNAL_MEMO_TEMPLATES), /WMSU-RPDU-FR/);
});

test('AIHR request contains project, routing and schedule data in a complete printable HTML document', () => {
  const memo = generateInternalMemo(payload());
  assert.match(memo.html, /^<!doctype html>/);
  assert.match(memo.html, /@page\{size:A4/);
  assert.match(memo.html, /Agency In-House Review/);
  assert.match(memo.html, /Mangrove Research/);
  assert.match(memo.html, /Research Proponent/);
  assert.match(memo.html, /Routing Office/);
  assert.match(memo.html, /November 2, 2026 at 1:30 PM/);
  assert.match(memo.html, /University Conference Room/);
  assert.equal(memo.fileName, 'internal-memo-4-1-RPDU-2026-001.docx');
});

test('budget approval requests allocation, implementation schedule and Annual Financial Plan inclusion', () => {
  const input = payload('budget-implementation-approval');
  delete input.fields.implementationStart;
  delete input.fields.implementationEnd;
  input.project.implementationStart = '2027-02-01';
  input.project.implementationEnd = '2027-09-30';
  const memo = generateInternalMemo(input);
  assert.match(memo.html, /Annual Financial Plan for Research Projects/);
  assert.match(memo.html, /125,000\.50/);
  assert.match(memo.html, /February 1, 2027 to September 30, 2027/);
  assert.doesNotMatch(memo.html, /approved budget/i);
});

test('inception request asks for issuance of a special order', () => {
  const memo = generateInternalMemo(payload('inception-special-order'));
  assert.match(memo.html, /issuance of a special order/);
  assert.match(memo.html, /inception meeting/);
});

test('designation request uses real designation and available budget line items', () => {
  const input = payload('designation-line-item-budget');
  input.project.approvedBudget = '6000';
  input.project.budgetLineItems = [{ category: 'MOOE', description: 'Research supplies', amount: '6000' }];
  const memo = generateInternalMemo(input);
  assert.match(memo.html, /designation of Research Proponent as Project Leader/);
  assert.match(memo.html, /approval of the line-item budget/);
  assert.match(memo.html, /6,000\.00/);
  assert.match(memo.html, /MOOE/);
  assert.match(memo.html, /Research supplies/);
  assert.doesNotMatch(memo.html, /125,000/);
});

test('pending allocated total is used for a budget approval request ahead of the original proposal amount', () => {
  const input = payload('budget-implementation-approval');
  input.project.requestedBudget = '72000.00';
  input.project.approvedBudget = '60000.00';
  const memo = generateInternalMemo(input);
  assert.match(memo.html, /72,000\.00/);
  assert.doesNotMatch(memo.html, /125,000|60,000/);
});

test('escapes every user-controlled HTML value and prevents unsafe filenames', () => {
  const input = payload();
  input.project.title = '<img src=x onerror=alert(1)>';
  input.fields.to = '<script>alert(1)</script>';
  input.fields.additionalNotes = 'A & B\nSecond line';
  input.fields.memoNumber = '../../memo?<x>';
  const memo = generateInternalMemo(input);
  assert.doesNotMatch(memo.html, /<script>|<img /);
  assert.match(memo.html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(memo.html, /A &amp; B\nSecond line/);
  assert.doesNotMatch(memo.fileName, /[/?<>]/);
  assert.equal(memo.document.details[0][1], input.project.title);
});

test('rejects unsupported templates, missing required data and malformed inputs', () => {
  assert.throws(() => generateInternalMemo(null), /must be an object/);
  assert.throws(() => generateInternalMemo({ ...payload(), templateId: 'unknown' }), /supported internal memo/);
  for (const field of ['to', 'memoNumber', 'signatoryName', 'eventDate', 'venue']) {
    const input = payload();
    input.fields[field] = '';
    assert.throws(() => generateInternalMemo(input), new RegExp(`${field} is required`));
  }
  const input = payload();
  input.project.proponentName = { name: 'P' };
  assert.throws(() => generateInternalMemo(input), /Proponent name must be text/);
  input.project.proponentName = 'P\u0000';
  assert.throws(() => generateInternalMemo(input), /invalid characters/);
});

test('validates real calendar dates, clock times and chronological ranges', () => {
  for (const date of ['2026-02-29', '2026-11-31', '2026-13-02', '11/02/2026', '2026-11-02T00:00:00Z']) {
    const input = payload();
    input.fields.eventDate = date;
    assert.throws(() => generateInternalMemo(input), /eventDate must/);
  }
  for (const time of ['24:00', '13:60', '1:00 PM']) {
    const input = payload();
    input.fields.eventTime = time;
    assert.throws(() => generateInternalMemo(input), /eventTime must/);
  }
  const input = payload();
  input.fields.eventDate = '2026-10-20';
  assert.throws(() => generateInternalMemo(input), /cannot precede the memo/);
  const budget = payload('budget-implementation-approval');
  budget.fields.implementationEnd = '2026-12-31';
  assert.throws(() => generateInternalMemo(budget), /end cannot precede/);
});

test('rejects missing, zero, negative, non-finite or imprecise budget amounts', () => {
  for (const value of [undefined, null, 0, -1, Infinity, NaN, true, '0xFF', '1e5', '3.14159', '1,000', '99999999999999999']) {
    const input = payload('budget-implementation-approval');
    input.project.proposedBudget = value;
    assert.throws(() => generateInternalMemo(input), /Project budget must/);
  }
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
    if (name === 'word/document.xml') return (method === 8 ? inflateRawSync(data) : data).toString('utf8');
    offset = start + size;
  }
  throw new Error('word/document.xml not found');
};

test('DOCX renders the same structured routing, content, budget and signatory as HTML', async () => {
  const input = payload('designation-line-item-budget');
  input.project.title = 'Fish & Coastal <Research>';
  const memo = generateInternalMemo(input);
  const buffer = await renderInternalMemoDocx(memo);
  assert.ok(Buffer.isBuffer(buffer));
  assert.equal(buffer.subarray(0, 2).toString('latin1'), 'PK');
  assert.equal(DOCX_MIME, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  const xml = documentXml(buffer);
  assert.match(xml, /Fish &amp; Coastal &lt;Research&gt;/);
  assert.match(xml, /RPDU-2026-001/);
  assert.match(xml, /Routing Office/);
  assert.match(xml, /125,000\.50/);
  assert.match(xml, /Project Leader/);
  assert.match(xml, /Authorized Signatory/);
  assert.match(xml, /Please review the requested arrangements\./);
});
