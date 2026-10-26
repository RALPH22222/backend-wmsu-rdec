const JSZip = require('jszip');
const { xml2js, js2xml } = require('xml-js');
const { downloadOfficialForm, DOCX_MIME } = require('./officialForms');

const TEMPLATE_KEY = 'revision-history-fr-009-01.docx';
const fail = (status, message) => Object.assign(new Error(message), { status });
const isRecord = (value) => value && typeof value === 'object' && !Array.isArray(value);
const elements = (node, name) => (node.elements || []).filter((child) => child.type === 'element' && (!name || child.name === name));
const descendants = (node, name) => elements(node).flatMap((child) => [
  ...(child.name === name ? [child] : []), ...descendants(child, name),
]);
const textOf = (node) => node.type === 'text' ? node.text : (node.elements || []).map(textOf).join('');
const normalized = (value) => value.toLowerCase().replace(/[^a-z]/g, '');
const clone = (value) => JSON.parse(JSON.stringify(value));
const unsupported = () => fail(409, 'The official FR-009.01 template has an unsupported layout. Contact RPDU to check the form, or upload a completed revision history manually.');

const dateInManila = (value) => {
  const date = value ? new Date(value) : new Date(NaN);
  if (!Number.isFinite(date.getTime())) throw fail(409, 'A saved submission date is missing or invalid. Ask RPDU to correct the proposal record before compiling its history.');
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
};

/** Saved dates and version numbers come only from the database. Blank notes need the proponent's review. */
const buildRevisionHistorySeed = (proposal) => {
  const revisions = [...(proposal.revisions || [])].sort((a, b) => a.revision_number - b.revision_number);
  const ids = new Set(['original']);
  const versions = new Set([0]);
  for (const revision of revisions) {
    if (typeof revision.id !== 'string' || ids.has(revision.id) || !Number.isSafeInteger(revision.revision_number) || revision.revision_number < 1 || versions.has(revision.revision_number)) {
      throw fail(409, 'Saved revision versions are incomplete or duplicated. Ask RPDU to correct the revision records.');
    }
    ids.add(revision.id);
    versions.add(revision.revision_number);
  }
  const rows = [
    { id: 'original', versionNumber: 0, date: dateInManila(proposal.submitted_at), remarks: '' },
    ...revisions.map((revision) => ({ id: revision.id, versionNumber: revision.revision_number, date: dateInManila(revision.submitted_at), remarks: revision.proponent_notes || '' })),
  ];
  return { expectedRevisionNumber: Math.max(...versions) + 1, rows };
};

const validateRevisionHistoryDraft = (proposal, input, submittedAt = null) => {
  let draft = input;
  if (typeof draft === 'string') {
    try { draft = JSON.parse(draft); } catch { throw fail(400, 'Revision history draft must be valid JSON.'); }
  }
  if (!isRecord(draft) || Object.keys(draft).some((key) => !['expectedRevisionNumber', 'remarks', 'currentRemarks'].includes(key)) || !isRecord(draft.remarks)) {
    throw fail(400, 'Provide the expected revision number, saved-version remarks, and current-version remarks.');
  }
  const seed = buildRevisionHistorySeed(proposal);
  const keys = Object.keys(draft.remarks);
  if (draft.expectedRevisionNumber !== seed.expectedRevisionNumber || keys.length !== seed.rows.length || keys.some((key) => !seed.rows.some((row) => row.id === key))) {
    throw fail(409, 'Revision history changed. Refresh the proposal and review the draft again.');
  }
  const checkedRemarks = (value) => {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > 5000 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)) {
      throw fail(400, 'Review every version and enter remarks between 1 and 5,000 characters for each row.');
    }
    return value.trim();
  };
  return [
    ...seed.rows.map((row) => ({ ...row, remarks: checkedRemarks(draft.remarks[row.id]) })),
    { id: 'current', versionNumber: seed.expectedRevisionNumber, date: submittedAt ? dateInManila(submittedAt) : 'Pending submission', remarks: checkedRemarks(draft.currentRemarks) },
  ];
};

const setCellText = (cell, value) => {
  const sourceParagraph = elements(cell, 'w:p')[0];
  const sourceRun = sourceParagraph && descendants(sourceParagraph, 'w:r')[0];
  const paragraph = sourceParagraph ? clone(sourceParagraph) : { type: 'element', name: 'w:p' };
  const run = sourceRun ? clone(sourceRun) : { type: 'element', name: 'w:r' };
  run.elements = [
    ...elements(run, 'w:rPr'),
    ...String(value).split(/\r?\n/).flatMap((line, index) => [
      ...(index ? [{ type: 'element', name: 'w:br' }] : []),
      { type: 'element', name: 'w:t', attributes: { 'xml:space': 'preserve' }, elements: [{ type: 'text', text: line }] },
    ]),
  ];
  paragraph.elements = [...elements(paragraph, 'w:pPr'), run];
  cell.elements = [...elements(cell, 'w:tcPr'), paragraph];
};

/** Fills only the official template's blank history rows; logos, headers, styles, and unrelated ZIP parts stay intact. */
const renderRevisionHistoryDocx = async (template, rows) => {
  let zip;
  let document;
  let xmlParts;
  try {
    zip = await JSZip.loadAsync(template, { checkCRC32: true });
    const parts = Object.keys(zip.files).filter((name) => /^word\/(?:document|header\d+|footer\d+)\.xml$/.test(name));
    xmlParts = await Promise.all(parts.map(async (name) => ({ name, xml: xml2js(await zip.file(name).async('string')) })));
    document = xmlParts.find((part) => part.name === 'word/document.xml')?.xml;
  } catch { throw unsupported(); }
  if (!document || !xmlParts.some((part) => textOf(part.xml).toUpperCase().replace(/\s/g, '').includes('WMSU-RPDU-FR-009.01'))) throw unsupported();

  const matches = [];
  for (const table of descendants(document, 'w:tbl')) {
    const tableRows = elements(table, 'w:tr');
    for (let index = 0; index < tableRows.length; index += 1) {
      const labels = elements(tableRows[index], 'w:tc').map((cell) => normalized(textOf(cell)));
      if (labels.length === 3 && labels.some((label) => /^version(?:no|number)?$/.test(label)) && labels.includes('date') && labels.includes('remarks')) {
        matches.push({ table, tableRows, headerIndex: index, labels });
      }
    }
  }
  if (matches.length !== 1) throw unsupported();
  const { table, tableRows, headerIndex, labels } = matches[0];
  const blankRows = tableRows.slice(headerIndex + 1);
  if (!blankRows.length || blankRows.some((row) => elements(row, 'w:tc').length !== 3 || textOf(row).trim()
    || descendants(row, 'w:tbl').length || descendants(row, 'w:drawing').length
    || elements(row, 'w:tc').some((cell) => descendants(cell, 'w:gridSpan').length || descendants(cell, 'w:vMerge').length))) throw unsupported();
  const filledRows = rows.map((row, index) => {
    const target = clone(blankRows[index] || blankRows.at(-1));
    const cells = elements(target, 'w:tc');
    labels.forEach((label, column) => setCellText(cells[column], label === 'date' ? row.date : label === 'remarks' ? row.remarks : row.versionNumber === 0 ? '0 (Original)' : row.versionNumber));
    return target;
  });
  const lastHeaderPosition = table.elements.indexOf(tableRows[headerIndex]);
  table.elements = [...table.elements.slice(0, lastHeaderPosition + 1), ...filledRows, ...blankRows.slice(rows.length)];
  zip.file('word/document.xml', js2xml(document));
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
};

const compileRevisionHistory = async (db, proposal, draft, { submittedAt = null } = {}) => {
  const rows = validateRevisionHistoryDraft(proposal, draft, submittedAt);
  const template = await downloadOfficialForm(db, TEMPLATE_KEY, 'Revision History (WMSU-RPDU-FR-009.01)');
  return renderRevisionHistoryDocx(template, rows);
};

module.exports = { buildRevisionHistorySeed, validateRevisionHistoryDraft, renderRevisionHistoryDocx, compileRevisionHistory, dateInManila, DOCX_MIME, TEMPLATE_KEY };
