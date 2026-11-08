const { test } = require('node:test');
const assert = require('node:assert/strict');
const { render, fileNameFor, DOCX_MIME } = require('../src/services/roundSummaryDocx');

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

const input = {
  code: 'TR-2026-CF1090',
  title: 'Smart Flood Monitoring',
  round: 2,
  outcome: 'REVISION_REQUESTED',
  recommendations: [
    { blindLabel: 'Evaluator A', recommendation: 'APPROVAL' },
    { blindLabel: 'Evaluator B', recommendation: 'MAJOR_MODIFICATIONS' },
    { blindLabel: 'Evaluator C', recommendation: 'MINOR_MODIFICATIONS' },
  ],
  points: { sampling_design: 'Justify the stratified sampling frame.' },
  remarks: 'Sound design overall; tighten the sampling section.',
  coverNote: 'Please address the sampling plan.',
  publishedBy: 'Rhea Po',
  date: 'November 08, 2026',
};

test('render returns a docx (zip) buffer', async () => {
  const buffer = await render(input);
  assert.ok(Buffer.isBuffer(buffer));
  assert.equal(buffer.subarray(0, 2).toString('latin1'), 'PK');
});

test('render prints the header, fields, recommendations, points, remarks, cover note, publisher and footer', async () => {
  const xml = documentXml(await render(input));
  for (const expected of [
    'Western Mindanao State University',
    'Research Development and Evaluation Center',
    'Research Project Development Unit',
    'Technical Review Evaluation Summary',
    'TR-2026-CF1090',
    'Smart Flood Monitoring',
    'Revision Requested',
    'Evaluator A',
    'Evaluator B',
    'Evaluator C',
    'Major Modifications',
    '1.4 Sampling design',
    'Justify the stratified sampling frame.',
    '—',
    'Overall remarks',
    'Sound design overall; tighten the sampling section.',
    'Note to the proponent',
    'Please address the sampling plan.',
    'Rhea Po',
    'November 08, 2026',
    'Form code pending QMSO registration',
  ]) assert.ok(xml.includes(expected), `missing: ${expected}`);
  assert.ok(!xml.includes('Evaluator Evaluator'), 'blind labels are printed as given');
  assert.equal(xml.split('Evaluator B').length - 1, 1, 'Evaluator B appears exactly once');
});

test('fileNameFor and DOCX_MIME', () => {
  assert.equal(fileNameFor('TR-2026-CF1090', 2), 'Evaluation-Summary-TR-2026-CF1090-Round-2.docx');
  assert.equal(DOCX_MIME, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
});
