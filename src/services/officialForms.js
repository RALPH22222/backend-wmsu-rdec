const JSZip = require('jszip');

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const OFFICIAL_FORM_KEYS = new Set([
  'proposal-assessment-institutional.docx',
  'proposal-assessment-outsource.docx',
  'revision-history-fr-009-01.docx',
]);
const fail = (status, message) => Object.assign(new Error(message), { status });

const downloadOfficialForm = async (db, key, label) => {
  if (!OFFICIAL_FORM_KEYS.has(key)) throw fail(400, 'Unknown official form.');
  const { data, error } = await db.storage.from('rpdu-official-forms').download(key);
  if (error || !data) {
    if (!error || Number(error.statusCode || error.status) === 404 || error.error === 'not_found' || /not found|does not exist/i.test(error.message || '')) {
      throw fail(409, `The official ${label} is unavailable. Contact RPDU to have it uploaded.`);
    }
    throw fail(503, 'Unable to download the official form. Try again later.');
  }
  if (!data.size || data.size > 15 * 1024 * 1024) throw fail(409, `The official ${label} must be a nonempty DOCX file of at most 15 MB.`);
  const buffer = Buffer.from(await data.arrayBuffer());
  if (buffer.subarray(0, 4).compare(Buffer.from([0x50, 0x4b, 0x03, 0x04])) !== 0) {
    throw fail(409, `The official ${label} is not a valid DOCX file. Ask RPDU to replace it.`);
  }
  try {
    const zip = await JSZip.loadAsync(buffer);
    if (!zip.file('[Content_Types].xml') || !zip.file('word/document.xml')) throw new Error('Missing DOCX entries');
  } catch {
    throw fail(409, `The official ${label} is not a valid DOCX file. Ask RPDU to replace it.`);
  }
  return buffer;
};

module.exports = { DOCX_MIME, downloadOfficialForm };
