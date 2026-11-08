// Renders the round's Technical Review Evaluation Summary as a .docx, published by the RPDU Head. Pure JavaScript (docx), no browser.
const {
  Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell, WidthType, AlignmentType, HeadingLevel, BorderStyle, ShadingType,
} = require('docx');
const { ACTION_SHEET_ROWS, DOCX_MIME } = require('./actionSheetDocx');

const OUTCOME_LABELS = Object.freeze({ REVISION_REQUESTED: 'Revision Requested', APPROVED: 'Approved', REJECTED: 'Rejected' });
const RECOMMENDATION_LABELS = Object.freeze({
  APPROVAL: 'Approval', MINOR_MODIFICATIONS: 'Minor Modifications', MAJOR_MODIFICATIONS: 'Major Modifications', DISAPPROVAL: 'Disapproval',
});
const BLANK = '—';

// A4 with 1-inch margins: 11906 - 2 * 1440 = 9026 twips of content width.
const CONTENT_WIDTH = 9026;
const SIZE = 20;
const border = { style: BorderStyle.SINGLE, size: 4, color: '000000' };
const BORDERS = { top: border, bottom: border, left: border, right: border, insideHorizontal: border, insideVertical: border };
const HEADER_SHADING = { type: ShadingType.CLEAR, color: 'auto', fill: 'D9D9D9' };

const text = (value) => (typeof value === 'string' ? value : value == null ? '' : String(value));
const run = (value, options = {}) => new TextRun({ text: text(value), size: SIZE, font: 'Arial', ...options });
const para = (value, options = {}, runOptions = {}) => new Paragraph({ children: [run(value, runOptions)], ...options });
/** One paragraph per line; a blank value renders as an em dash. */
const paragraphsOf = (value) => {
  const content = text(value).trim();
  return (content ? content.split(/\r?\n/) : [BLANK]).map((line) => para(line, { spacing: { after: 40 } }));
};

const cell = (children, width, options = {}) => new TableCell({
  children, width: { size: width, type: WidthType.DXA }, margins: { top: 60, bottom: 60, left: 100, right: 100 }, ...options,
});

const twoColumnTable = (rows, labelShare, header) => {
  const labelWidth = Math.round(CONTENT_WIDTH * labelShare);
  const widths = [labelWidth, CONTENT_WIDTH - labelWidth];
  const tableRows = rows.map(([label, value]) => new TableRow({
    children: [cell([para(label, {}, { bold: true })], widths[0]), cell(paragraphsOf(value), widths[1])],
  }));
  if (header) {
    tableRows.unshift(new TableRow({
      tableHeader: true,
      children: header.map((label, index) => cell([para(label, { alignment: AlignmentType.CENTER }, { bold: true })], widths[index], { shading: HEADER_SHADING })),
    }));
  }
  return new Table({ width: { size: CONTENT_WIDTH, type: WidthType.DXA }, columnWidths: widths, borders: BORDERS, rows: tableRows });
};

const heading = (value) => para(value, { spacing: { before: 280, after: 100 } }, { bold: true, size: 22 });

/** @returns {Promise<Buffer>} the .docx bytes. `recommendations` are `[{ blindLabel: 'Evaluator A', recommendation }]` (labels printed as given); `points` maps assessment point ids to merged comments; `date` is preformatted. */
const render = async ({ code, title, round, outcome, recommendations, points, remarks, coverNote, publishedBy, date } = {}) => {
  const source = points && typeof points === 'object' && !Array.isArray(points) ? points : {};
  const centered = { alignment: AlignmentType.CENTER };
  const children = [
    para('Western Mindanao State University', centered, { bold: true, size: 26 }),
    para('Research Development and Evaluation Center', centered),
    para('Research Project Development Unit', { ...centered, spacing: { after: 240 } }),
    new Paragraph({
      heading: HeadingLevel.HEADING_1, alignment: AlignmentType.CENTER, spacing: { after: 240 },
      children: [run('Technical Review Evaluation Summary', { bold: true, size: 28, color: '000000' })],
    }),
    twoColumnTable([
      ['Proposal code', code],
      ['Title', title],
      ['Round', round],
      ['Outcome', OUTCOME_LABELS[outcome] || text(outcome)],
    ], 0.28),
    heading('Recommendations'),
    twoColumnTable((Array.isArray(recommendations) ? recommendations : []).map((item) => [
      text(item.blindLabel), RECOMMENDATION_LABELS[item.recommendation] || text(item.recommendation),
    ]), 0.4, ['Evaluator', 'Recommendation']),
    heading('Assessment points'),
    twoColumnTable(ACTION_SHEET_ROWS.map((row) => [row.label, source[row.id]]), 0.36, ['Assessment point', 'Comments / recommendations']),
    heading('Overall remarks'),
    ...paragraphsOf(remarks),
    heading('Note to the proponent'),
    ...paragraphsOf(coverNote),
    para(`Published by ${text(publishedBy) || 'the RPDU Head'}, ${text(date)}`, { spacing: { before: 360 } }),
    para('Form code pending QMSO registration', { alignment: AlignmentType.RIGHT, spacing: { before: 480 } }, { size: 16, italics: true }),
  ];
  const doc = new Document({
    creator: 'WMSU Research Project Development Unit',
    title: 'Technical Review Evaluation Summary',
    styles: { default: { document: { run: { size: SIZE, font: 'Arial' } } } },
    sections: [{
      properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 1440, bottom: 1440, left: 1440, right: 1440 } } },
      children,
    }],
  });
  return Packer.toBuffer(doc);
};

const fileNameFor = (code, round) => `Evaluation-Summary-${code}-Round-${round}.docx`;

module.exports = { render, fileNameFor, DOCX_MIME, OUTCOME_LABELS, RECOMMENDATION_LABELS };
