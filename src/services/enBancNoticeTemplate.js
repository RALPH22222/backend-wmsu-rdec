// Flow 5.1: the system-issued notice that an en banc deliberation qualified a conditionally approved
// concept for implementation. The official QMSO code and wording are pending; CODES.enBanc names it.
// Header, style and signature block are copied from letterTemplates.renderOfficialLetter (not refactored).
const { escapeHtml, fullName } = require('./letterTemplates');

const signatureBlock = (person, role, signature) => `<div class="signatory">${signature ? `<img class="signature-image" src="${escapeHtml(signature)}" alt="">` : ''}<strong>${person}</strong><p>${role}</p></div>`;

const formatDate = (letterDate) => escapeHtml(new Intl.DateTimeFormat('en-PH', {
  month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC',
}).format(new Date(`${letterDate}T12:00:00Z`)));

const renderEnBancNotice = ({
  templateCode = 'EN_BANC_NOTICE',
  title,
  recipient,
  letterDate,
  deliberatedOn,
  note,
  signatories = {},
  signatures = {},
}) => {
  const name = escapeHtml(fullName(recipient));
  const project = escapeHtml(title);
  const date = formatDate(letterDate);
  const held = deliberatedOn ? ` held on ${formatDate(deliberatedOn)}` : '';
  const coordinator = escapeHtml(signatories.coordinator || '');
  const director = escapeHtml(signatories.director || '');
  const vicePresident = escapeHtml(signatories.vicePresident || '');
  const cleanNote = typeof note === 'string' ? note.trim() : '';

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
    <p>Greetings!</p>
    <p>This has reference to your research proposal entitled “${project}” which was presented at the Agency In-House Review (AIHR) for Project Development and conditionally approved.</p>
    <p>We are pleased to inform you that, after the en banc deliberation${held}, your proposal has been qualified to proceed to technical review.</p>
    <p>You may now proceed to technical review. If AIHR led to changes, submit an updated manuscript through Detailed Proposal Submission before reviewers are assigned. An identical second upload is not required. Later technical, budget, and implementation approvals remain separate.</p>
    ${cleanNote ? `<p><strong>Deliberation note:</strong><br>${escapeHtml(cleanNote).replace(/\r?\n/g, '<br>')}</p>` : ''}
    <p>Should you have any clarifications, kindly visit RDEC-RPDU. We are pleased to assist you.</p>
    <div class="signature">
      <p>Respectfully yours,</p>
      ${coordinator ? signatureBlock(coordinator, 'Coordinator, RPDU', signatures.coordinator) : '<p>Research Project Development Unit</p>'}
      ${director || vicePresident ? '<p class="note">Noted:</p>' : ''}
      ${director ? signatureBlock(director, 'Director, RDEC', signatures.director) : ''}
      ${vicePresident ? signatureBlock(vicePresident, 'Vice President, RESEL', signatures.vicePresident) : ''}
    </div>`;

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(templateCode)}</title><style>
    @page{size:A4;margin:18mm 20mm}body{font:10.5pt/1.4 Georgia,'Times New Roman',serif;color:#171717;max-width:170mm;margin:0 auto;padding:18mm 20mm;background:white}header{display:grid;grid-template-columns:18mm 1fr 18mm;align-items:center;gap:5mm;margin-bottom:14mm;text-align:center;font:9pt/1.35 Arial,sans-serif}header img{display:block;width:18mm;height:18mm;object-fit:contain}header strong{display:block;font-size:11pt;letter-spacing:.04em}p{margin:0 0 .8em}ul{padding-left:2em;margin-top:0}.signature{margin-top:10mm}.signatory{margin-top:6mm}.signature-image{display:block;width:50mm;height:12mm;margin:0 0 -1mm 3mm;object-fit:contain;object-position:left bottom}.signature strong, .signatory strong{display:block;width:max-content;min-width:55mm;padding:0 3mm 1mm;border-bottom:1px solid #171717;font-weight:700;text-transform:uppercase}.note{margin-top:6mm}@media screen and (max-width:600px){body{padding:16px;max-width:none}header{grid-template-columns:40px minmax(0,1fr) 40px;gap:8px;font-size:8pt}header img{width:40px;height:40px}header strong{font-size:9pt}}@media print{body{padding:0;max-width:none}}
  </style></head><body>
    ${headerHtml}
    ${body}
  </body></html>`;
};

module.exports = { renderEnBancNotice };
