const { test } = require('node:test');
const assert = require('node:assert/strict');
const { render, fileNameFor, DOCX_MIME } = require('../src/services/ndaDocx');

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

const input = { code: 'TR-2026-CF1090', title: 'Smart Flood Monitoring', reviewerName: 'Ben Lim', date: 'November 08, 2026' };

test('render returns a docx (zip) buffer', async () => {
  const buffer = await render(input);
  assert.ok(Buffer.isBuffer(buffer));
  assert.equal(buffer.subarray(0, 2).toString('latin1'), 'PK');
});

test('render prints the title, fields, clauses, signature block and footer', async () => {
  const xml = documentXml(await render(input));
  for (const expected of [
    'Western Mindanao State University',
    'Research Development and Evaluation Center',
    'Research Project Development Unit',
    'Technical Reviewer Non-Disclosure Undertaking',
    'TR-2026-CF1090',
    'Smart Flood Monitoring',
    'Ben Lim',
    'November 08, 2026',
    'double-blind',
    'Reviewer signature over printed name',
    'Date signed',
    'Form code pending QMSO registration',
  ]) assert.ok(xml.includes(expected), `missing: ${expected}`);
});

test('fileNameFor and DOCX_MIME', () => {
  assert.equal(fileNameFor('TR-2026-CF1090'), 'NDA-TR-2026-CF1090.docx');
  assert.equal(DOCX_MIME, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
});
