const CODES = Object.freeze({
  screening: 'WMSU-RPDU-LET-001.01',
  invitation: 'WMSU-RPDU-LET-003.00',
  certificate: 'WMSU-RPDU-CERT-001.00',
  contract: 'WMSU-RPDU-CA-001.01',
  contractAlt: 'WMSU-RPDU-PSC-001.00',
});

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);

const fullName = (person) => [person.first_name, person.middle_name, person.last_name, person.suffix]
  .filter(Boolean).join(' ');

const numberToWords = (num) => {
  const n = Math.floor(Math.abs(Number(num) || 0));
  if (n === 0) return 'Zero';
  const a = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
  const b = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
  const g = ['', 'Thousand', 'Million', 'Billion'];
  const chunk = (val) => {
    let str = '';
    if (val >= 100) {
      str += a[Math.floor(val / 100)] + ' Hundred ';
      val %= 100;
    }
    if (val >= 20) {
      str += b[Math.floor(val / 10)] + (val % 10 !== 0 ? '-' + a[val % 10] : '') + ' ';
    } else if (val > 0) {
      str += a[val] + ' ';
    }
    return str.trim();
  };
  let words = '';
  let temp = n;
  let groupIdx = 0;
  while (temp > 0) {
    const rem = temp % 1000;
    if (rem > 0) {
      const chunkStr = chunk(rem);
      words = chunkStr + (g[groupIdx] ? ' ' + g[groupIdx] : '') + (words ? ' ' + words : '');
    }
    temp = Math.floor(temp / 1000);
    groupIdx++;
  }
  return words.trim();
};

const renderLetter = ({
  templateCode,
  title,
  recipient,
  letterDate,
  signatories,
  signatures = {},
  screeningDecision,
  screeningReason,
  contractData = {},
}) => {
  const name = escapeHtml(fullName(recipient));
  const project = escapeHtml(title);
  const date = escapeHtml(new Intl.DateTimeFormat('en-PH', {
    month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC',
  }).format(new Date(`${letterDate}T12:00:00Z`)));
  const coordinator = escapeHtml(signatories.coordinator || 'Engr. John Alvarez');
  const director = escapeHtml(signatories.director || 'Dr. Roberto M. Bernardo');
  const vicePresident = escapeHtml(signatories.vicePresident || 'Dr. Joel G. Fernando');
  const isScreening = templateCode === CODES.screening;
  const isCertificate = templateCode === CODES.certificate;
  const isContract = templateCode === CODES.contract || templateCode === CODES.contractAlt;

  if (!Object.values(CODES).includes(templateCode)) throw new Error('Unknown letter template');
  const signatureBlock = (person, role, signature) => `<div class="signatory">${signature ? `<img class="signature-image" src="${escapeHtml(signature)}" alt="">` : ''}<strong>${person}</strong><p>${role}</p></div>`;

  const result = screeningDecision === 'PASS' ? 'PASSED' : 'DID NOT PASS';
  const resultMessage = screeningDecision === 'PASS'
    ? 'You may now proceed with the preparation and submission of the full detailed research proposal using the prescribed institutional template.'
    : `The proposal is not endorsed to proceed to the detailed-proposal stage at this time.${screeningReason ? ` The recorded screening feedback is: ${escapeHtml(screeningReason)}` : ''}`;

  if (isCertificate) {
    const headerHtml = `
      <header>
        <img src="/WMSU.png" alt="WMSU seal">
        <div>
          RESEARCH PROJECT DEVELOPMENT UNIT<br>
          Research Development and Evaluation Center<br>
          Office of the Vice President for Research, Extension Services &amp; External Linkages<br>
          <strong>WESTERN MINDANAO STATE UNIVERSITY</strong>
        </div>
        <img src="/RDEC-WMSU.png" alt="RDEC seal">
      </header>`;

    const body = `
      <h1 style="text-align:center;font-size:16pt;margin:18mm 0 10mm;text-transform:uppercase;letter-spacing:0.04em">CERTIFICATE OF TECHNICAL REVIEW</h1>
      <p style="text-align:justify;line-height:1.8;text-indent:10mm">This is to certify that the study proposal for institutional grant entitled <strong>“${project}”</strong> has been granted Technical Review Clearance by the RPDU Technical Working Group (TWG). Further, this paper was revised by the proponents in accordance with the recommendations of the TWG.</p>
      <p style="text-align:justify;line-height:1.8;text-indent:10mm;margin-top:6mm">This certification is issued on ${date} at the RPDU, University Research Center, Western Mindanao State University, Zamboanga City, Philippines.</p>
      
      <div class="signature" style="margin-top:20mm">
        ${signatureBlock(coordinator, 'Coordinator, Research Project Development Unit', signatures.coordinator)}
      </div>

      <footer style="margin-top:28mm;font:8.5pt/1.5 Arial,sans-serif;text-align:center;color:#444">
        <p>2nd Floor, University Research Center Bldg., Normal Rd., Baliwasan, Zamboanga City, Philippines<br>E-mail: rdec.wmsu@gmail.com / Tel. No. (062) 955-4814</p>
        <p style="margin-top:2mm;font-weight:bold">${CODES.certificate}</p>
      </footer>`;

    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(templateCode)}</title><style>
      @page{size:A4;margin:18mm 20mm}body{font:10.5pt/1.4 Georgia,'Times New Roman',serif;color:#171717;max-width:170mm;margin:0 auto;padding:18mm 20mm;background:white}header{display:grid;grid-template-columns:18mm 1fr 18mm;align-items:center;gap:5mm;margin-bottom:14mm;text-align:center;font:9pt/1.35 Arial,sans-serif}header img{display:block;width:18mm;height:18mm;object-fit:contain}header strong{display:block;font-size:11pt;letter-spacing:.04em}p{margin:0 0 .8em}ul{padding-left:2em;margin-top:0}.signature{margin-top:10mm}.signatory{margin-top:6mm}.signature-image{display:block;width:50mm;height:12mm;margin:0 0 -1mm 3mm;object-fit:contain;object-position:left bottom}.signature strong, .signatory strong{display:block;width:max-content;min-width:55mm;padding:0 3mm 1mm;border-bottom:1px solid #171717;font-weight:700;text-transform:uppercase}.note{margin-top:6mm}@media print{body{padding:0;max-width:none}}
      @media screen and (max-width:600px){body{padding:6mm}header{grid-template-columns:10mm 1fr 10mm;gap:2mm;margin-bottom:6mm;font-size:7pt}header img{width:10mm;height:10mm}header strong{font-size:8pt}h1{font-size:14pt!important;margin:8mm 0!important}.signature strong{width:auto;min-width:0}}
    </style></head><body>${headerHtml}${body}</body></html>`;
  }

  if (isContract) {
    // Official WMSU PSC parameters conforming to 11 PSC.docx.pdf (6 pages, 17 sections)
    const officialDocCode = 'WMSU-RPDU-CA-001.01';
    const contractNumber = escapeHtml(contractData?.contractNumber || 'PSC-2026-112');
    const rawBudget = Number(contractData?.contractAmount || 180000);
    const budgetFormatted = rawBudget.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const budgetInWords = numberToWords(rawBudget);

    const rawDuration = parseInt(contractData?.durationMonths || '12', 10) || 12;
    const durationInWords = numberToWords(rawDuration);
    const durationMonths = String(rawDuration);

    const startDateFormatted = escapeHtml(contractData?.startDate || date);
    const endDateFormatted = escapeHtml(contractData?.endDate || 'October 08, 2027');
    const schoolYear = escapeHtml(contractData?.schoolYear || '2026–2027');

    const firstParty = escapeHtml(signatories.firstParty || 'Dr. Ma. Carla A. Ochotorena');
    const secondParty = escapeHtml(signatories.secondParty || name);
    const collegeDepartment = escapeHtml(contractData?.collegeDepartment || 'College of Science and Mathematics');
    const coResearchersRaw = (contractData?.coResearchers || '').trim();
    const coResearchersText = escapeHtml(coResearchersRaw);

    // Compensation logic: 'deloading' vs 'honorarium'
    const arrangement = String(contractData?.compensationArrangement || '').toLowerCase();
    const isDeloading = arrangement.includes('deload') || arrangement.includes('de-load');

    const pageHeader = (pageNum) => `
      <div class="psc-header">
        <div class="psc-header-grid">
          <img class="psc-logo" src="/WMSU.png" alt="WMSU Seal">
          <div class="psc-header-titles">
            <span class="univ-office">Research Development and Evaluation Center</span>
            <span class="univ-division">Office of the Vice President for RESEARCH, EXTENSION SERVICES &amp; EXTERNAL LINKAGES</span>
            <span class="univ-name">WESTERN MINDANAO STATE UNIVERSITY</span>
            <span class="univ-address">2nd Floor, University Research Center Bldg., Normal Rd., Baliwasan, Zamboanga City</span>
          </div>
          <img class="psc-logo" src="/RDEC-WMSU.png" alt="RDEC Seal">
        </div>
      </div>`;

    const pageFooter = (pageNum) => `
      <div class="psc-footer">
        <div class="psc-footer-content">
          <span>RPDU Document Page ${pageNum} of 6</span>
          <span>Effectivity Date: 02 Jan 2023</span>
          <span>Doc. Ref.: ${officialDocCode}</span>
        </div>
      </div>`;

    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Professional Service Contract - ${officialDocCode}</title>
  <style>
    @page {
      size: A4 portrait;
      margin: 12mm 15mm;
    }
    * {
      box-sizing: border-box;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    body {
      font-family: 'Times New Roman', Times, Georgia, serif;
      font-size: 10pt;
      line-height: 1.45;
      color: #111;
      background: #f1f5f9;
      margin: 0;
      padding: 16px 0;
    }
    .psc-container {
      max-width: 210mm;
      margin: 0 auto;
    }
    .psc-page {
      position: relative;
      background: #ffffff;
      width: 210mm;
      min-height: 297mm;
      margin: 0 auto 20px auto;
      padding: 18mm 20mm 18mm 20mm;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      box-shadow: 0 4px 14px rgba(0,0,0,0.08);
      page-break-after: always;
      break-after: page;
    }
    .psc-page:last-child {
      page-break-after: auto;
      break-after: auto;
    }
    .psc-content {
      flex: 1;
      text-align: justify;
    }
    .psc-header {
      margin-bottom: 6mm;
      padding-bottom: 3mm;
      border-bottom: 1.5px solid #0f172a;
    }
    .psc-header-grid {
      display: grid;
      grid-template-columns: 18mm 1fr 18mm;
      align-items: center;
      gap: 4mm;
      text-align: center;
    }
    .psc-logo {
      width: 18mm;
      height: 18mm;
      object-fit: contain;
      margin: 0 auto;
    }
    .psc-header-titles {
      display: flex;
      flex-direction: column;
      line-height: 1.25;
    }
    .univ-office {
      font-size: 9.5pt;
      font-weight: 600;
      letter-spacing: 0.02em;
    }
    .univ-division {
      font-size: 7.5pt;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: #334155;
    }
    .univ-name {
      font-size: 11pt;
      font-weight: 700;
      letter-spacing: 0.05em;
      margin-top: 1mm;
      color: #0f172a;
    }
    .univ-address {
      font-size: 7.5pt;
      color: #475569;
    }
    .psc-doc-title {
      text-align: center;
      margin: 4mm 0 5mm 0;
    }
    .psc-doc-title h1 {
      font-size: 13.5pt;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      margin: 0;
      color: #0f172a;
    }
    .psc-doc-meta {
      font-size: 8.5pt;
      margin-top: 1mm;
      color: #334155;
      font-style: italic;
    }
    .psc-preamble {
      font-size: 9.8pt;
      line-height: 1.5;
      margin-bottom: 3.5mm;
    }
    .psc-clause-heading {
      font-weight: 700;
      font-size: 9.8pt;
      text-transform: uppercase;
      letter-spacing: 0.03em;
      margin-top: 3.5mm;
      margin-bottom: 1.5mm;
      color: #0f172a;
    }
    .psc-clause-p {
      font-size: 9.5pt;
      line-height: 1.45;
      margin: 0 0 2.5mm 0;
      text-align: justify;
    }
    .psc-footnote {
      font-size: 7.5pt;
      line-height: 1.35;
      color: #475569;
      border-top: 0.5px solid #cbd5e1;
      padding-top: 2mm;
      margin-top: 4mm;
    }
    .psc-schedule-table {
      width: 100%;
      border-collapse: collapse;
      margin: 3mm 0 4mm 0;
      font-size: 8.8pt;
    }
    .psc-schedule-table th, .psc-schedule-table td {
      border: 1px solid #334155;
      padding: 2mm 3mm;
      vertical-align: top;
    }
    .psc-schedule-table th {
      background: #f8fafc;
      font-weight: 700;
      text-align: center;
    }
    .psc-conforme-block {
      margin-top: 5mm;
    }
    .psc-signatures-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10mm;
      margin-top: 4mm;
    }
    .psc-signatory {
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
      margin-bottom: 4mm;
    }
    .psc-sig-img {
      height: 14mm;
      width: auto;
      max-width: 45mm;
      object-fit: contain;
      margin-bottom: -2mm;
    }
    .psc-sig-line {
      width: 100%;
      border-bottom: 1.5px solid #0f172a;
      margin-bottom: 1.5mm;
      padding-bottom: 1mm;
      font-weight: 700;
      text-transform: uppercase;
      font-size: 9.5pt;
    }
    .psc-sig-role {
      font-size: 8.5pt;
      line-height: 1.3;
      margin: 0;
      color: #1e293b;
    }
    .psc-sig-date {
      font-size: 8.5pt;
      margin-top: 2mm;
      font-style: italic;
      color: #334155;
    }
    .ack-table {
      width: 100%;
      border-collapse: collapse;
      margin: 4mm 0 5mm 0;
      font-size: 9pt;
    }
    .ack-table th, .ack-table td {
      border: 1px solid #475569;
      padding: 2.5mm 3.5mm;
      text-align: left;
    }
    .ack-table th {
      background: #f1f5f9;
      font-weight: 700;
      text-align: center;
    }
    .notary-box {
      margin-top: 8mm;
      font-size: 9pt;
      line-height: 1.6;
    }
    .psc-footer {
      border-top: 1px solid #cbd5e1;
      padding-top: 2mm;
      margin-top: 4mm;
    }
    .psc-footer-content {
      display: flex;
      justify-content: space-between;
      font-size: 7.5pt;
      color: #64748b;
      font-family: Arial, sans-serif;
    }
    @media print {
      body {
        background: transparent;
        padding: 0;
      }
      .psc-page {
        margin: 0;
        box-shadow: none;
        width: 100%;
        min-height: 100vh;
        padding: 12mm 15mm;
      }
    }
  </style>
</head>
<body>
<div class="psc-container">

  <!-- PAGE 1 OF 6 -->
  <div class="psc-page">
    ${pageHeader(1)}
    <div class="psc-content">
      <div class="psc-doc-title">
        <h1>PROFESSIONAL SERVICE CONTRACT</h1>
        <div class="psc-doc-meta">[ Document Ref. No.: <strong>${officialDocCode}</strong> &nbsp;|&nbsp; Tracking: <strong>${contractNumber}</strong> ]<sup>1</sup></div>
      </div>

      <div class="psc-preamble">
        <p>This Professional Service contract is entered into by and between:</p>
        <p style="margin-left: 4mm;">
          <strong>Western Mindanao State University (WMSU)</strong>, a state institution of higher learning established by virtue of laws of the Republic of the Philippines, with principal office at Normal Rd., Baliwasan, Zamboanga City, represented in this act by its President, <strong>${firstParty}</strong>, hereinafter referred to as the <strong>“First Party”</strong>.
        </p>
        <p style="text-align: center; font-weight: bold; margin: 2mm 0;">and</p>
        <p style="margin-left: 4mm;">
          The Study Leader <strong>${secondParty}</strong>, of legal age, a Filipino citizen, and currently a faculty member of ${collegeDepartment}${coResearchersText ? `, and Co-Researcher(s) ${coResearchersText}` : ''}, hereinafter [jointly] referred to as the <strong>“Second Party”</strong>.
        </p>
        <p style="margin-top: 3mm;">
          WMSU and <strong>${secondParty}</strong>${coResearchersText ? `, and ${coResearchersText}` : ''} may be referred to collectively as the <strong>“Parties”</strong>.
        </p>
      </div>

      <div class="psc-clause-heading">WITNESSES THAT:</div>
      <p class="psc-clause-p"><strong>WHEREAS</strong>, the First Party endeavors to expand the frontiers of knowledge and its uses to society through research;</p>
      <p class="psc-clause-p"><strong>WHEREAS</strong>, the First Party provides financial and administrative support in the implementation of Research and Development (R&amp;D) programs and activities;</p>
      <p class="psc-clause-p"><strong>WHEREAS</strong>, the First Party through the Research Development and Evaluation Center (RDEC) is committed to the generation of new, timely, accurate and relevant knowledge and information through quality research activities;</p>
      <p class="psc-clause-p"><strong>WHEREAS</strong>, the First Party through RDEC supervises timely delivery of all expected institutional research Project outputs;</p>
      <p class="psc-clause-p"><strong>WHEREAS</strong>, the First Party has approved the implementation of the Project entitled <strong>“${project}”</strong> herein referred to as the Project;</p>
      <p class="psc-clause-p"><strong>WHEREAS</strong>, the Second Party has signified interest to implement the Project;</p>

      <div class="psc-footnote">
        <p style="margin: 0 0 1mm 0;"><sup>1</sup> To be notarized, with one copy for each proponent, the University President, the RDEC-RPDU Staff, and University Accountant, and two copies for the notary public.</p>
        <p style="margin: 0;">*c is for the cluster of the institutional research that can be c1 for S&amp;T Projects, c2 for educational research, c3 for social science Projects and c4 for others; s is 1 for Projects to start during the first semester, 2 for the second semester, and 3 for summer; y is the academic year; and n is the number representing the order of the Project's approval in the academic year.</p>
      </div>
    </div>
    ${pageFooter(1)}
  </div>

  <!-- PAGE 2 OF 6 -->
  <div class="psc-page">
    ${pageHeader(2)}
    <div class="psc-content">
      <p style="margin-bottom: 3.5mm;"><strong>NOW, THEREFORE</strong>, for and in consideration of the above premises and the mutual covenants and stipulations herein set forth, the Parties mutually agree on the following:</p>

      <div class="psc-clause-heading">1. SCOPE OF WORK</div>
      <p class="psc-clause-p">The Second Party shall primarily be responsible as proponents for the description of the Project, objectives, major component tasks and the entire completion process of the Project attached in this contract.</p>

      <div class="psc-clause-heading">2. EXPECTED OUTPUTS</div>
      <p class="psc-clause-p">The Second Party shall carry out the Project entitled <strong>“${project}”</strong>. The Second Party shall submit to the RPDU Staff in RDEC the following: (a) quarterly progress reports; (b) quarterly narrative reports; (c) an electronic and a printed copy of the Terminal Report; (d) a copy of liquidation reports approved by the University Accountant; and (e) publication in refereed journal (Web of Science, Scopus, CHED accredited journal, etc.).</p>

      <div class="psc-clause-heading">3. PROJECT DURATION/SCHEDULE</div>
      <p class="psc-clause-p">The entire Project shall run for the duration of <strong>${durationInWords} (${durationMonths}) months</strong>, beginning in <strong>${startDateFormatted}</strong> and ending in <strong>${endDateFormatted}</strong>. The Project shall have the following general schedule:</p>

      <table class="psc-schedule-table">
        <thead>
          <tr>
            <th style="width: 65%;">Phase / Stage of Work / Activities</th>
            <th style="width: 35%;">Month and Year</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td><strong>Phase I:</strong> Project Inception, TWG Refinement, Instrument Finalization &amp; Preliminary Setup</td>
            <td style="text-align: center;">Month 1 – Month 3 (${startDateFormatted})</td>
          </tr>
          <tr>
            <td><strong>Phase II:</strong> Field Investigation, Data Collection, Experimental Trials &amp; Progress Review</td>
            <td style="text-align: center;">Month 4 – Month 7</td>
          </tr>
          <tr>
            <td><strong>Phase III:</strong> Data Consolidation, Statistical Evaluation &amp; Quarterly Narrative Reporting</td>
            <td style="text-align: center;">Month 8 – Month 10</td>
          </tr>
          <tr>
            <td><strong>Phase IV:</strong> Terminal Report Preparation, Final Financial Liquidation &amp; Journal Manuscript Submission</td>
            <td style="text-align: center;">Month 11 – Month ${durationMonths} (${endDateFormatted})</td>
          </tr>
        </tbody>
      </table>

      <div class="psc-clause-heading">4. HONORARIUM</div>
      ${isDeloading ? `
        <p class="psc-clause-p">Pursuant to the chosen compensation arrangement, the Study Leader <strong>(${secondParty})</strong> has opted to claim <strong>Teaching De-loading provisions</strong> under Section 9 hereof. In accordance with the governing WMSU Professional Service Contract rules, <strong>payment of honoraria is not allowed for the Study Leader if he/she opts to claim de-loading provisions</strong>. Accordingly, no Study Leader honorarium shall be payable under this contract.</p>
        ${coResearchersText ? `<p class="psc-clause-p">Co-Researcher(s) <strong>${coResearchersText}</strong> are entitled to receive the amount of <strong>Two Thousand Pesos (Php 2,000.00)</strong> each for the professional service rendered, subject to tax, to be released quarterly starting from ${startDateFormatted}, after the conduct of quarterly project monitoring.</p>` : ''}
      ` : `
        <p class="psc-clause-p">For the professional service rendered, <strong>${secondParty}</strong>${coResearchersText ? `, and ${coResearchersText}` : ''} are entitled to receive the amount of <strong>Four Thousand Five Hundred Pesos (Php 4,500.00)</strong> for the Study Leader, and <strong>Two Thousand Pesos (Php 2,000.00)</strong> for each Co-Researcher, subject to tax, to be released quarterly starting from <strong>${startDateFormatted}</strong>, after the conduct of quarterly project monitoring. However, payment of honoraria is not allowed for the Study Leader if he/she opts to claim de-loading provisions.</p>
      `}
      <p class="psc-clause-p">The payment of the last quarter’s honorarium shall be released once the project cost is liquidated and a Research Terminal Report is submitted by the Second Party. All unliquidated Project expenses and non-submission of reports shall be used as basis for the recommending approval of the Vice President for RESEL in the Accountability Clearance Form for all faculty members conducting institutional research projects.</p>
    </div>
    ${pageFooter(2)}
  </div>

  <!-- PAGE 3 OF 6 -->
  <div class="psc-page">
    ${pageHeader(3)}
    <div class="psc-content">
      <div class="psc-clause-heading">5. PROJECT COST and SCHEDULE OF RELEASES</div>
      <p class="psc-clause-p">The Second Party agrees to work within an approved operating budget of <strong>${budgetInWords} Pesos (Php ${budgetFormatted})</strong>. The funding for Project operations shall be released in accordance with the accounting laws and procedures of the government.</p>

      <div class="psc-clause-heading">6. MANAGEMENT and ADMINISTRATIVE SUPPORT</div>
      <p class="psc-clause-p">The First Party, through the RDEC and the Administration Office, shall provide the Second Party all the needed administrative support for the attainment of the objectives of the Project and compliance with all expected output and deliverables, including the fulfillment of the liquidation reports.</p>

      <div class="psc-clause-heading">7. LOGISTICS SUPPORT</div>
      <p class="psc-clause-p">The First Party, through the RDEC, agrees to provide assistance in the procurement of supplies, materials and equipment whenever possible.</p>

      <div class="psc-clause-heading">8. PUBLIC PRESENTATION and PUBLICATION</div>
      <p class="psc-clause-p">The First Party, through the RDEC, shall provide financial support for the running of the official public presentation after the completion phase of the Project, subject to availability of funds. The date, time, venue, and program for this public presentation shall be negotiated by the Second Party and RDEC.</p>
      <p class="psc-clause-p">The First Party retains the right of any presentation and publication resulting from the Project. Furthermore, in any public presentation or publication resulting from the Project, the Second Party is to include the following acknowledgment: <em>‘This study is funded by Western Mindanao State University.’</em></p>

      <div class="psc-clause-heading">9. TEACHING DE-LOAD</div>
      ${isDeloading ? `
        <p class="psc-clause-p">The First Party approves the granting of <strong>three (3) units Teaching de-loading</strong> to <strong>${secondParty}</strong> the First Semester and Second Semester of <strong>SY ${schoolYear}</strong>, per <strong>BOR Resolution No. 170 S. 2015</strong>. This de-loading provision shall only be allowed to faculty without existing release time or those with existing release time of six (6) hours or less. In the event that the Second Party prefers to claim payment of the honorarium for the professional services rendered, he/she will not be entitled for Teaching de-loading.</p>
      ` : `
        <p class="psc-clause-p">The Second Party having opted to claim payment of the faculty research honorarium for the professional services rendered under Section 4 hereof, will not be entitled for Teaching de-loading per BOR Resolution No. 170 S. 2015 and established university regulations.</p>
      `}

      <div class="psc-clause-heading">10. WORKING RELATIONSHIP</div>
      <p class="psc-clause-p">The Second Party shall report to the First Party through the RDEC, specifically through the RPDU-Monitoring and Evaluation unit designated for this purpose. In case the Second Party deems it needed, changes in the overall Project design/strategy or the general work plan/schedules or the timetable shall be cleared with the RDEC through the RDEC Director. The First Party may inquire into the progress of the Project through the RDEC Director.</p>

      <div class="psc-clause-heading">11. ACQUISITION OF SUPPLIES AND EQUIPMENT</div>
      <p class="psc-clause-p">The Second Party shall be responsible for all supplies or equipment acquired for this Project and will be held liable if such supplies or equipment are not in good working condition during the Project duration. The Second Party agrees that these supplies or equipment will be inspected by either the RDEC Director or any member of the RDEC Staff only within the period of Project implementation. All acquired equipment/supplies during the Project implementation shall be subject to government acknowledgment and accountability procedures.</p>
    </div>
    ${pageFooter(3)}
  </div>

  <!-- PAGE 4 OF 6 -->
  <div class="psc-page">
    ${pageHeader(4)}
    <div class="psc-content">
      <div class="psc-clause-heading">12. INTEGRITY CLAUSE</div>
      <p class="psc-clause-p">It is expected of the Second Party to conduct itself ethically and professionally in the course of the Project. It shall make sure that all the outputs/deliverables comply with established ethical standard.</p>

      <div class="psc-clause-heading">13. INTELLECTUAL PROPERTY (IP) OWNERSHIP</div>
      <p class="psc-clause-p">Pursuant to Article 5, Sections 1 and 2 of the WMSU IP Policy Manual, which in summary provides that IP Ownership shall be vested upon the University when the work is commissioned by the University or is created at the direction of the University, and if the work is created using funds provided by or through the University for such purpose; therefore, the University shall own the IP that results from the research work.</p>
      <p class="psc-clause-p">Upon completion of the research, the Second Party shall submit an accomplished Research/Invention Disclosure Form with a Nondisclosure Agreement to the RDEC through the Intellectual Property Unit (IPU) Coordinator. The Second Party shall also willingly cooperate with the First Party on the submission of other pertinent papers required for the IP Protection Application through the Intellectual Property Office of the Philippines (IPOPHL).</p>

      <div class="psc-clause-heading">14. CONFIDENTIALITY CLAUSE</div>
      <p class="psc-clause-p">The Second Party is bound to exercise propriety in maintaining the confidentiality of the details of the operation of the entire Project, if only to protect its integrity and welfare. The Second Party must inhibit itself from undertaking any acts inimical to the Project.</p>

      <div class="psc-clause-heading">15. UNUSED FUNDS</div>
      <p class="psc-clause-p">The Second Party is bound to return all excess and unused funds at the end of the Project or shall not be allowed to utilize unused funds after the approved Project duration unless otherwise used for research utilization or approved by the First Party. Further, if at the end of the Project implementation the Second Party did not utilize more than 70% of the allotted operating budget for non-justifiable reasons, the Second Party shall return half of the total amount received for honorarium to the First Party as pay-back to poor utilization of funds.</p>

      <div class="psc-clause-heading">16. PENALTY CLAUSE</div>
      <p class="psc-clause-p">The Second Party is bound to return all received honorarium payment or total accumulated salary equivalent for the total release time claimed during the implementation of the project and replace all the logistics provided by the First Party in the event that the former is unable to comply with the scope of the work and submit the expected deliverables contained in this Professional Service Contract.</p>
      <p class="psc-clause-p">RDEC also reserves the right to withhold further payment of honorarium if the Proponents were unable to comply with the Project’s expected deliverables and/or other requirements rendered essential to the technical and ethical aspects of the project.</p>

      <div class="psc-clause-heading">17. SUNSET CLAUSE</div>
      <p class="psc-clause-p">This Professional Service Contract is effectively and automatically terminated upon the submission of final outputs to RDEC as stipulated in Item 2 above.</p>
    </div>
    ${pageFooter(4)}
  </div>

  <!-- PAGE 5 OF 6 -->
  <div class="psc-page">
    ${pageHeader(5)}
    <div class="psc-content">
      <div class="psc-conforme-block">
        <div style="font-weight: 700; font-size: 11pt; margin-bottom: 2mm;">CONFORME:</div>
        
        <div class="psc-signatures-grid">
          <div class="psc-signatory">
            ${signatures.firstParty ? `<img class="psc-sig-img" src="${escapeHtml(signatures.firstParty)}" alt="Signature">` : '<div style="height: 14mm;"></div>'}
            <div class="psc-sig-line">${firstParty}</div>
            <p class="psc-sig-role">University President<br><strong>(First Party)</strong></p>
            <div class="psc-sig-date">Date: ________________________</div>
          </div>

          <div class="psc-signatory">
            ${signatures.secondParty ? `<img class="psc-sig-img" src="${escapeHtml(signatures.secondParty)}" alt="Signature">` : '<div style="height: 14mm;"></div>'}
            <div class="psc-sig-line">${secondParty}</div>
            <p class="psc-sig-role">Study Leader<br><strong>(Second Party)</strong></p>
            <div class="psc-sig-date">Date: ________________________</div>
          </div>
        </div>

        ${coResearchersText ? `
          <div class="psc-signatures-grid" style="margin-top: 6mm;">
            <div class="psc-signatory">
              <div style="height: 14mm;"></div>
              <div class="psc-sig-line">${coResearchersText}</div>
              <p class="psc-sig-role">Co-Researcher<br><strong>(Second Party)</strong></p>
              <div class="psc-sig-date">Date: ________________________</div>
            </div>
            <div></div>
          </div>
        ` : ''}

        <div style="font-weight: 700; font-size: 11pt; margin-top: 8mm; margin-bottom: 2mm;">WITNESSES:</div>
        
        <div class="psc-signatures-grid">
          <div class="psc-signatory">
            ${signatures.director ? `<img class="psc-sig-img" src="${escapeHtml(signatures.director)}" alt="Signature">` : '<div style="height: 14mm;"></div>'}
            <div class="psc-sig-line">${director}</div>
            <p class="psc-sig-role">Director, RDEC</p>
            <div class="psc-sig-date">Date: ________________________</div>
          </div>

          <div class="psc-signatory">
            ${signatures.coordinator ? `<img class="psc-sig-img" src="${escapeHtml(signatures.coordinator)}" alt="Signature">` : '<div style="height: 14mm;"></div>'}
            <div class="psc-sig-line">${coordinator}</div>
            <p class="psc-sig-role">Coordinator, RPDU / VP RESEL</p>
            <div class="psc-sig-date">Date: ________________________</div>
          </div>
        </div>
      </div>
    </div>
    ${pageFooter(5)}
  </div>

  <!-- PAGE 6 OF 6 -->
  <div class="psc-page">
    ${pageHeader(6)}
    <div class="psc-content">
      <div style="text-align: center; margin-bottom: 4mm;">
        <h2 style="font-size: 12pt; font-weight: 700; letter-spacing: 0.05em; margin: 0; text-transform: uppercase;">ACKNOWLEDGEMENT</h2>
      </div>

      <div style="font-size: 9.5pt; margin-bottom: 4mm;">
        <p style="margin: 0;">REPUBLIC OF THE PHILIPPINES &nbsp;)&nbsp;</p>
        <p style="margin: 0;">CITY OF ZAMBOANGA &nbsp; &nbsp; &nbsp; &nbsp; &nbsp; &nbsp; &nbsp;) S.S.</p>
      </div>

      <p class="psc-clause-p">
        BEFORE ME, a Notary Public for and in Zamboanga City, on this _____ day of ___________________, 2026, personally appeared the following:
      </p>

      <table class="ack-table">
        <thead>
          <tr>
            <th style="width: 40%;">Name</th>
            <th style="width: 35%;">Competent Evidence of Identity / ID No.</th>
            <th style="width: 25%;">Signature</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td><strong>${firstParty}</strong></td>
            <td>WMSU Employee ID No. ____________</td>
            <td style="text-align: center;">${signatures.firstParty ? '<span style="font-size: 8pt; color: #166534;">[Signed Electronically]</span>' : '________________'}</td>
          </tr>
          <tr>
            <td><strong>${secondParty}</strong></td>
            <td>PRC / WMSU ID No. ____________</td>
            <td style="text-align: center;">${signatures.secondParty ? '<span style="font-size: 8pt; color: #166534;">[Signed Electronically]</span>' : '________________'}</td>
          </tr>
          <tr>
            <td><strong>${director}</strong></td>
            <td>WMSU Employee ID No. ____________</td>
            <td style="text-align: center;">${signatures.director ? '<span style="font-size: 8pt; color: #166534;">[Signed Electronically]</span>' : '________________'}</td>
          </tr>
          <tr>
            <td><strong>${coordinator}</strong></td>
            <td>WMSU Employee ID No. ____________</td>
            <td style="text-align: center;">${signatures.coordinator ? '<span style="font-size: 8pt; color: #166534;">[Signed Electronically]</span>' : '________________'}</td>
          </tr>
        </tbody>
      </table>

      <p class="psc-clause-p" style="margin-top: 4mm;">
        Known to me and known to be the same persons who executed the foregoing Instrument and acknowledged to me that the same is their free and voluntary act and deed.
      </p>

      <p class="psc-clause-p">
        This instrument, consisting of <strong>six (6) pages</strong> including this page whereon this acknowledgement is written, has been signed by the parties and their instrumental witnesses on each and every page hereof.
      </p>

      <p class="psc-clause-p" style="margin-top: 4mm;">
        <strong>WITNESS MY HAND AND SEAL</strong> on the date and place first above written.
      </p>

      <div class="notary-box">
        <div style="float: right; text-align: left; width: 60mm; border-top: 1px solid #111; padding-top: 2mm; margin-top: 8mm;">
          <strong>Notary Public</strong><br>
          <span style="font-size: 8pt; color: #475569;">Until December 31, 2026</span>
        </div>
        <div style="clear: both;"></div>
        <div style="margin-top: 6mm;">
          Doc. No. &nbsp;__________;<br>
          Page No. &nbsp;__________;<br>
          Book No. &nbsp;__________;<br>
          Series of &nbsp;2026.
        </div>
      </div>
    </div>
    ${pageFooter(6)}
  </div>

</div>
</body>
</html>`;
  }

  // Letters (Screening, Invitation)
  const headerHtml = `
    <header>
      <img src="/WMSU.png" alt="WMSU seal">
      <div>
        Research Project Development Unit<br>
        Office of the Vice President for Research, Extension Services &amp; External Linkages<br>
        <strong>WESTERN MINDANAO STATE UNIVERSITY</strong>
      </div>
      <img src="/RDEC-WMSU.png" alt="RDEC seal">
    </header>`;

  const body = `
    <p>Date: ${date}</p><br><p>${name}<br>Western Mindanao State University</p><br><p>Dear ${name}:</p>
    ${isScreening ? `
      <p>Greetings!</p>
      <p>This has reference to your concept proposal entitled “${project}” submitted to the Research Development and Evaluation Center (RDEC) for possible funding.</p>
      <p>The proposal underwent preliminary screening and validation by the Research Project Development Unit. We are writing to inform you that your proposal <strong>${result}</strong> the preliminary screening.</p>
      <p>${resultMessage}</p>
      <p>Should you need clarification regarding the result, please coordinate with RDEC-RPDU.</p>
    ` : `
      <p>In recognition of your track record in research and publication, I wish to invite you as Technical Reviewer for the research proposal entitled “${project}” which was endorsed to Research Development and Evaluation Center (RDEC) for funding.</p>
      <p>As a technical reviewer, you are requested to perform the following:</p>
      <ul><li>evaluate/review the proposal using the Proposal Assessment Form (PAF);</li><li>return the reviewed proposal and the filled out PAF within fourteen (14) days starting from date of receipt of the same. However, if there is a need for you to extend the time to review, please inform us; and</li><li>keep the reviews confidential and adhere to double blind reviewing protocol.</li></ul>
      <p>Your acceptance to this invitation is an index of your interest to help authors improve their proposals through constructive suggestions/recommendations that specify ways to fix major weaknesses of the proposal.</p>
      <p>In return and in grateful appreciation and acknowledgement of your valuable services for technically reviewing the project proposal, the RDEC shall award you Certificate of Recognition and Two Thousand Pesos (Php 2,000.00) as incentives.</p>
      <p>We are looking forward to your positive response for a fruitful partnership in our common interest to deliver quality research in a global perspective.</p>
      <p>Attached herewith are the Project Proposal and Proposal Assessment Form.</p>
      <p>Thank you very much.</p>
    `}
    <div class="signature">
      <p>Respectfully yours,</p>
      ${signatureBlock(coordinator, 'Coordinator, RPDU', signatures.coordinator)}
      <p class="note">${isScreening ? 'Noted:' : 'Noted by:'}</p>
      ${signatureBlock(director, 'Director, RDEC', signatures.director)}
      ${isScreening ? signatureBlock(vicePresident, 'Vice President, RESEL', signatures.vicePresident) : ''}
    </div>`;

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(templateCode)}</title><style>
    @page{size:A4;margin:18mm 20mm}body{font:10.5pt/1.4 Georgia,'Times New Roman',serif;color:#171717;max-width:170mm;margin:0 auto;padding:18mm 20mm;background:white}header{display:grid;grid-template-columns:18mm 1fr 18mm;align-items:center;gap:5mm;margin-bottom:14mm;text-align:center;font:9pt/1.35 Arial,sans-serif}header img{display:block;width:18mm;height:18mm;object-fit:contain}header strong{display:block;font-size:11pt;letter-spacing:.04em}p{margin:0 0 .8em}ul{padding-left:2em;margin-top:0}.signature{margin-top:10mm}.signatory{margin-top:6mm}.signature-image{display:block;width:50mm;height:12mm;margin:0 0 -1mm 3mm;object-fit:contain;object-position:left bottom}.signature strong, .signatory strong{display:block;width:max-content;min-width:55mm;padding:0 3mm 1mm;border-bottom:1px solid #171717;font-weight:700;text-transform:uppercase}.note{margin-top:6mm}@media print{body{padding:0;max-width:none}}
  </style></head><body>
    ${headerHtml}
    ${body}
  </body></html>`;
};

module.exports = { CODES, escapeHtml, fullName, renderLetter };
