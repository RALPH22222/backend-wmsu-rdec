// Blank, pre-filled templates for the post-approval documents. Pure JavaScript (docx), no browser.
const {
  Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell, WidthType, AlignmentType, HeadingLevel, BorderStyle, ShadingType, PageOrientation,
} = require('docx');
const actionSheet = require('./actionSheetDocx');

const DOCX_MIME = actionSheet.DOCX_MIME;
// A4 landscape with 0.75-inch margins: 16838 - 2 * 1080 = 14678 twips of content width.
const CONTENT_WIDTH = 14678;
const SIZE = 20;
const border = { style: BorderStyle.SINGLE, size: 4, color: '000000' };
const BORDERS = { top: border, bottom: border, left: border, right: border, insideHorizontal: border, insideVertical: border };
const WORK_PLAN_COLUMNS = Object.freeze(['Phase', 'Key Activities', 'Specific Tasks', 'Timeline', 'Responsible Party', 'Expected Output']);
const COLUMN_WIDTHS = [1500, 2900, 3300, 1900, 2200, 2878];
const EMPTY_ROWS = 8;

const text = (value) => (typeof value === 'string' ? value : value == null ? '' : String(value));
const run = (value, options = {}) => new TextRun({ text: text(value), size: SIZE, font: 'Arial', ...options });
const para = (value, options = {}, runOptions = {}) => new Paragraph({ children: [run(value, runOptions)], ...options });
const cell = (children, width, options = {}) => new TableCell({
  children, width: { size: width, type: WidthType.DXA }, margins: { top: 60, bottom: 60, left: 100, right: 100 }, ...options,
});

const fieldTable = (rows) => {
  const labelWidth = 3200;
  return new Table({
    width: { size: CONTENT_WIDTH, type: WidthType.DXA }, columnWidths: [labelWidth, CONTENT_WIDTH - labelWidth], borders: BORDERS,
    rows: rows.map(([label, value]) => new TableRow({ children: [cell([para(label, {}, { bold: true })], labelWidth), cell([para(value)], CONTENT_WIDTH - labelWidth)] })),
  });
};

const workPlanTable = () => {
  const header = new TableRow({
    tableHeader: true,
    children: WORK_PLAN_COLUMNS.map((label, index) => cell([para(label, { alignment: AlignmentType.CENTER }, { bold: true })], COLUMN_WIDTHS[index], { shading: { type: ShadingType.CLEAR, fill: 'E7E6E6', color: 'auto' } })),
  });
  const blank = () => new TableRow({ height: { value: 620, rule: 'atLeast' }, children: COLUMN_WIDTHS.map((width) => cell([para('')], width)) });
  return new Table({ width: { size: CONTENT_WIDTH, type: WidthType.DXA }, columnWidths: COLUMN_WIDTHS, borders: BORDERS, rows: [header, ...Array.from({ length: EMPTY_ROWS }, blank)] });
};

const signatureLines = () => {
  const none = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' };
  const half = Math.round(CONTENT_WIDTH / 2);
  const slot = (label) => new TableCell({
    children: [para(label, { spacing: { before: 60 } }, { size: 18 })], width: { size: half, type: WidthType.DXA },
    borders: { top: { style: BorderStyle.SINGLE, size: 4, color: '000000' }, bottom: none, left: none, right: none }, margins: { top: 40, bottom: 40, left: 100, right: 600 },
  });
  const gap = () => new TableCell({ children: [para('', { spacing: { before: 600 } })], width: { size: half, type: WidthType.DXA }, borders: { top: none, bottom: none, left: none, right: none } });
  return new Table({
    width: { size: CONTENT_WIDTH, type: WidthType.DXA }, columnWidths: [half, CONTENT_WIDTH - half],
    borders: { top: none, bottom: none, left: none, right: none, insideHorizontal: none, insideVertical: none },
    rows: [new TableRow({ children: [gap(), gap()] }), new TableRow({ children: [slot('Prepared by (signature over printed name)'), slot('Date')] })],
  });
};

/** @returns {Promise<Buffer>} the blank Research Work Plan (WMSU-RPDU-FR-010.00), with the project title pre-filled. */
const renderWorkPlan = async ({ title } = {}) => {
  const centered = { alignment: AlignmentType.CENTER };
  const doc = new Document({
    creator: 'WMSU Research Project Development Unit',
    title: 'Research Work Plan (WMSU-RPDU-FR-010.00)',
    styles: { default: { document: { run: { size: SIZE, font: 'Arial' } } } },
    sections: [{
      properties: { page: { size: { width: 11906, height: 16838, orientation: PageOrientation.LANDSCAPE }, margin: { top: 1080, bottom: 1080, left: 1080, right: 1080 } } },
      children: [
        para('WESTERN MINDANAO STATE UNIVERSITY', centered, { bold: true, size: 24 }),
        para('Research, Extension Services & External Linkages', centered),
        para('Research Project Development Unit', { ...centered, spacing: { after: 200 } }),
        new Paragraph({ heading: HeadingLevel.HEADING_1, alignment: AlignmentType.CENTER, children: [run('Research Work Plan', { bold: true, size: 28, color: '000000' })] }),
        para('WMSU-RPDU-FR-010.00', { alignment: AlignmentType.RIGHT, spacing: { after: 160 } }, { size: 16 }),
        fieldTable([['Project Title', text(title)], ['Project Leader', ''], ['College / Department', '']]),
        para('', { spacing: { after: 160 } }),
        workPlanTable(),
        signatureLines(),
      ],
    }],
  });
  return Packer.toBuffer(doc);
};

/** @returns {Promise<Buffer>} the blank Proposal Action Sheet (WMSU-RPDU-FR-007.00), reusing the evaluator-side renderer with empty responses. */
const renderActionSheet = ({ title } = {}) => actionSheet.render({ title: text(title), principalInvestigator: '', date: '', points: {}, otherComments: '' });

const render = (kind, input) => (kind === 'WORK_PLAN' ? renderWorkPlan(input) : renderActionSheet(input));
const fileNameFor = (kind) => (kind === 'WORK_PLAN' ? 'Research_Work_Plan_FR-010.00.docx' : 'Proposal_Action_Sheet_FR-007.00.docx');

module.exports = { render, renderWorkPlan, renderActionSheet, fileNameFor, DOCX_MIME, WORK_PLAN_COLUMNS };
