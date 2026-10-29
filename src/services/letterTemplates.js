const { renderClearanceContract } = require('./clearanceContractTemplates');

const CODES = Object.freeze({
  screening: 'WMSU-RPDU-LET-001.01',
  invitation: 'WMSU-RPDU-LET-003.00',
  certificate: 'WMSU-RPDU-CERT-001.00',
  contract: 'WMSU-RPDU-CA-001.01',
  contractAlt: 'WMSU-RPDU-PSC-001.00',
  enBanc: 'EN_BANC_NOTICE',
  aihrPass: 'AIHR_PASS_NOTICE',
});

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);

const fullName = (person) => [person?.first_name, person?.middle_name, person?.last_name, person?.suffix]
  .filter(Boolean).join(' ');

const signatureBlock = (person, role, signature) => `<div class="signatory">${signature ? `<img class="signature-image" src="${escapeHtml(signature)}" alt="">` : ''}<strong>${person}</strong><p>${role}</p></div>`;

const formatDate = (letterDate) => escapeHtml(new Intl.DateTimeFormat('en-PH', {
  month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC',
}).format(new Date(`${letterDate}T12:00:00Z`)));

const renderOfficialLetter = ({
  templateCode,
  title,
  recipient,
  letterDate,
  signatories = {},
  signatures = {},
  omitUnrecordedSignatories = false,
  screeningDecision,
  screeningReason,
}) => {
  const name = escapeHtml(fullName(recipient));
  const project = escapeHtml(title);
  const date = formatDate(letterDate);
  const coordinator = escapeHtml(signatories.coordinator || 'Engr. John Alvarez');
  const director = escapeHtml(signatories.director || 'Dr. Roberto M. Bernardo');
  const vicePresident = escapeHtml(signatories.vicePresident || 'Dr. Joel G. Fernando');
  const isScreening = templateCode === CODES.screening;

  const result = screeningDecision === 'PASS' ? 'PASSED' : 'DID NOT PASS';
  const resultMessage = screeningDecision === 'PASS'
    ? 'You may now proceed with the preparation and submission of the full detailed research proposal using the prescribed institutional template.'
    : 'The proposal is not endorsed to proceed to the detailed-proposal stage at this time.';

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
      ${screeningReason ? `<p><strong>RPDU screening comments:</strong><br>${escapeHtml(screeningReason).replace(/\r?\n/g, '<br>')}</p>` : ''}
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
      ${omitUnrecordedSignatories && !signatories.coordinator ? '<p>Research Project Development Unit</p>' : signatureBlock(coordinator, 'Coordinator, RPDU', signatures.coordinator)}
      ${omitUnrecordedSignatories && !signatories.director ? '' : `<p class="note">${isScreening ? 'Noted:' : 'Noted by:'}</p>`}
      ${omitUnrecordedSignatories && !signatories.director ? '' : signatureBlock(director, 'Director, RDEC', signatures.director)}
      ${isScreening ? signatureBlock(vicePresident, 'Vice President, RESEL', signatures.vicePresident) : ''}
    </div>`;

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(templateCode)}</title><style>
    @page{size:A4;margin:18mm 20mm}body{font:10.5pt/1.4 Georgia,'Times New Roman',serif;color:#171717;max-width:170mm;margin:0 auto;padding:18mm 20mm;background:white}header{display:grid;grid-template-columns:18mm 1fr 18mm;align-items:center;gap:5mm;margin-bottom:14mm;text-align:center;font:9pt/1.35 Arial,sans-serif}header img{display:block;width:18mm;height:18mm;object-fit:contain}header strong{display:block;font-size:11pt;letter-spacing:.04em}p{margin:0 0 .8em}ul{padding-left:2em;margin-top:0}.signature{margin-top:10mm}.signatory{margin-top:6mm}.signature-image{display:block;width:50mm;height:12mm;margin:0 0 -1mm 3mm;object-fit:contain;object-position:left bottom}.signature strong, .signatory strong{display:block;width:max-content;min-width:55mm;padding:0 3mm 1mm;border-bottom:1px solid #171717;font-weight:700;text-transform:uppercase}.note{margin-top:6mm}@media screen and (max-width:600px){body{padding:16px;max-width:none}header{grid-template-columns:40px minmax(0,1fr) 40px;gap:8px;font-size:8pt}header img{width:40px;height:40px}header strong{font-size:9pt}}@media print{body{padding:0;max-width:none}}
  </style></head><body>
    ${headerHtml}
    ${body}
  </body></html>`;
};

const renderLetter = (params) => {
  const { templateCode } = params;

  if (!Object.values(CODES).includes(templateCode)) {
    throw new Error('Unknown letter template');
  }

  if (templateCode === CODES.certificate || templateCode === CODES.contract || templateCode === CODES.contractAlt) {
    return renderClearanceContract(params);
  }

  if (templateCode === CODES.aihrPass) return require('./aihrPassNotice').renderAihrPassNotice(params);
  if (templateCode === CODES.enBanc) return require('./enBancNoticeTemplate').renderEnBancNotice(params);

  return renderOfficialLetter(params);
};

module.exports = {
  CODES,
  escapeHtml,
  fullName,
  renderLetter,
};
