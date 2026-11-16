// Renders the RPDU-internal Revision History as a .docx modelled on WMSU-RPDU-FR-009.01 (Version No. | Date | Remarks). Pure JavaScript (docx).
const {
  Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell, WidthType, AlignmentType, BorderStyle,
} = require('docx');
const { DOCX_MIME } = require('./actionSheetDocx');

const CONTENT_WIDTH = 9026; // A4, 1-inch margins
const SIZE = 22;
const border = { style: BorderStyle.SINGLE, size: 4, color: '000000' };
const BORDERS = { top: border, bottom: border, left: border, right: border, insideHorizontal: border, insideVertical: border };
const COLUMNS = [1500, 1700, CONTENT_WIDTH - 3200];

const text = (value) => (typeof value === 'string' ? value : value == null ? '' : String(value));
const run = (value, options = {}) => new TextRun({ text: text(value), size: SIZE, font: 'Arial', ...options });
const para = (value, options = {}, runOptions = {}) => new Paragraph({ children: [run(value, runOptions)], ...options });
const cell = (children, width, extra = {}) => new TableCell({ children, width: { size: width, type: WidthType.DXA }, margins: { top: 60, bottom: 60, left: 100, right: 100 }, ...extra });

const dateText = (iso) => {
  if (!iso) return '';
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(iso) ? new Date(`${iso}T00:00:00Z`) : new Date(iso);
  return Number.isFinite(parsed.getTime()) ? new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: '2-digit', month: 'short', year: 'numeric' }).format(parsed) : '';
};

const remarksCell = (entry) => {
  const children = [para(entry.title, {}, { bold: true })];
  for (const line of entry.details || []) children.push(para(line, { spacing: { before: 40 } }, { size: 20 }));
  if (entry.remarks) {
    String(entry.remarks).split(/\r?\n/).forEach((line, index) => {
      children.push(para(index === 0 ? `RPDU remarks: ${line}` : line, { spacing: { before: index === 0 ? 80 : 20 } }, { italics: true }));
    });
  }
  return cell(children, COLUMNS[2]);
};

/** @returns {Promise<Buffer>} `entries` oldest first; `date` is a preformatted generated-on string. */
const render = async ({ code, title, entries = [], date } = {}) => {
  const header = new TableRow({
    tableHeader: true,
    children: ['Version No.', 'Date', 'Remarks'].map((label, index) => cell([para(label, { alignment: AlignmentType.CENTER }, { bold: true })], COLUMNS[index], { shading: { fill: 'E7E6E6' } })),
  });
  const body = entries.length
    ? entries.map((entry) => new TableRow({ children: [cell([para(entry.versionLabel || '')], COLUMNS[0]), cell([para(dateText(entry.date))], COLUMNS[1]), remarksCell(entry)] }))
    : [new TableRow({ children: [cell([para('')], COLUMNS[0]), cell([para('')], COLUMNS[1]), cell([para('No entries yet.')], COLUMNS[2])] })];
  const doc = new Document({
    creator: 'WMSU Research Project Development Unit',
    title: 'Revision History (internal)',
    styles: { default: { document: { run: { size: SIZE, font: 'Arial' } } } },
    sections: [{
      properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 1440, bottom: 1440, left: 1440, right: 1440 } } },
      children: [
        para('WMSU-RPDU-FR-009.01 · RPDU internal copy', { alignment: AlignmentType.RIGHT }, { size: 18 }),
        para('Western Mindanao State University', { alignment: AlignmentType.CENTER }, { bold: true, size: 26 }),
        para('Research Project Development Unit', { alignment: AlignmentType.CENTER, spacing: { after: 200 } }),
        para('Revision History (internal)', { alignment: AlignmentType.CENTER, spacing: { after: 200 } }, { bold: true, size: 28 }),
        para(`Project Title: ${text(title)}`, { spacing: { after: 60 } }),
        para(`Proposal code: ${text(code)}`, { spacing: { after: 60 } }),
        para(`Generated: ${text(date)}`, { spacing: { after: 200 } }),
        new Table({ width: { size: CONTENT_WIDTH, type: WidthType.DXA }, columnWidths: COLUMNS, borders: BORDERS, rows: [header, ...body] }),
        para('Internal to RPDU. Not for release to the proponent.', { spacing: { before: 240 } }, { size: 16, italics: true }),
      ],
    }],
  });
  return Packer.toBuffer(doc);
};

const fileNameFor = (code) => `Revision-History-internal-${code || 'proposal'}.docx`;

module.exports = { render, fileNameFor, DOCX_MIME };
