// Step 9.1: PSC Template Autofill Engine & 11 PSC.docx Generator (WMSU-RPDU-CA-001.01)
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
  PageBreak,
  Header,
  Footer,
  PageNumber,
} = require('docx');
const { fullName, numberToWords, formatDate, CODES } = require('./clearanceContractTemplates');

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const CONTENT_WIDTH = 9026; // A4 width (11906 twips) minus 2 * 1440 (1 inch margins)

const todayInManila = () => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const part = (type) => parts.find((item) => item.type === type).value;
  return `${part('year')}-${part('month')}-${part('day')}`;
};

/**
 * Step 9.1 PSC Template Autofill Engine
 * Pulls the Final Approved Budget (from budget_allocations / En Banc synced record),
 * Proponent Name (from users / LIB metadata), and Proposal Title (from concept_proposals)
 * directly from the database and constructs the ready-to-inject PSC contract payload.
 */
const fetchPscAutofillContext = async (db, conceptId) => {
  const { data: concept, error: conceptErr } = await db
    .from('concept_proposals')
    .select('id, title, proponent_id, proposed_budget')
    .eq('id', conceptId)
    .maybeSingle();

  if (conceptErr || !concept) {
    return null;
  }

  const { data: proponent } = await db
    .from('users')
    .select('id, first_name, middle_name, last_name, suffix, email, department_id, departments:department_id(id, name)')
    .eq('id', concept.proponent_id)
    .maybeSingle();

  const { data: detail } = await db
    .from('detailed_proposals')
    .select('id, implementation_start, duration_months, implementation_end')
    .eq('concept_proposal_id', conceptId)
    .maybeSingle();

  let psc = null;
  let budgetAlloc = null;
  let libMetadata = null;
  let libReview = null;
  let personnelAmountTotal = 0;
  let hasPersonnelRows = false;

  if (detail?.id) {
    const [{ data: pscRow }, { data: allocRow }] = await Promise.all([
      db
        .from('professional_service_contracts')
        .select('id, is_notarized, created_at, contract_file_url')
        .eq('detailed_proposal_id', detail.id)
        .maybeSingle(),
      db
        .from('budget_allocations')
        .select('id, detailed_proposal_id, total_approved_amount, is_approved, budget_pdf_url, created_at')
        .eq('detailed_proposal_id', detail.id)
        .maybeSingle(),
    ]);

    psc = pscRow || null;
    budgetAlloc = allocRow || null;
  }

  // Fallback: if this proposal has no direct budget_allocations row yet (e.g., demo PSC proposal),
  // pull the proponent's latest submitted/approved budget_allocations record.
  if (!budgetAlloc && concept.proponent_id) {
    const { data: propDetails = [] } = await db
      .from('detailed_proposals')
      .select('id')
      .eq('proponent_id', concept.proponent_id);

    const propDetailIds = (propDetails || []).map((d) => d.id);
    if (propDetailIds.length > 0) {
      const { data: propAllocs = [] } = await db
        .from('budget_allocations')
        .select('id, detailed_proposal_id, total_approved_amount, is_approved, budget_pdf_url, created_at')
        .in('detailed_proposal_id', propDetailIds)
        .order('is_approved', { ascending: false })
        .order('created_at', { ascending: false });

      if (propAllocs && propAllocs.length > 0) {
        budgetAlloc = propAllocs[0];
      }
    }
  }

  if (budgetAlloc?.id) {
    const { data: lineRows = [] } = await db
      .from('budget_line_items')
      .select('category, description, amount')
      .eq('budget_allocation_id', budgetAlloc.id);

    for (const row of lineRows || []) {
      if (row.category === 'PERSONNEL') {
        hasPersonnelRows = true;
        personnelAmountTotal += Number(row.amount) || 0;
      } else if (row.category === 'OTHER') {
        try {
          const parsed = JSON.parse(row.description);
          if (parsed.type === 'METADATA') {
            libMetadata = parsed;
          } else if (parsed.type === 'REVIEW') {
            libReview = parsed;
          }
        } catch {
          // ignore non-JSON descriptions
        }
      }
    }
  }

  const studyLeader =
    (proponent ? fullName(proponent) : '') ||
    (libMetadata?.studyLeader ? String(libMetadata.studyLeader).trim() : '') ||
    'Study Leader';

  const deptName =
    (libMetadata?.implementingDepartment ? String(libMetadata.implementingDepartment).trim() : '') ||
    proponent?.departments?.name ||
    'College of Science and Mathematics';

  const finalApprovedBudget =
    Number(budgetAlloc?.total_approved_amount) > 0
      ? Number(budgetAlloc.total_approved_amount)
      : Number(concept.proposed_budget) > 0
      ? Number(concept.proposed_budget)
      : 180000;

  // The project period set by RPDU on the evaluation page wins; the LIB guess is only a fallback.
  const hasProjectPeriod = Boolean(detail?.implementation_start);
  const projectPeriodSource = hasProjectPeriod ? 'rpdu' : 'lib';
  let durationMonths;
  let startDate;
  let endDate;
  if (hasProjectPeriod) {
    durationMonths = String(detail.duration_months);
    startDate = detail.implementation_start;
    endDate = detail.implementation_end;
  } else {
    durationMonths =
      libMetadata?.projectDuration && String(libMetadata.projectDuration).includes('2') ? '24' : '12';
    startDate = todayInManila();
    const endObj = new Date(`${startDate}T12:00:00Z`);
    endObj.setUTCMonth(endObj.getUTCMonth() + Number(durationMonths));
    endDate = endObj.toISOString().split('T')[0];
  }

  const coResearchersList = Array.isArray(libMetadata?.coResearchers)
    ? libMetadata.coResearchers.filter(Boolean).join(', ')
    : '';

  const compensationArrangement = libMetadata?.compensationType
    ? /load|deload/i.test(String(libMetadata.compensationType))
      ? 'Deloading'
      : 'Honorarium'
    : hasPersonnelRows
    ? personnelAmountTotal > 0
      ? 'Honorarium'
      : 'Deloading'
    : 'Honorarium';

  const contractData = {
    contractNumber: `PSC-2026-${concept.id.slice(0, 4).toUpperCase()}`,
    durationMonths,
    startDate,
    endDate,
    contractAmount: String(finalApprovedBudget),
    compensationArrangement,
    schoolYear: '2026–2027',
    collegeDepartment: deptName,
    coResearchers: coResearchersList,
    workPlan: '',
  };

  const signatories = {
    coordinator: 'Engr. John Alvarez',
    director: 'Dr. Roberto M. Bernardo',
    vicePresident: 'Dr. Joel G. Fernando',
    firstParty: 'Dr. Ma. Carla A. Ochotorena',
    secondParty: studyLeader,
  };

  return {
    concept,
    proponent,
    detail,
    detailedProposalId: detail?.id || null,
    hasProjectPeriod,
    projectPeriodSource,
    psc,
    budgetAlloc,
    libMetadata,
    libReview,
    proposalTitle: concept.title,
    studyLeader,
    finalApprovedBudget,
    finalApprovedBudgetWords: `${numberToWords(Math.floor(finalApprovedBudget))} Pesos`,
    isBudgetApproved: Boolean(budgetAlloc?.is_approved),
    budgetSource: budgetAlloc
      ? budgetAlloc.is_approved
        ? 'STEP_8_2_APPROVED_LIB'
        : 'SUBMITTED_LIB'
      : 'CONCEPT_PROPOSAL',
    routedForPresidentSignature: Boolean(libReview?.routedForPresidentSignature || budgetAlloc?.is_approved),
    contractData,
    signatories,
  };
};

const borderCell = {
  top: { style: BorderStyle.SINGLE, size: 6, color: '334155' },
  bottom: { style: BorderStyle.SINGLE, size: 6, color: '334155' },
  left: { style: BorderStyle.SINGLE, size: 6, color: '334155' },
  right: { style: BorderStyle.SINGLE, size: 6, color: '334155' },
};

const noBorder = {
  top: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
  bottom: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
  left: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
  right: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
};

const clauseHeading = (text) =>
  new Paragraph({
    spacing: { before: 200, after: 80 },
    children: [
      new TextRun({
        text,
        bold: true,
        font: 'Times New Roman',
        size: 20,
      }),
    ],
  });

const clauseParagraph = (runs, spacingAfter = 140) =>
  new Paragraph({
    alignment: AlignmentType.JUSTIFIED,
    spacing: { after: spacingAfter, line: 280 },
    children: runs.map((r) =>
      typeof r === 'string'
        ? new TextRun({ text: r, font: 'Times New Roman', size: 20 })
        : new TextRun({ font: 'Times New Roman', size: 20, ...r })
    ),
  });

const buildSignatoryCell = (name, roleLine1, roleLine2 = '') =>
  new TableCell({
    width: { size: Math.floor(CONTENT_WIDTH / 2), type: WidthType.DXA },
    borders: noBorder,
    margins: { top: 120, bottom: 120, left: 120, right: 120 },
    children: [
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 360, after: 40 },
        children: [
          new TextRun({
            text: String(name || '').toUpperCase(),
            bold: true,
            underline: {},
            font: 'Times New Roman',
            size: 20,
          }),
        ],
      }),
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { after: 20 },
        children: [new TextRun({ text: roleLine1, font: 'Times New Roman', size: 18 })],
      }),
      ...(roleLine2
        ? [
            new Paragraph({
              alignment: AlignmentType.CENTER,
              spacing: { after: 40 },
              children: [new TextRun({ text: roleLine2, bold: true, font: 'Times New Roman', size: 18 })],
            }),
          ]
        : []),
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 60, after: 80 },
        children: [new TextRun({ text: 'Date: ________________________', italics: true, font: 'Times New Roman', size: 18 })],
      }),
    ],
  });

/**
 * Generates the 6-page official 11 PSC.docx (WMSU-RPDU-CA-001.01) Word document buffer.
 */
const buildPscDocx = async (ctx = {}) => {
  const {
    title = 'Institutional Research Project',
    recipient = null,
    letterDate = todayInManila(),
    signatories = {},
    contractData = {},
  } = ctx;

  const officialDocCode = CODES.contract; // WMSU-RPDU-CA-001.01
  const contractNumber = contractData.contractNumber || 'PSC-2026-001';
  const firstParty = signatories.firstParty || 'Dr. Ma. Carla A. Ochotorena';
  const secondParty = signatories.secondParty || (recipient ? fullName(recipient) : 'Study Leader');
  const director = signatories.director || 'Dr. Roberto M. Bernardo';
  const vicePresident = signatories.vicePresident || signatories.coordinator || 'Dr. Joel G. Fernando';
  const collegeDepartment = contractData.collegeDepartment || 'College of Science and Mathematics';
  const coResearchersText = contractData.coResearchers ? String(contractData.coResearchers).trim() : '';

  const durationMonths = Number(contractData.durationMonths) || 12;
  const durationInWords = numberToWords(durationMonths).toLowerCase();
  const startDateFormatted = formatDate(contractData.startDate || letterDate);
  const endDateFormatted = formatDate(
    contractData.endDate || new Date(new Date().setFullYear(new Date().getFullYear() + 1)).toISOString().split('T')[0]
  );

  const rawBudget = Number(String(contractData.contractAmount || '180000').replace(/[^0-9.]/g, '')) || 180000;
  const budgetFormatted = rawBudget.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const budgetInWords = numberToWords(Math.floor(rawBudget));

  const compArrangement = String(contractData.compensationArrangement || 'Honorarium').toLowerCase();
  const isHonorarium = compArrangement.includes('honorarium') || !compArrangement.includes('deload');
  const isDeloading = compArrangement.includes('deload');
  const schoolYear = contractData.schoolYear || '2026–2027';

  const headerBlock = new Header({
    children: [
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { after: 20 },
        children: [
          new TextRun({
            text: 'Research Development and Evaluation Center',
            bold: true,
            font: 'Times New Roman',
            size: 19,
          }),
        ],
      }),
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { after: 20 },
        children: [
          new TextRun({
            text: 'OFFICE OF THE VICE PRESIDENT FOR RESEARCH, EXTENSION SERVICES & EXTERNAL LINKAGES',
            font: 'Times New Roman',
            size: 15,
          }),
        ],
      }),
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { after: 20 },
        children: [
          new TextRun({
            text: 'WESTERN MINDANAO STATE UNIVERSITY',
            bold: true,
            font: 'Times New Roman',
            size: 22,
          }),
        ],
      }),
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { after: 120 },
        border: { bottom: { style: BorderStyle.SINGLE, size: 12, color: '0F172A' } },
        children: [
          new TextRun({
            text: '2nd Floor, University Research Center Bldg., Normal Rd., Baliwasan, Zamboanga City',
            font: 'Times New Roman',
            size: 16,
          }),
        ],
      }),
    ],
  });

  const footerBlock = new Footer({
    children: [
      new Paragraph({
        alignment: AlignmentType.BOTH,
        border: { top: { style: BorderStyle.SINGLE, size: 6, color: 'CBD5E1' } },
        spacing: { before: 80 },
        children: [
          new TextRun({ text: 'RPDU Document Page ', font: 'Arial', size: 15, color: '475569' }),
          new TextRun({ children: [PageNumber.CURRENT], font: 'Arial', size: 15, color: '475569' }),
          new TextRun({ text: ' of ', font: 'Arial', size: 15, color: '475569' }),
          new TextRun({ children: [PageNumber.TOTAL_PAGES], font: 'Arial', size: 15, color: '475569' }),
          new TextRun({
            text: `     |     Doc. Ref.: ${officialDocCode}`,
            font: 'Arial',
            size: 15,
            color: '475569',
          }),
        ],
      }),
    ],
  });

  const scheduleCol1 = Math.round(CONTENT_WIDTH * 0.65);
  const scheduleCol2 = CONTENT_WIDTH - scheduleCol1;

  const scheduleTable = new Table({
    width: { size: CONTENT_WIDTH, type: WidthType.DXA },
    columnWidths: [scheduleCol1, scheduleCol2],
    rows: [
      new TableRow({
        tableHeader: true,
        children: [
          new TableCell({
            width: { size: scheduleCol1, type: WidthType.DXA },
            borders: borderCell,
            shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'F8FAFC' },
            margins: { top: 80, bottom: 80, left: 100, right: 100 },
            children: [
              new Paragraph({
                alignment: AlignmentType.CENTER,
                children: [new TextRun({ text: 'Phase / Stage of Work / Activities', bold: true, font: 'Times New Roman', size: 18 })],
              }),
            ],
          }),
          new TableCell({
            width: { size: scheduleCol2, type: WidthType.DXA },
            borders: borderCell,
            shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'F8FAFC' },
            margins: { top: 80, bottom: 80, left: 100, right: 100 },
            children: [
              new Paragraph({
                alignment: AlignmentType.CENTER,
                children: [new TextRun({ text: 'Month and Year', bold: true, font: 'Times New Roman', size: 18 })],
              }),
            ],
          }),
        ],
      }),
      ...[
        ['Phase I: Project Inception, TWG Refinement, Instrument Finalization & Preliminary Setup', `Month 1 – Month 3 (${startDateFormatted})`],
        ['Phase II: Field Investigation, Data Collection, Experimental Trials & Progress Review', 'Month 4 – Month 7'],
        ['Phase III: Data Consolidation, Statistical Evaluation & Quarterly Narrative Reporting', 'Month 8 – Month 10'],
        ['Phase IV: Terminal Report Preparation, Final Financial Liquidation & Journal Manuscript Submission', `Month 11 – Month ${durationMonths} (${endDateFormatted})`],
      ].map(
        ([phaseText, monthText]) =>
          new TableRow({
            children: [
              new TableCell({
                width: { size: scheduleCol1, type: WidthType.DXA },
                borders: borderCell,
                margins: { top: 70, bottom: 70, left: 100, right: 100 },
                children: [new Paragraph({ children: [new TextRun({ text: phaseText, font: 'Times New Roman', size: 18 })] })],
              }),
              new TableCell({
                width: { size: scheduleCol2, type: WidthType.DXA },
                borders: borderCell,
                margins: { top: 70, bottom: 70, left: 100, right: 100 },
                children: [
                  new Paragraph({
                    alignment: AlignmentType.CENTER,
                    children: [new TextRun({ text: monthText, font: 'Times New Roman', size: 18 })],
                  }),
                ],
              }),
            ],
          })
      ),
    ],
  });

  const ackW1 = Math.round(CONTENT_WIDTH * 0.4);
  const ackW2 = Math.round(CONTENT_WIDTH * 0.35);
  const ackW3 = CONTENT_WIDTH - ackW1 - ackW2;

  const ackTable = new Table({
    width: { size: CONTENT_WIDTH, type: WidthType.DXA },
    columnWidths: [ackW1, ackW2, ackW3],
    rows: [
      new TableRow({
        tableHeader: true,
        children: [
          ['Name', ackW1],
          ['ID Presented / No.', ackW2],
          ['Signature', ackW3],
        ].map(
          ([label, w]) =>
            new TableCell({
              width: { size: w, type: WidthType.DXA },
              borders: borderCell,
              shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'F1F5F9' },
              margins: { top: 80, bottom: 80, left: 100, right: 100 },
              children: [
                new Paragraph({
                  alignment: AlignmentType.CENTER,
                  children: [new TextRun({ text: label, bold: true, font: 'Times New Roman', size: 18 })],
                }),
              ],
            })
        ),
      }),
      ...[1, 2, 3, 4].map(
        () =>
          new TableRow({
            children: [
              new TableCell({
                width: { size: ackW1, type: WidthType.DXA },
                borders: borderCell,
                margins: { top: 140, bottom: 140, left: 100, right: 100 },
                children: [
                  new Paragraph({
                    children: [new TextRun({ text: '', font: 'Times New Roman', size: 18 })],
                  }),
                ],
              }),
              new TableCell({
                width: { size: ackW2, type: WidthType.DXA },
                borders: borderCell,
                margins: { top: 140, bottom: 140, left: 100, right: 100 },
                children: [
                  new Paragraph({
                    children: [new TextRun({ text: '', font: 'Times New Roman', size: 18 })],
                  }),
                ],
              }),
              new TableCell({
                width: { size: ackW3, type: WidthType.DXA },
                borders: borderCell,
                margins: { top: 140, bottom: 140, left: 100, right: 100 },
                children: [
                  new Paragraph({
                    alignment: AlignmentType.CENTER,
                    children: [new TextRun({ text: '', font: 'Times New Roman', size: 18 })],
                  }),
                ],
              }),
            ],
          })
      ),
    ],
  });

  const coResearcherNames = coResearchersText
    ? coResearchersText
        .split(',')
        .map((n) => n.trim())
        .filter(Boolean)
    : [];

  const doc = new Document({
    sections: [
      {
        properties: {
          page: {
            size: { width: 11906, height: 16838 }, // A4
            margin: { top: 1134, right: 1134, bottom: 1134, left: 1134 },
          },
        },
        headers: { default: headerBlock },
        footers: { default: footerBlock },
        children: [
          // ==================== PAGE 1 OF 6 ====================
          new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { before: 120, after: 40 },
            children: [
              new TextRun({
                text: 'PROFESSIONAL SERVICE CONTRACT',
                bold: true,
                font: 'Times New Roman',
                size: 28,
              }),
            ],
          }),
          new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { after: 200 },
            children: [
              new TextRun({
                text: `[ Document Ref. No.: ${officialDocCode}  |  Tracking: `,
                italics: true,
                font: 'Times New Roman',
                size: 18,
              }),
              new TextRun({
                text: contractNumber,
                bold: true,
                underline: {},
                italics: true,
                font: 'Times New Roman',
                size: 18,
              }),
              new TextRun({
                text: ' ]',
                italics: true,
                font: 'Times New Roman',
                size: 18,
              }),
            ],
          }),
          clauseParagraph(['This Professional Service contract is entered into by and between:']),
          clauseParagraph([
            { text: 'Western Mindanao State University (WMSU)', bold: true },
            ', a state institution of higher learning established by virtue of laws of the Republic of the Philippines, with principal office at Normal Rd., Baliwasan, Zamboanga City, represented in this act by its President, ',
            { text: firstParty, bold: true, underline: {} },
            ', hereinafter referred to as the ',
            { text: '“First Party”', bold: true },
            '.',
          ]),
          new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { before: 60, after: 60 },
            children: [new TextRun({ text: 'and', bold: true, font: 'Times New Roman', size: 20 })],
          }),
          clauseParagraph([
            'The Study Leader ',
            { text: secondParty, bold: true, underline: {} },
            ', of legal age, a Filipino citizen, and currently a faculty member of ',
            { text: collegeDepartment, bold: true, underline: {} },
            ...(coResearchersText
              ? [', and Co-Researcher(s) ', { text: coResearchersText, bold: true, underline: {} }]
              : []),
            ', hereinafter [jointly] referred to as the ',
            { text: '“Second Party”', bold: true },
            '.',
          ]),
          clauseParagraph([
            'WMSU and ',
            { text: secondParty, bold: true, underline: {} },
            ...(coResearchersText ? [', and ', { text: coResearchersText, bold: true, underline: {} }] : []),
            ' may be referred to collectively as the ',
            { text: '“Parties”', bold: true },
            '.',
          ]),
          clauseHeading('WITNESSES THAT:'),
          clauseParagraph([
            { text: 'WHEREAS', bold: true },
            ', the First Party endeavors to expand the frontiers of knowledge and its uses to society through research;',
          ]),
          clauseParagraph([
            { text: 'WHEREAS', bold: true },
            ', the First Party provides financial and administrative support in the implementation of Research and Development (R&D) programs and activities;',
          ]),
          clauseParagraph([
            { text: 'WHEREAS', bold: true },
            ', the First Party through the Research Development and Evaluation Center (RDEC) is committed to the generation of new, timely, accurate and relevant knowledge and information through quality research activities;',
          ]),
          clauseParagraph([
            { text: 'WHEREAS', bold: true },
            ', the First Party through RDEC supervises timely delivery of all expected institutional research Project outputs;',
          ]),
          clauseParagraph([
            { text: 'WHEREAS', bold: true },
            ', the First Party has approved the implementation of the Project entitled ',
            { text: `“${title}”`, bold: true, underline: {} },
            ' herein referred to as the Project;',
          ]),
          clauseParagraph([
            { text: 'WHEREAS', bold: true },
            ', the Second Party has signified interest to implement the Project;',
          ]),
          new Paragraph({
            spacing: { before: 240, after: 40 },
            border: { top: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' } },
            children: [
              new TextRun({
                text: '1 To be notarized, with one copy for each proponent, the University President, the RDEC-RPDU Staff, and University Accountant, and two copies for the notary public.',
                font: 'Times New Roman',
                size: 16,
                color: '475569',
              }),
            ],
          }),

          // ==================== PAGE 2 OF 6 ====================
          new Paragraph({ children: [new PageBreak()] }),
          clauseParagraph([
            { text: 'NOW, THEREFORE', bold: true },
            ', for and in consideration of the above premises and the mutual covenants and stipulations herein set forth, the Parties mutually agree on the following:',
          ]),
          clauseHeading('1. SCOPE OF WORK'),
          clauseParagraph([
            'The Second Party shall primarily be responsible as proponents for the description of the Project, objectives, major component tasks and the entire completion process of the Project attached in this contract.',
          ]),
          clauseHeading('2. EXPECTED OUTPUTS'),
          clauseParagraph([
            'The Second Party shall carry out the Project entitled ',
            { text: `“${title}”`, bold: true, underline: {} },
            '. The Second Party shall submit to the RPDU Staff in RDEC the following: (a) quarterly progress reports; (b) quarterly narrative reports; (c) an electronic and a printed copy of the Terminal Report; (d) a copy of liquidation reports approved by the University Accountant; and (e) publication in refereed journal (Web of Science, Scopus, CHED accredited journal, etc.).',
          ]),
          clauseHeading('3. PROJECT DURATION/SCHEDULE'),
          clauseParagraph([
            'The entire Project shall run for the duration of ',
            { text: `${durationInWords} (${durationMonths}) months`, bold: true, underline: {} },
            ', beginning in ',
            { text: startDateFormatted, bold: true, underline: {} },
            ' and ending in ',
            { text: endDateFormatted, bold: true, underline: {} },
            '. The Project shall have the following general schedule:',
          ]),
          scheduleTable,
          clauseHeading('4. HONORARIUM'),
          clauseParagraph([
            'For the professional service rendered, ',
            {
              text: isHonorarium ? secondParty : '________________________',
              bold: isHonorarium,
              ...(isHonorarium ? { underline: {} } : {}),
            },
            ', and ',
            {
              text: isHonorarium && coResearchersText ? coResearchersText : '________________________',
              bold: Boolean(isHonorarium && coResearchersText),
              ...(isHonorarium && coResearchersText ? { underline: {} } : {}),
            },
            ' are entitled to receive the amount of Four Thousand Five Hundred Pesos (Php 4,500.00) for the Study Leader, and Two Thousand Pesos (Php 2,000.00) for the Co-Researcher, subject to tax, to be released quarterly starting from ',
            {
              text: isHonorarium ? startDateFormatted : '________________',
              bold: isHonorarium,
              ...(isHonorarium ? { underline: {} } : {}),
            },
            ', after the conduct of quarterly project monitoring. However, payment of honoraria is not allowed for the Study Leader if he/she opts to claim de loading provisions.',
          ]),
          clauseParagraph([
            'The payment of the last quarter’s honorarium shall be released once the project cost is liquidated and a Research Terminal Report is submitted by the Second Party. All unliquidated Project expenses and non-submission of reports shall be used as basis for the recommending approval of the Vice President for RESEL in the Accountability Clearance Form for all faculty members conducting institutional research projects.',
          ]),

          // ==================== PAGE 3 OF 6 ====================
          new Paragraph({ children: [new PageBreak()] }),
          clauseHeading('5. PROJECT COST and SCHEDULE OF RELEASES'),
          clauseParagraph([
            'The Second Party agrees to work within an approved operating budget of ',
            { text: `${budgetInWords} Pesos (Php ${budgetFormatted})`, bold: true, underline: {} },
            '. The funding for Project operations shall be released in accordance with the accounting laws and procedures of the government.',
          ]),
          clauseHeading('6. MANAGEMENT and ADMINISTRATIVE SUPPORT'),
          clauseParagraph([
            'The First Party, through the RDEC and the Administration Office, shall provide the Second Party all the needed administrative support for the attainment of the objectives of the Project and compliance with all expected output and deliverables, including the fulfillment of the liquidation reports.',
          ]),
          clauseHeading('7. LOGISTICS SUPPORT'),
          clauseParagraph([
            'The First Party, through the RDEC, agrees to provide assistance in the procurement of supplies, materials and equipment whenever possible.',
          ]),
          clauseHeading('8. PUBLIC PRESENTATION and PUBLICATION'),
          clauseParagraph([
            'The First Party, through the RDEC, shall provide financial support for the running of the official public presentation after the completion phase of the Project, subject to availability of funds. The date, time, venue, and program for this public presentation shall be negotiated by the Second Party and RDEC.',
          ]),
          clauseParagraph([
            'The First Party retains the right of any presentation and publication resulting from the Project. Furthermore, in any public presentation or publication resulting from the Project, the Second Party is to include the following acknowledgment: ',
            { text: '‘This study is funded by Western Mindanao State University.’', italics: true },
          ]),
          clauseHeading('9. TEACHING DE-LOAD'),
          clauseParagraph([
            'The First Party approves the granting of three (3) units Teaching de-loading to ',
            {
              text: isDeloading ? secondParty : '____________________',
              bold: isDeloading,
              ...(isDeloading ? { underline: {} } : {}),
            },
            ' the First Semester and Second Semester of SY ',
            {
              text: isDeloading ? schoolYear : '____________',
              bold: isDeloading,
              ...(isDeloading ? { underline: {} } : {}),
            },
            ', per BOR Resolution No 170 S. 2015. This de-loading provision shall only be allowed to faculty without existing release time or those with existing release time of six (6) hours or less. In the event that the Second Party prefers to claim payment of the honorarium for the professional services rendered, he/she will not be entitled for Teaching de-loading.',
          ]),
          clauseHeading('10. WORKING RELATIONSHIP'),
          clauseParagraph([
            'The Second Party shall report to the First Party through the RDEC, specifically through the RPDU-Monitoring and Evaluation unit designated for this purpose. In case the Second Party deems it needed, changes in the overall Project design/strategy or the general work plan/schedules or the timetable shall be cleared with the RDEC through the RDEC Director. The First Party may inquire into the progress of the Project through the RDEC Director.',
          ]),
          clauseHeading('11. ACQUISITION OF SUPPLIES AND EQUIPMENT'),
          clauseParagraph([
            'The Second Party shall be responsible for all supplies or equipment acquired for this Project and will be held liable if such supplies or equipment are not in good working condition during the Project duration. The Second Party agrees that these supplies or equipment will be inspected by either the RDEC Director or any member of the RDEC Staff only within the period of Project implementation. All acquired equipment/supplies during the Project implementation shall be subject to government acknowledgment and accountability procedures.',
          ]),

          // ==================== PAGE 4 OF 6 ====================
          new Paragraph({ children: [new PageBreak()] }),
          clauseHeading('12. INTEGRITY CLAUSE'),
          clauseParagraph([
            'It is expected of the Second Party to conduct itself ethically and professionally in the course of the Project. It shall make sure that all the outputs/deliverables comply with established ethical standard.',
          ]),
          clauseHeading('13. INTELLECTUAL PROPERTY (IP) OWNERSHIP'),
          clauseParagraph([
            'Pursuant to Article 5, Sections 1 and 2 of the WMSU IP Policy Manual, which in summary provides that IP Ownership shall be vested upon the University when the work is commissioned by the University or is created at the direction of the University, and if the work is created using funds provided by or through the University for such purpose; therefore, the University shall own the IP that results from the research work.',
          ]),
          clauseParagraph([
            'Upon completion of the research, the Second Party shall submit an accomplished Research/Invention Disclosure Form with a Nondisclosure Agreement to the RDEC through the Intellectual Property Unit (IPU) Coordinator. The Second Party shall also willingly cooperate with the First Party on the submission of other pertinent papers required for the IP Protection Application through the Intellectual Property Office of the Philippines (IPOPHL).',
          ]),
          clauseHeading('14. CONFIDENTIALITY CLAUSE'),
          clauseParagraph([
            'The Second Party is bound to exercise propriety in maintaining the confidentiality of the details of the operation of the entire Project, if only to protect its integrity and welfare. The Second Party must inhibit itself from undertaking any acts inimical to the Project.',
          ]),
          clauseHeading('15. UNUSED FUNDS'),
          clauseParagraph([
            'The Second Party is bound to return all excess and unused funds at the end of the Project or shall not be allowed to utilize unused funds after the approved Project duration unless otherwise used for research utilization or approved by the First Party. Further, if at the end of the Project implementation the Second Party did not utilize more than 70% of the allotted operating budget for non-justifiable reasons, the Second Party shall return half of the total amount received for honorarium to the First Party as pay-back to poor utilization of funds.',
          ]),
          clauseHeading('16. PENALTY CLAUSE'),
          clauseParagraph([
            'The Second Party is bound to return all received honorarium payment or total accumulated salary equivalent for the total release time claimed during the implementation of the project and replace all the logistics provided by the First Party in the event that the former is unable to comply with the scope of the work and submit the expected deliverables contained in this Professional Service Contract.',
          ]),
          clauseParagraph([
            'RDEC also reserves the right to withhold further payment of honorarium if the Proponents were unable to comply with the Project’s expected deliverables and/or other requirements rendered essential to the technical and ethical aspects of the project.',
          ]),
          clauseHeading('17. SUNSET CLAUSE'),
          clauseParagraph([
            'This Professional Service Contract is effectively and automatically terminated upon the submission of final outputs to RDEC as stipulated in Item 2 above.',
          ]),

          // ==================== PAGE 5 OF 6 ====================
          new Paragraph({ children: [new PageBreak()] }),
          clauseHeading('CONFORME:'),
          new Table({
            width: { size: CONTENT_WIDTH, type: WidthType.DXA },
            columnWidths: [Math.floor(CONTENT_WIDTH / 2), CONTENT_WIDTH - Math.floor(CONTENT_WIDTH / 2)],
            rows: [
              new TableRow({
                children: [
                  buildSignatoryCell(firstParty, 'University President', '(First Party)'),
                  buildSignatoryCell(secondParty, 'Study Leader', '(Second Party)'),
                ],
              }),
              ...(coResearcherNames.length > 0
                ? coResearcherNames.map(
                    (coName) =>
                      new TableRow({
                        children: [
                          new TableCell({
                            width: { size: Math.floor(CONTENT_WIDTH / 2), type: WidthType.DXA },
                            borders: noBorder,
                            children: [new Paragraph({})],
                          }),
                          buildSignatoryCell(coName, 'Co-Researcher', '(Second Party)'),
                        ],
                      })
                  )
                : []),
            ],
          }),
          clauseHeading('WITNESSES:'),
          new Table({
            width: { size: CONTENT_WIDTH, type: WidthType.DXA },
            columnWidths: [Math.floor(CONTENT_WIDTH / 2), CONTENT_WIDTH - Math.floor(CONTENT_WIDTH / 2)],
            rows: [
              new TableRow({
                children: [
                  buildSignatoryCell(director, 'Director, RDEC'),
                  buildSignatoryCell(vicePresident, 'Vice President, RESEL'),
                ],
              }),
            ],
          }),

          // ==================== PAGE 6 OF 6 ====================
          new Paragraph({ children: [new PageBreak()] }),
          new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { before: 120, after: 200 },
            children: [
              new TextRun({
                text: 'ACKNOWLEDGEMENT',
                bold: true,
                font: 'Times New Roman',
                size: 24,
              }),
            ],
          }),
          clauseParagraph(['REPUBLIC OF THE PHILIPPINES  )'], 20),
          clauseParagraph(['CITY OF ZAMBOANGA              ) S.S.'], 160),
          clauseParagraph([
            'BEFORE ME, a Notary Public for and in Zamboanga City, on this _____ day of ___________________, personally appeared the following:',
          ]),
          ackTable,
          clauseParagraph([
            'Known to me and known to be the same persons who executed the foregoing Instrument and acknowledged to me that the same is their free and voluntary act and deed.',
          ]),
          clauseParagraph([
            'This instrument, consisting of ',
            { text: 'six (6) pages', bold: true },
            ' including this page whereon this acknowledgement is written, has been signed by the parties and their instrumental witnesses on each and every page hereof.',
          ]),
          clauseParagraph([
            { text: 'WITNESS MY HAND AND SEAL', bold: true },
            ' on the date and place first above written.',
          ]),
          new Paragraph({
            alignment: AlignmentType.RIGHT,
            spacing: { before: 360, after: 40 },
            children: [new TextRun({ text: '____________________________________', font: 'Times New Roman', size: 20 })],
          }),
          new Paragraph({
            alignment: AlignmentType.RIGHT,
            spacing: { after: 200 },
            children: [new TextRun({ text: 'Notary Public', bold: true, font: 'Times New Roman', size: 20 })],
          }),
          clauseParagraph(['Doc. No.  __________;'], 40),
          clauseParagraph(['Page No.  __________;'], 40),
          clauseParagraph(['Book No.  __________;'], 40),
        ],
      },
    ],
  });

  return Packer.toBuffer(doc);
};

module.exports = {
  DOCX_MIME,
  fetchPscAutofillContext,
  buildPscDocx,
};
