// Renders the Technical Reviewer Non-Disclosure Undertaking as a .docx, pre-filled per review seat. Pure JavaScript (docx), no browser.
const {
  Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell, WidthType, AlignmentType, HeadingLevel, BorderStyle,
} = require('docx');
const { DOCX_MIME } = require('./actionSheetDocx');

const CLAUSES = Object.freeze([
  'I will keep the proposal, all of its revisions, and my evaluation strictly confidential.',
  'I will follow the double-blind review protocol: I will not attempt to identify the research team, and I will not disclose my own identity to them.',
  'I will not copy, distribute, or retain the review materials beyond the period of the review.',
  'I will use the review materials only for this technical review and for no other purpose.',
  'This undertaking continues to bind me after the review has ended.',
]);

// A4 with 1-inch margins: 11906 - 2 * 1440 = 9026 twips of content width.
const CONTENT_WIDTH = 9026;
const SIZE = 22;
const border = { style: BorderStyle.SINGLE, size: 4, color: '000000' };
const BORDERS = { top: border, bottom: border, left: border, right: border, insideHorizontal: border, insideVertical: border };

const text = (value) => (typeof value === 'string' ? value : value == null ? '' : String(value));
const run = (value, options = {}) => new TextRun({ text: text(value), size: SIZE, font: 'Arial', ...options });
const para = (value, options = {}, runOptions = {}) => new Paragraph({ children: [run(value, runOptions)], ...options });

const cell = (children, width) => new TableCell({
  children, width: { size: width, type: WidthType.DXA }, margins: { top: 60, bottom: 60, left: 100, right: 100 },
});

const fieldTable = ({ code, title, reviewerName, date }) => {
  const labelWidth = Math.round(CONTENT_WIDTH * 0.28);
  const row = (label, value) => new TableRow({
    children: [cell([para(label, {}, { bold: true })], labelWidth), cell([para(value)], CONTENT_WIDTH - labelWidth)],
  });
  return new Table({
    width: { size: CONTENT_WIDTH, type: WidthType.DXA }, columnWidths: [labelWidth, CONTENT_WIDTH - labelWidth], borders: BORDERS,
    rows: [row('Proposal code', code), row('Proposal title', title), row('Reviewer', reviewerName), row('Date', date)],
  });
};

const signatureBlock = () => {
  const half = Math.round(CONTENT_WIDTH / 2);
  const none = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' };
  const noBorders = { top: none, bottom: none, left: none, right: none, insideHorizontal: none, insideVertical: none };
  const line = { top: { style: BorderStyle.SINGLE, size: 4, color: '000000' } };
  const slot = (label) => new TableCell({
    children: [para(label, { spacing: { before: 60 } }, { size: 18 })],
    width: { size: half, type: WidthType.DXA }, borders: { ...line, bottom: none, left: none, right: none },
    margins: { top: 40, bottom: 40, left: 100, right: 300 },
  });
  const blank = () => new TableCell({
    children: [para('', { spacing: { before: 600 } })], width: { size: half, type: WidthType.DXA }, borders: { top: none, bottom: none, left: none, right: none },
  });
  return new Table({
    width: { size: CONTENT_WIDTH, type: WidthType.DXA }, columnWidths: [half, CONTENT_WIDTH - half], borders: noBorders,
    rows: [
      new TableRow({ children: [blank(), blank()] }),
      new TableRow({ children: [slot('Reviewer signature over printed name'), slot('Date signed')] }),
    ],
  });
};

/** @returns {Promise<Buffer>} the .docx bytes. `date` is a preformatted string. */
const render = async ({ code, title, reviewerName, date } = {}) => {
  const centered = { alignment: AlignmentType.CENTER };
  const children = [
    para('Western Mindanao State University', centered, { bold: true, size: 26 }),
    para('Research Development and Evaluation Center', centered),
    para('Research Project Development Unit', { ...centered, spacing: { after: 240 } }),
    new Paragraph({
      heading: HeadingLevel.HEADING_1, alignment: AlignmentType.CENTER, spacing: { after: 240 },
      children: [run('Technical Reviewer Non-Disclosure Undertaking', { bold: true, size: 28, color: '000000' })],
    }),
    fieldTable({ code, title, reviewerName, date }),
    para('I, the undersigned technical reviewer, undertake the following in respect of the proposal identified above:', { spacing: { before: 240, after: 120 } }),
    ...CLAUSES.map((clause, index) => para(`${index + 1}. ${clause}`, { spacing: { after: 100 }, indent: { left: 360, hanging: 360 } })),
    new Paragraph({ children: [], spacing: { after: 240 } }),
    signatureBlock(),
    para('Form code pending QMSO registration', { alignment: AlignmentType.RIGHT, spacing: { before: 480 } }, { size: 16, italics: true }),
  ];
  const doc = new Document({
    creator: 'WMSU Research Project Development Unit',
    title: 'Technical Reviewer Non-Disclosure Undertaking',
    styles: { default: { document: { run: { size: SIZE, font: 'Arial' } } } },
    sections: [{
      properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 1440, bottom: 1440, left: 1440, right: 1440 } } },
      children,
    }],
  });
  return Packer.toBuffer(doc);
};

const fileNameFor = (code) => `NDA-${code}.docx`;

module.exports = { render, fileNameFor, DOCX_MIME, CLAUSES };
