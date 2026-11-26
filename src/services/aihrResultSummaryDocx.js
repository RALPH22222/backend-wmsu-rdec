// Renders the official AIHR Result Summary (Step 4.4, WMSU-RPDU-FR-003.00) as a .docx for En Banc presentation.
// Pure JavaScript (docx), no browser required.
const {
  Document,
  Packer,
  Paragraph,
  TextRun,
  Table,
  TableRow,
  TableCell,
  WidthType,
  AlignmentType,
  BorderStyle,
  ShadingType,
  PageOrientation,
} = require('docx');
const { DOCX_MIME } = require('./actionSheetDocx');

const FILE_NAME = '5 AIHR-Result-Summary.docx';
const EN_BANC_FILE_NAME = '5 AIHR-Result-Summary-En-Banc.docx';
const fileNameFor = (scope) => (scope === 'enbanc' ? EN_BANC_FILE_NAME : FILE_NAME);
const FORM_CODE = 'WMSU-RPDU-FR-003.00';
const BLANK = '—';

// A4 landscape (16838 x 11906 twips) with 0.75-inch margins (1080 twips each side) => 14678 twips content width.
const PAGE_WIDTH = 16838;
const PAGE_HEIGHT = 11906;
const MARGIN = 1080;
const CONTENT_WIDTH = PAGE_WIDTH - 2 * MARGIN; // 14678
const SIZE = 18; // 9pt body for dense landscape summary table

const border = { style: BorderStyle.SINGLE, size: 4, color: '000000' };
const BORDERS = {
  top: border,
  bottom: border,
  left: border,
  right: border,
  insideHorizontal: border,
  insideVertical: border,
};
const NO_BORDER = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' };
const NO_BORDERS = {
  top: NO_BORDER,
  bottom: NO_BORDER,
  left: NO_BORDER,
  right: NO_BORDER,
  insideHorizontal: NO_BORDER,
  insideVertical: NO_BORDER,
};
const HEADER_SHADING = { type: ShadingType.CLEAR, color: 'auto', fill: 'D9D9D9' };
const SUBTLE_SHADING = { type: ShadingType.CLEAR, color: 'auto', fill: 'F5F5F5' };

const COLUMNS = [550, 3550, 2150, 1250, 950, 2200, CONTENT_WIDTH - 10650]; // 4028 for remarks

const fail = (status, message) => Object.assign(new Error(message), { status });
const text = (value) => (typeof value === 'string' ? value : value == null ? '' : String(value));
const run = (value, options = {}) => new TextRun({ text: text(value), size: SIZE, font: 'Arial', ...options });
const para = (value, options = {}, runOptions = {}) => new Paragraph({ children: [run(value, runOptions)], ...options });

const paragraphsOf = (value) => {
  const content = text(value).trim();
  return (content ? content.split(/\r?\n/) : [BLANK]).map((line) => para(line, { spacing: { after: 40 } }));
};

const cell = (children, width, extra = {}) => new TableCell({
  children,
  width: { size: width, type: WidthType.DXA },
  margins: { top: 70, bottom: 70, left: 90, right: 90 },
  ...extra,
});

const formatDate = (iso) => {
  if (!iso) return BLANK;
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(iso) ? new Date(`${iso}T00:00:00Z`) : new Date(iso);
  if (!Number.isFinite(parsed.getTime())) return text(iso);
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: /^\d{4}-\d{2}-\d{2}$/.test(iso) ? 'UTC' : 'Asia/Manila',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(parsed);
};

const formatScore = (score) => {
  if (score == null || !Number.isFinite(Number(score))) return BLANK;
  const num = Number(score);
  return Number.isInteger(num) ? `${num.toFixed(1)}` : `${Number(num.toFixed(2))}`;
};

const formatPeso = (amount) => {
  const num = Number(amount);
  if (!Number.isFinite(num) || num <= 0) return BLANK;
  return `PHP ${num.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

const verdictLabelFor = (item) => {
  const verdict = item.aihr?.verdict;
  if (verdict === 'CONDITIONALLY_APPROVED') {
    if (item.fundingClassification === 'OUTSOURCE') return 'Conditionally Approved (Outsource)';
    if (item.fundingClassification === 'INSTITUTIONAL') return 'Conditionally Approved (Institutional — En Banc)';
    return 'Conditionally Approved (En Banc)';
  }
  if (verdict === 'PASS') return 'Passed (Legacy)';
  if (verdict === 'FAIL') return 'Fail';
  return text(verdict) || BLANK;
};

const enBancStatusFor = (item) => {
  if (!item.enBanc) return null;
  return item.enBanc.outcome === 'APPROVED_FOR_IMPLEMENTATION'
    ? 'En Banc: Approved for Implementation'
    : 'En Banc: Not Approved';
};

const rankOf = (item) => {
  const verdict = item.aihr?.verdict;
  if (verdict === 'CONDITIONALLY_APPROVED' && item.fundingClassification !== 'OUTSOURCE') return 0;
  if (verdict === 'CONDITIONALLY_APPROVED' && item.fundingClassification === 'OUTSOURCE') return 1;
  if (verdict === 'PASS') return 2;
  return 3;
};

const compareSummaryItems = (a, b) => {
  const rankDiff = rankOf(a) - rankOf(b);
  if (rankDiff !== 0) return rankDiff;
  const scoreA = a.aihr?.score == null ? -1 : Number(a.aihr.score);
  const scoreB = b.aihr?.score == null ? -1 : Number(b.aihr.score);
  if (scoreB !== scoreA) return scoreB - scoreA;
  return text(a.title).localeCompare(text(b.title));
};

/**
 * Selects and sorts logged AIHR concepts for the summary document.
 * `scope`: `'all'` (every logged AIHR verdict) | `'enbanc'` (conditionally approved non-outsourced proposals for En Banc).
 */
const selectSummaryItems = (concepts = [], { scope = 'all', callId = null } = {}) => {
  const normalizedScope = scope === 'enbanc' ? 'enbanc' : 'all';
  return (Array.isArray(concepts) ? concepts : [])
    .filter((item) => Boolean(item && item.aihr))
    .filter((item) => (!callId || item.callId === callId))
    .filter((item) => (
      normalizedScope === 'all'
        ? true
        : item.aihr.verdict === 'CONDITIONALLY_APPROVED' && item.fundingClassification !== 'OUTSOURCE'
    ))
    .sort(compareSummaryItems);
};

const summarizeCounts = (items) => {
  let enBancCount = 0;
  let outsourceCount = 0;
  let passCount = 0;
  let failCount = 0;
  let totalInstitutionalBudget = 0;
  for (const item of items) {
    const verdict = item.aihr?.verdict;
    if (verdict === 'CONDITIONALLY_APPROVED') {
      if (item.fundingClassification === 'OUTSOURCE') {
        outsourceCount += 1;
      } else {
        enBancCount += 1;
        totalInstitutionalBudget += Number(item.proposedBudget) || 0;
      }
    } else if (verdict === 'PASS') {
      passCount += 1;
      totalInstitutionalBudget += Number(item.proposedBudget) || 0;
    } else if (verdict === 'FAIL') {
      failCount += 1;
    }
  }
  return { enBancCount, outsourceCount, passCount, failCount, totalInstitutionalBudget };
};

const metadataTable = (rows) => {
  const labelW = 2400;
  const valueW = Math.floor(CONTENT_WIDTH / 2) - labelW;
  const widths = [labelW, valueW, labelW, CONTENT_WIDTH - labelW * 2 - valueW];
  const tableRows = rows.map(([l1, v1, l2, v2]) => new TableRow({
    children: [
      cell([para(l1, {}, { bold: true })], widths[0], { shading: SUBTLE_SHADING }),
      cell([para(v1)], widths[1]),
      cell([para(l2, {}, { bold: true })], widths[2], { shading: SUBTLE_SHADING }),
      cell([para(v2)], widths[3]),
    ],
  }));
  return new Table({ width: { size: CONTENT_WIDTH, type: WidthType.DXA }, columnWidths: widths, borders: BORDERS, rows: tableRows });
};

const signatoryTable = (generatedBy) => {
  const colW = Math.floor(CONTENT_WIDTH / 3);
  const widths = [colW, colW, CONTENT_WIDTH - colW * 2];
  const block = (headingLabel, nameLine, roleLine) => [
    para(headingLabel, { spacing: { after: 360 } }, { italics: true }),
    para(nameLine, { alignment: AlignmentType.CENTER }, { bold: true }),
    para(roleLine, { alignment: AlignmentType.CENTER }, { size: 16 }),
  ];
  return new Table({
    width: { size: CONTENT_WIDTH, type: WidthType.DXA },
    columnWidths: widths,
    borders: NO_BORDERS,
    rows: [
      new TableRow({
        children: [
          cell(block('Prepared by:', generatedBy || '______________________________', 'RPDU Staff'), widths[0]),
          cell(block('Reviewed by:', '______________________________', 'Head, Research Project Development Unit'), widths[1]),
          cell(block('Noted by:', '______________________________', 'Director, Research Development & Evaluation Center'), widths[2]),
        ],
      }),
    ],
  });
};

/**
 * Builds `5 AIHR-Result-Summary.docx` (`WMSU-RPDU-FR-003.00`) from logged AIHR concept rows.
 * @returns {Promise<Buffer>}
 */
const render = async ({ items = [], callTitle, scope = 'all', generatedBy = '', generatedAt = new Date().toISOString() } = {}) => {
  if (!Array.isArray(items) || items.length === 0) {
    throw fail(409, scope === 'enbanc'
      ? 'No conditionally approved institutional proposals are available for the En Banc AIHR Result Summary.'
      : 'No logged AIHR results are available to compile into the AIHR Result Summary.');
  }

  const distinctCalls = [...new Set(items.map((item) => text(item.callTitle).trim()).filter(Boolean))];
  const resolvedCallTitle = callTitle || (distinctCalls.length === 1 ? distinctCalls[0] : distinctCalls.length > 1 ? `Multiple Calls (${distinctCalls.length})` : 'Call for Proposals');
  const multiCall = distinctCalls.length > 1;
  const stats = summarizeCounts(items);

  const summaryBreakdown = [
    `For En Banc (Institutional): ${stats.enBancCount}`,
    stats.outsourceCount ? `Outsource: ${stats.outsourceCount}` : null,
    stats.passCount ? `Legacy Pass: ${stats.passCount}` : null,
    stats.failCount ? `Fail: ${stats.failCount}` : null,
  ].filter(Boolean).join(' · ');

  const headerRow = new TableRow({
    tableHeader: true,
    children: [
      'No.',
      'Research Proposal Title & Agenda',
      'Proponent & College / Dept.',
      'Presented On',
      'AIHR Score',
      'AIHR Verdict, Routing & Approved Budget',
      'Remarks / Recommendations',
    ].map((label, index) => cell(
      [para(label, { alignment: AlignmentType.CENTER }, { bold: true })],
      COLUMNS[index],
      { shading: HEADER_SHADING },
    )),
  });

  const bodyRows = items.map((item, index) => {
    const titleChildren = [para(item.title || 'Untitled proposal', { spacing: { after: 40 } }, { bold: true })];
    if (item.researchAgenda) {
      titleChildren.push(para(`Agenda: ${item.researchAgenda}`, { spacing: { after: 20 } }, { size: 16, italics: true }));
    }
    if (multiCall && item.callTitle) {
      titleChildren.push(para(`Call: ${item.callTitle}`, {}, { size: 16, color: '555555' }));
    }

    const proponentChildren = [para(item.proponent?.name || 'Unknown proponent', { spacing: { after: 40 } }, { bold: true })];
    if (item.proponent?.department) {
      proponentChildren.push(para(item.proponent.department, {}, { size: 16 }));
    }

    const verdictChildren = [para(verdictLabelFor(item), { spacing: { after: 40 } }, { bold: true })];
    if (item.aihr?.verdict !== 'FAIL' && Number(item.proposedBudget) > 0) {
      verdictChildren.push(para(`Approved Budget: ${formatPeso(item.proposedBudget)}`, { spacing: { after: 20 } }, { size: 16 }));
    }
    const enBancNote = enBancStatusFor(item);
    if (enBancNote) {
      verdictChildren.push(para(enBancNote, {}, { size: 16, italics: true }));
    }

    return new TableRow({
      children: [
        cell([para(String(index + 1), { alignment: AlignmentType.CENTER })], COLUMNS[0]),
        cell(titleChildren, COLUMNS[1]),
        cell(proponentChildren, COLUMNS[2]),
        cell([para(formatDate(item.aihr?.presentedOn), { alignment: AlignmentType.CENTER })], COLUMNS[3]),
        cell([para(formatScore(item.aihr?.score), { alignment: AlignmentType.CENTER }, { bold: true })], COLUMNS[4]),
        cell(verdictChildren, COLUMNS[5]),
        cell(paragraphsOf(item.aihr?.remarks), COLUMNS[6]),
      ],
    });
  });

  const centered = { alignment: AlignmentType.CENTER };
  const doc = new Document({
    creator: 'WMSU Research Project Development Unit',
    title: 'Agency In-House Review (AIHR) Result Summary',
    styles: { default: { document: { run: { size: SIZE, font: 'Arial' } } } },
    sections: [{
      properties: {
        page: {
          size: { width: PAGE_WIDTH, height: PAGE_HEIGHT, orientation: PageOrientation.LANDSCAPE },
          margin: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN },
        },
      },
      children: [
        para(FORM_CODE, { alignment: AlignmentType.RIGHT }, { size: 16, bold: true }),
        para('Republic of the Philippines', centered, { size: 18 }),
        para('WESTERN MINDANAO STATE UNIVERSITY', centered, { bold: true, size: 26 }),
        para('Research Development and Evaluation Center · Research Project Development Unit', { ...centered, spacing: { after: 140 } }, { size: 18 }),
        para('AGENCY IN-HOUSE REVIEW (AIHR) RESULT SUMMARY', { ...centered, spacing: { after: 40 } }, { bold: true, size: 26 }),
        para(
          scope === 'enbanc'
            ? 'Conditionally Approved Institutional Proposals for En Banc Presentation'
            : 'Consolidated Logged Offline AIHR Scores and Recommendations for En Banc Presentation',
          { ...centered, spacing: { after: 180 } },
          { size: 18, italics: true },
        ),
        metadataTable([
          ['Call for Proposals', resolvedCallTitle, 'Date Generated', formatDate(generatedAt)],
          ['Proposals Included', `${items.length} (${summaryBreakdown})`, 'Institutional Budget Total', formatPeso(stats.totalInstitutionalBudget)],
        ]),
        para('', { spacing: { after: 120 } }),
        new Table({
          width: { size: CONTENT_WIDTH, type: WidthType.DXA },
          columnWidths: COLUMNS,
          borders: BORDERS,
          rows: [headerRow, ...bodyRows],
        }),
        para(
          'Note: Compiled automatically from RPDU logged offline AIHR scores and verdicts (Step 4.4) for En Banc deliberation.',
          { spacing: { before: 160, after: 240 } },
          { size: 16, italics: true },
        ),
        signatoryTable(generatedBy),
      ],
    }],
  });

  return Packer.toBuffer(doc);
};

module.exports = {
  FILE_NAME,
  EN_BANC_FILE_NAME,
  fileNameFor,
  FORM_CODE,
  DOCX_MIME,
  selectSummaryItems,
  render,
  formatScore,
  formatPeso,
};
