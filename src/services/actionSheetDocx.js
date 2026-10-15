// Renders the consolidated Proposal Action Sheet (WMSU-RPDU-FR-007.00) as a .docx. Pure JavaScript (docx), no browser.
const {
  Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell, WidthType, AlignmentType, HeadingLevel, BorderStyle, ShadingType,
} = require('docx');
const { ASSESSMENT_POINTS, ASSESSMENT_GROUPS } = require('./pipelineRules');

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

// FR-007.00 numbering, in ASSESSMENT_POINTS order (mirrors ACTION_SHEET_NUMBERING in wmsu-rdec/src/lib/proposalPipeline.ts).
const NUMBERING = Object.freeze({
  objectives: '1.1 Title/Objectives',
  literature_review: '1.2 Literature review',
  research_design: '1.3 Research design',
  sampling_design: '1.4 Sampling design',
  sample_size: '1.5 Sample plan',
  statistical_analysis_plan: '1.6 Statistical analysis plan',
  data_analysis_plan: '1.7 Data analysis plan',
  inclusion_criteria: '1.8 Inclusion criteria',
  exclusion_criteria: '1.9 Exclusion criteria',
  withdrawal_criteria: '1.10 Withdrawal criteria',
  significance: '2.1 Significance of proposal',
  end_users: '2.2 End-users / Target beneficiaries',
  expected_output: '2.3 Expected output',
  duration: '2.4 Duration',
  study_plan: '2.5 Study plan',
  budget_reasonableness: '3.1 Budget reasonableness',
  availability: '3.2 Availability',
  ethical_acceptability: '4.1 Ethical acceptability',
  reoc_clearance: '4.2 REOC Clearance',
});
const ACTION_SHEET_ROWS = Object.freeze(ASSESSMENT_POINTS.map((point) => Object.freeze({ id: point.id, group: point.group, label: NUMBERING[point.id] || point.label })));

const GROUP_HEADINGS = Object.freeze({
  SCIENTIFIC_DESIGN: '1. SCIENTIFIC DESIGN',
  SIGNIFICANCE_AND_CONDUCT: '2. SIGNIFICANCE AND CONDUCT OF STUDY',
  FINANCIAL_ASPECT: '3. FINANCIAL ASPECT',
  ETHICAL_CONSIDERATIONS: '4. ETHICAL CONSIDERATIONS',
});

const NOTE = 'Note: Please comply/answer the comments/recommendations of the members of the technical review and evaluation panel on the proposal. Indicate also in the matrix below, where the revisions are found in the revised proposal (ex. By indicating the section and page number below).';

// A4 with 1-inch margins: 11906 - 2 * 1440 = 9026 twips of content width.
const CONTENT_WIDTH = 9026;
const COLUMN_WIDTHS = [Math.round(CONTENT_WIDTH * 0.28), Math.round(CONTENT_WIDTH * 0.42)];
COLUMN_WIDTHS.push(CONTENT_WIDTH - COLUMN_WIDTHS[0] - COLUMN_WIDTHS[1]);
const SIZE = 20; // half-points: 10 pt
const SMALL = 16;
const border = { style: BorderStyle.SINGLE, size: 4, color: '000000' };
const BORDERS = { top: border, bottom: border, left: border, right: border, insideHorizontal: border, insideVertical: border };
const HEADER_SHADING = { type: ShadingType.CLEAR, color: 'auto', fill: 'D9D9D9' };

const text = (value) => (typeof value === 'string' ? value : value == null ? '' : String(value));
const run = (value, options = {}) => new TextRun({ text: text(value), size: SIZE, font: 'Arial', ...options });
const para = (value, options = {}, runOptions = {}) => new Paragraph({ children: [run(value, runOptions)], ...options });

/** Splits text into one paragraph per line; an empty value still yields one (empty) paragraph so the cell renders. */
const paragraphsOf = (value, runOptions = {}) => {
  const lines = text(value).split(/\r?\n/);
  return lines.map((line) => para(line, { spacing: { after: 40 } }, runOptions));
};

const cell = (children, width, options = {}) => new TableCell({
  children, width: { size: width, type: WidthType.DXA }, margins: { top: 60, bottom: 60, left: 100, right: 100 }, ...options,
});

/** 'YYYY-MM-DD' is a local date; anything else is parsed as-is. */
const formatDate = (value) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text(value));
  const date = match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : new Date(value);
  if (Number.isNaN(date.getTime())) return text(value);
  return date.toLocaleDateString('en-PH', { year: 'numeric', month: 'long', day: 'numeric' });
};

/** Today's calendar date in Manila (UTC+8) as 'YYYY-MM-DD', whatever the server's time zone. */
const manilaDate = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);

const infoTable = ({ title, principalInvestigator, date }) => {
  const labelWidth = Math.round(CONTENT_WIDTH * 0.28);
  const row = (label, value) => new TableRow({
    children: [
      cell([para(label, {}, { bold: true })], labelWidth),
      cell(paragraphsOf(value), CONTENT_WIDTH - labelWidth),
    ],
  });
  return new Table({
    width: { size: CONTENT_WIDTH, type: WidthType.DXA }, columnWidths: [labelWidth, CONTENT_WIDTH - labelWidth], borders: BORDERS,
    rows: [row('Title of Project', title), row('Principal Investigator', principalInvestigator), row('Date', formatDate(date))],
  });
};

const mainTable = (points) => {
  const source = points && typeof points === 'object' && !Array.isArray(points) ? points : {};
  const header = new TableRow({
    tableHeader: true,
    children: ['ASSESSMENT POINTS', 'Comments/Instructions/ Recommendations', 'Action Taken'].map((label, index) =>
      cell([para(label, { alignment: AlignmentType.CENTER }, { bold: true })], COLUMN_WIDTHS[index], { shading: HEADER_SHADING })),
  });
  const rows = [header];
  for (const group of ASSESSMENT_GROUPS) {
    rows.push(new TableRow({ children: [cell([para(GROUP_HEADINGS[group.id] || group.label.toUpperCase(), {}, { bold: true })], CONTENT_WIDTH, { columnSpan: 3 })] }));
    for (const item of ACTION_SHEET_ROWS.filter((row) => row.group === group.id)) {
      rows.push(new TableRow({
        children: [
          cell([para(item.label)], COLUMN_WIDTHS[0]),
          cell(paragraphsOf(source[item.id]), COLUMN_WIDTHS[1]),
          cell([para('')], COLUMN_WIDTHS[2]),
        ],
      }));
    }
  }
  return new Table({ width: { size: CONTENT_WIDTH, type: WidthType.DXA }, columnWidths: COLUMN_WIDTHS, borders: BORDERS, rows });
};

/** @returns {Promise<Buffer>} the .docx bytes. `points` maps assessment point ids to consolidated comments; `round` is printed under the form code. */
const render = async ({ title, principalInvestigator, date, round, points, otherComments } = {}) => {
  const centered = { alignment: AlignmentType.CENTER };
  const children = [
    para('WESTERN MINDANAO STATE UNIVERSITY', centered, { bold: true, size: 24 }),
    para('Research, Extension Services & External Linkages', centered),
    para('Research Project Development Unit', centered),
    para('Zamboanga City', { ...centered, spacing: { after: 240 } }),
    new Paragraph({ heading: HeadingLevel.HEADING_1, alignment: AlignmentType.CENTER, children: [run('Proposal Action Sheet', { bold: true, size: 28, color: '000000' })] }),
    para('WMSU-RPDU-FR-007.00', { alignment: AlignmentType.RIGHT, spacing: { after: round ? 0 : 200 } }, { size: SMALL }),
    // A proponent may receive one sheet per review round; the round tells them apart.
    ...(round ? [para(`Round ${round}`, { alignment: AlignmentType.RIGHT, spacing: { after: 200 } }, { size: SMALL })] : []),
    infoTable({ title, principalInvestigator, date }),
    para(NOTE, { spacing: { before: 200, after: 200 } }, { italics: true }),
    mainTable(points),
    para('Other Comments:', { spacing: { before: 240, after: 80 } }, { bold: true }),
    ...paragraphsOf(otherComments),
  ];
  const doc = new Document({
    creator: 'WMSU Research Project Development Unit',
    title: 'Proposal Action Sheet (WMSU-RPDU-FR-007.00)',
    styles: { default: { document: { run: { size: SIZE, font: 'Arial' } } } },
    sections: [{
      properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 1440, bottom: 1440, left: 1440, right: 1440 } } },
      children,
    }],
  });
  return Packer.toBuffer(doc);
};

module.exports = { render, manilaDate, ACTION_SHEET_ROWS, DOCX_MIME };
