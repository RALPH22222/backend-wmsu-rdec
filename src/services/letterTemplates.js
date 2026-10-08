const CODES = Object.freeze({
  screening: 'WMSU-RPDU-LET-001.01',
  invitation: 'WMSU-RPDU-LET-003.00',
  certificate: 'WMSU-RPDU-CERT-001.00',
});

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);

const fullName = (person) => [person.first_name, person.middle_name, person.last_name, person.suffix]
  .filter(Boolean).join(' ');

const renderLetter = ({ templateCode, title, recipient, letterDate, signatories, signatures = {}, screeningDecision, screeningReason }) => {
  const name = escapeHtml(fullName(recipient));
  const project = escapeHtml(title);
  const date = escapeHtml(new Intl.DateTimeFormat('en-PH', {
    month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC',
  }).format(new Date(`${letterDate}T12:00:00Z`)));
  const coordinator = escapeHtml(signatories.coordinator);
  const director = escapeHtml(signatories.director);
  const vicePresident = escapeHtml(signatories.vicePresident);
  const isScreening = templateCode === CODES.screening;
  const isCertificate = templateCode === CODES.certificate;
  if (!Object.values(CODES).includes(templateCode)) throw new Error('Unknown letter template');
  const signatureBlock = (person, role, signature) => `<div class="signatory">${signature ? `<img class="signature-image" src="${escapeHtml(signature)}" alt="">` : ''}<strong>${person}</strong><p>${role}</p></div>`;

  const result = screeningDecision === 'PASS' ? 'PASSED' : 'DID NOT PASS';
  const resultMessage = screeningDecision === 'PASS'
    ? 'You may now proceed with the preparation and submission of the full detailed research proposal using the prescribed institutional template.'
    : `The proposal is not endorsed to proceed to the detailed-proposal stage at this time.${screeningReason ? ` The recorded screening feedback is: ${escapeHtml(screeningReason)}` : ''}`;
  const body = isCertificate ? `
    <h1 style="text-align:center;font-size:18pt;margin:18mm 0">CERTIFICATE OF TECHNICAL REVIEW</h1>
    <p>This is to certify that the study proposal for institutional grant entitled <strong>“${project}”</strong> has been granted Technical Review Clearance by the RPDU Technical Working Group (TWG). Further, this paper was revised by the proponents in accordance with the recommendations of the TWG.</p>
    <p>This certification is issued on ${date} at the RPDU, University Research Center, Western Mindanao State University, Zamboanga City, Philippines.</p>` : isScreening ? `
    <p>Greetings!</p>
    <p>This has reference to your concept proposal entitled “${project}” submitted to the Research Development and Evaluation Center (RDEC) for possible funding.</p>
    <p>The proposal underwent preliminary screening and validation by the Research Project Development Unit. We are writing to inform you that your proposal <strong>${result}</strong> the preliminary screening.</p>
    <p>${resultMessage}</p>
    <p>Should you need clarification regarding the result, please coordinate with RDEC-RPDU.</p>` : `
    <p>In recognition of your track record in research and publication, I wish to invite you as Technical Reviewer for the research proposal entitled “${project}” which was endorsed to Research Development and Evaluation Center (RDEC) for funding.</p>
    <p>As a technical reviewer, you are requested to perform the following:</p>
    <ul><li>evaluate/review the proposal using the Proposal Assessment Form (PAF);</li><li>return the reviewed proposal and the filled out PAF within fourteen (14) days starting from date of receipt of the same. However, if there is a need for you to extend the time to review, please inform us; and</li><li>keep the reviews confidential and adhere to double blind reviewing protocol.</li></ul>
    <p>Your acceptance to this invitation is an index of your interest to help authors improve their proposals through constructive suggestions/recommendations that specify ways to fix major weaknesses of the proposal.</p>
    <p>In return and in grateful appreciation and acknowledgement of your valuable services for technically reviewing the project proposal, the RDEC shall award you Certificate of Recognition and Two Thousand Pesos (Php 2,000.00) as incentives.</p>
    <p>We are looking forward to your positive response for a fruitful partnership in our common interest to deliver quality research in a global perspective.</p>
    <p>Attached herewith are the Project Proposal and Proposal Assessment Form.</p>
    <p>Thank you very much.</p>`;

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(templateCode)}</title><style>
    @page{size:A4;margin:18mm 20mm}body{font:10.5pt/1.4 Georgia,'Times New Roman',serif;color:#171717;max-width:170mm;margin:0 auto;padding:18mm 20mm;background:white}header{display:grid;grid-template-columns:18mm 1fr 18mm;align-items:center;gap:5mm;margin-bottom:16mm;text-align:center;font:9pt/1.35 Arial,sans-serif}header img{display:block;width:18mm;height:18mm;object-fit:contain}header strong{display:block;font-size:11pt;letter-spacing:.04em}p{margin:0 0 .8em}ul{padding-left:2em;margin-top:0}.signature{margin-top:10mm}.signatory{margin-top:8mm}.signature-image{display:block;width:50mm;height:12mm;margin:0 0 -1mm 3mm;object-fit:contain;object-position:left bottom}.signature strong{display:block;width:max-content;min-width:55mm;padding:0 3mm 1mm;border-bottom:1px solid #171717;font-weight:700;text-transform:uppercase}.note{margin-top:6mm}@media print{body{padding:0;max-width:none}}
    ${isCertificate ? '@media screen and (max-width:600px){body{padding:6mm}header{grid-template-columns:10mm 1fr 10mm;gap:2mm;margin-bottom:6mm;font-size:7pt}header img{width:10mm;height:10mm}header strong{font-size:8pt}h1{font-size:14pt!important;margin:8mm 0!important}.signature strong{width:auto;min-width:0}}' : ''}
  </style></head><body><header><img src="/WMSU.png" alt="WMSU seal"><div>Research Project Development Unit<br>${isCertificate ? 'Research Development and Evaluation Center<br>' : ''}Office of the Vice President for Research, Extension Services &amp; External Linkages<strong>WESTERN MINDANAO STATE UNIVERSITY</strong></div><img src="/RDEC-WMSU.png" alt="RDEC seal"></header>
    ${isCertificate ? '' : `<p>Date: ${date}</p><br><p>${name}<br>Western Mindanao State University</p><br><p>Dear ${name}:</p>`}
    ${body}<div class="signature">${isCertificate ? signatureBlock(coordinator, 'Coordinator, Research Project Development Unit', signatures.coordinator) : `<p>Respectfully yours,</p>${signatureBlock(coordinator, 'Coordinator, RPDU', signatures.coordinator)}<p class="note">${isScreening ? 'Noted:' : 'Noted by:'}</p>${signatureBlock(director, 'Director, RDEC', signatures.director)}${isScreening ? signatureBlock(vicePresident, 'Vice President, RESEL', signatures.vicePresident) : ''}`}</div>
    ${isCertificate ? `<footer style="margin-top:24mm;font:8pt/1.5 Arial,sans-serif;text-align:center"><p>2nd Floor, University Research Center Bldg., Normal Rd., Baliwasan, Zamboanga City, Philippines<br>E-mail: rdec.wmsu@gmail.com / Tel. No. (062) 955-4814</p><p>${CODES.certificate}</p></footer>` : ''}
  </body></html>`;
};

module.exports = { CODES, escapeHtml, fullName, renderLetter };
