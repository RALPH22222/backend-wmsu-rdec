const { test } = require('node:test');
const assert = require('node:assert/strict');
const { render, ACTION_SHEET_ROWS, DOCX_MIME, manilaDate } = require('../src/services/actionSheetDocx');
const rules = require('../src/services/pipelineRules');

test('render returns a non-trivial docx (zip) buffer', async () => {
  const points = Object.fromEntries(rules.ASSESSMENT_POINTS.map((p) => [p.id, p.id === 'objectives' ? 'Evaluator A (p. 2): Tighten objective 3' : '']));
  const buffer = await render({ title: 'Mangrove Carbon Stock Mapping', principalInvestigator: 'Juan Dela Cruz', date: '2026-10-15', round: 1, points, otherComments: 'Evaluator A: Solid.' });
  assert.ok(Buffer.isBuffer(buffer));
  assert.equal(buffer.subarray(0, 2).toString('latin1'), 'PK');
  assert.ok(buffer.length > 3000);
});

test('render tolerates empty points and comments', async () => {
  const buffer = await render({ title: 'T', principalInvestigator: 'P', date: '2026-10-15', round: 2, points: {}, otherComments: '' });
  assert.equal(buffer.subarray(0, 2).toString('latin1'), 'PK');
});

test('ACTION_SHEET_ROWS follows ASSESSMENT_POINTS order with the FR-007.00 numbering', () => {
  assert.deepEqual(ACTION_SHEET_ROWS.map((row) => row.id), rules.ASSESSMENT_POINTS.map((p) => p.id));
  assert.equal(ACTION_SHEET_ROWS[0].label, '1.1 Title/Objectives');
  assert.equal(ACTION_SHEET_ROWS.find((row) => row.id === 'sample_size').label, '1.5 Sample plan');
  assert.equal(ACTION_SHEET_ROWS.at(-1).label, '4.2 REOC Clearance');
  assert.equal(DOCX_MIME, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
});

test('manilaDate returns the Asia/Manila calendar date, not the UTC one', () => {
  assert.equal(manilaDate(new Date('2026-10-15T17:30:00Z')), '2026-10-16');
  assert.equal(manilaDate(new Date('2026-10-15T15:30:00Z')), '2026-10-15');
});

// Reads word/document.xml out of the .docx zip (local file headers; deflate or stored), no dependencies.
const documentXml = (buffer) => {
  const zlib = require('node:zlib');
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

test('render prints the review round under the form code', async () => {
  const xml = documentXml(await render({ title: 'T', principalInvestigator: 'P', date: '2026-10-15', round: 2, points: {}, otherComments: '' }));
  assert.match(xml, /WMSU-RPDU-FR-007\.00/);
  assert.match(xml, />Round 2</);
});
