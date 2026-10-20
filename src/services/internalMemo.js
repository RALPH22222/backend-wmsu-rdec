const { Document, Packer, Paragraph, TextRun, AlignmentType } = require('docx');

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const ROUTING_FIELDS = ['memoNumber', 'dateIssued', 'to', 'from', 'signatoryName', 'signatoryTitle'];
const INTERNAL_MEMO_TEMPLATES = Object.freeze([
  { id: 'agency-in-house-review', step: '4.1', title: 'Request for the Conduct of Agency In-House Review', requiredFields: [...ROUTING_FIELDS, 'eventDate', 'eventTime', 'venue'] },
  { id: 'budget-implementation-approval', step: '8.1', title: 'Request for Approval of Budget Allocation, Implementation Schedule and Annual Financial Plan Inclusion', requiredFields: [...ROUTING_FIELDS, 'implementationStart', 'implementationEnd'] },
  { id: 'inception-special-order', step: '10.1', title: 'Request for Special Order for the Inception Meeting', requiredFields: [...ROUTING_FIELDS, 'eventDate', 'eventTime', 'venue'] },
  { id: 'designation-line-item-budget', step: '11.1', title: 'Request for Designation and Approval of Line-Item Budget', requiredFields: [...ROUTING_FIELDS, 'designation'] },
].map((template) => Object.freeze({ ...template, subject: template.title, requiredFields: Object.freeze(template.requiredFields) })));

const invalid = (message) => {
  const error = new Error(message);
  error.status = 400;
  throw error;
};

const object = (value, label) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(`${label} must be an object.`);
  return value;
};

const plainText = (value, label, required = false, maximum = 2000) => {
  if (value == null && !required) return '';
  if (typeof value !== 'string') invalid(`${label} must be text.`);
  const result = value.trim();
  if (required && !result) invalid(`${label} is required.`);
  if (result.length > maximum) invalid(`${label} must be at most ${maximum} characters.`);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff\ufffe\uffff]/u.test(result)) invalid(`${label} contains invalid characters.`);
  return result;
};

const calendarDate = (value, label) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) invalid(`${label} must use YYYY-MM-DD.`);
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) invalid(`${label} must be a valid calendar date.`);
  return value;
};

const money = (value, label) => {
  if ((typeof value !== 'number' && typeof value !== 'string') || !/^\d+(?:\.\d{1,2})?$/.test(String(value))) invalid(`${label} must be a positive amount with at most two decimal places.`);
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0 || amount > Number.MAX_SAFE_INTEGER / 100) invalid(`${label} must be a positive amount.`);
  return amount;
};

const formatDate = (value) => new Intl.DateTimeFormat('en-PH', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${value}T00:00:00.000Z`));
const formatMoney = (value) => new Intl.NumberFormat('en-PH', { style: 'currency', currency: 'PHP' }).format(value);
const formatTime = (value) => {
  const [hour, minute] = value.split(':').map(Number);
  return `${hour % 12 || 12}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
};
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));

const renderHtml = ({ subject, document }) => {
  const rows = (entries) => entries.map(([label, value]) => `<div class="row"><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`).join('');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>${escapeHtml(subject)}</title>
<style>@page{size:A4;margin:25.4mm}*{box-sizing:border-box}body{margin:0;color:#111;font-family:Arial,sans-serif;font-size:11pt;line-height:1.6}.memo{max-width:180mm;margin:0 auto;padding:16mm 12mm}.letterhead{text-align:center;line-height:1.4}.letterhead strong{font-size:13pt}.letterhead p{margin:0}h1{text-align:center;font-size:14pt;margin:10mm 0 7mm}.row{display:grid;grid-template-columns:34mm minmax(0,1fr);gap:4mm;margin:2mm 0}dt{font-weight:bold;overflow-wrap:anywhere}dd{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}.subject{font-weight:bold;margin:7mm 0;overflow-wrap:anywhere}.body p{margin:5mm 0;white-space:pre-wrap;overflow-wrap:anywhere}.details{margin:7mm 0}.signature{margin-top:14mm;white-space:pre-wrap;overflow-wrap:anywhere}.signature p{margin:0}@media screen and (max-width:600px){.memo{padding:24px 16px}.row{grid-template-columns:88px minmax(0,1fr);gap:12px}}@media print{.memo{max-width:none;padding:0}body{margin:0}}</style></head>
<body><article class="memo"><header class="letterhead"><p><strong>WESTERN MINDANAO STATE UNIVERSITY</strong></p><p>Research Project Development Unit</p><p>Zamboanga City</p></header><h1>INTERNAL MEMORANDUM</h1><dl>${rows(document.routing)}</dl><p class="subject">Subject: ${escapeHtml(subject)}</p><div class="body">${document.paragraphs.map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`).join('')}</div><dl class="details">${rows(document.details)}</dl><div class="signature"><p><strong>${escapeHtml(document.signatory.name)}</strong></p><p>${escapeHtml(document.signatory.title)}</p></div></article></body></html>`;
};

const generateInternalMemo = (input) => {
  object(input, 'Memo input');
  const template = INTERNAL_MEMO_TEMPLATES.find(({ id }) => id === input.templateId);
  if (!template) invalid('Select a supported internal memo template.');
  const project = object(input.project, 'Project');
  const source = object(input.fields, 'Memo fields');
  const fields = {};
  for (const name of [...ROUTING_FIELDS, 'through', 'eventDate', 'eventTime', 'venue', 'implementationStart', 'implementationEnd', 'designation', 'additionalNotes']) {
    const value = source[name] ?? (['implementationStart', 'implementationEnd'].includes(name) ? project[name] : undefined);
    fields[name] = plainText(value, name, template.requiredFields.includes(name), name === 'additionalNotes' ? 5000 : 2000);
  }
  const title = plainText(project.title, 'Project title', true);
  const proponentName = plainText(project.proponentName, 'Proponent name', true);
  const department = plainText(project.department, 'Department');
  for (const name of ['dateIssued', 'eventDate', 'implementationStart', 'implementationEnd']) {
    if (fields[name]) calendarDate(fields[name], name);
  }
  if (fields.eventTime && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(fields.eventTime)) invalid('eventTime must use HH:mm (24-hour time).');
  if (fields.eventDate && fields.eventDate < fields.dateIssued) invalid('Event date cannot precede the memo issue date.');
  if (fields.implementationStart && fields.implementationEnd && fields.implementationEnd < fields.implementationStart) invalid('Implementation end cannot precede implementation start.');

  const document = {
    routing: [
      ['Memo No.', fields.memoNumber], ['Date', formatDate(fields.dateIssued)], ['To', fields.to],
      ...(fields.through ? [['Through', fields.through]] : []), ['From', fields.from],
    ],
    paragraphs: [],
    details: [['Project title', title], ['Proponent', proponentName], ...(department ? [['Department', department]] : [])],
    signatory: { name: fields.signatoryName, title: fields.signatoryTitle },
  };
  if (['agency-in-house-review', 'inception-special-order'].includes(template.id)) {
    document.paragraphs.push(template.id === 'agency-in-house-review'
      ? `May we respectfully request the conduct of an Agency In-House Review for the research proposal “${title}” of ${proponentName}. The proposed review will support the evaluation and development of the proposal.`
      : `May we respectfully request the issuance of a special order for the conduct of the inception meeting for the research project “${title}” of ${proponentName}. The meeting will orient the project team on the approved project requirements and implementation arrangements.`);
    document.details.push(['Activity', template.id === 'agency-in-house-review' ? 'Agency In-House Review' : 'Inception meeting'], ['Schedule', `${formatDate(fields.eventDate)} at ${formatTime(fields.eventTime)}`], ['Venue', fields.venue]);
  } else {
    const amount = money(project.requestedBudget ?? project.approvedBudget ?? project.proposedBudget, 'Project budget');
    if (template.id === 'budget-implementation-approval') {
      document.paragraphs.push(`May we respectfully request approval of the budget allocation of ${formatMoney(amount)} and the implementation schedule for the research project “${title}” of ${proponentName}. We also request inclusion of the proposal in the Annual Financial Plan for Research Projects.`);
      document.details.push(['Requested budget allocation', formatMoney(amount)], ['Implementation period', `${formatDate(fields.implementationStart)} to ${formatDate(fields.implementationEnd)}`]);
    } else {
      document.paragraphs.push(`May we respectfully request the designation of ${proponentName} as ${fields.designation} for the research project “${title}”, and approval of the line-item budget with a total amount of ${formatMoney(amount)}.`);
      document.details.push(['Requested designation', fields.designation], ['Line-item budget submitted for approval', formatMoney(amount)]);
    }
    if (project.budgetLineItems != null) {
      if (!Array.isArray(project.budgetLineItems) || project.budgetLineItems.length > 200) invalid('Budget line items must be an array of at most 200 items.');
      for (const item of project.budgetLineItems) {
        object(item, 'Budget line item');
        const category = plainText(item.category, 'Budget category', true);
        const description = plainText(item.description, 'Budget description', true);
        document.details.push([category, `${description} — ${formatMoney(money(item.amount, 'Budget line item amount'))}`]);
      }
    }
  }
  if (fields.additionalNotes) document.paragraphs.push(fields.additionalNotes);
  document.paragraphs.push('For your consideration and approval.');
  const subject = `${template.subject}: ${title}`;
  const memo = {
    templateId: template.id, step: template.step, subject, document,
    fileName: `internal-memo-${template.step.replace('.', '-')}-${fields.memoNumber.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 80)}.docx`,
  };
  return { ...memo, html: renderHtml(memo) };
};

const renderInternalMemoDocx = async ({ subject, document }) => {
  const paragraph = (text, options = {}, bold = false) => new Paragraph({
    children: [new TextRun({ text, bold, font: 'Arial', size: 22 })], spacing: { after: 160 }, ...options,
  });
  const lines = (text, options, bold) => text.split(/\r?\n/).map((line) => paragraph(line, options, bold));
  const centered = { alignment: AlignmentType.CENTER };
  return Packer.toBuffer(new Document({
    creator: 'WMSU Research Project Development Unit', title: subject,
    styles: { default: { document: { run: { font: 'Arial', size: 22 } } } },
    sections: [{
      properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 1440, bottom: 1440, left: 1440, right: 1440 } } },
      children: [
        paragraph('WESTERN MINDANAO STATE UNIVERSITY', centered, true),
        paragraph('Research Project Development Unit', centered), paragraph('Zamboanga City', centered),
        paragraph('INTERNAL MEMORANDUM', { ...centered, spacing: { before: 360, after: 360 } }, true),
        ...document.routing.flatMap(([label, value]) => lines(`${label}: ${value}`)),
        ...lines(`Subject: ${subject}`, { spacing: { before: 240, after: 240 } }, true),
        ...document.paragraphs.flatMap((text) => lines(text)),
        ...document.details.flatMap(([label, value]) => lines(`${label}: ${value}`)),
        ...lines(document.signatory.name, { spacing: { before: 480 } }, true), ...lines(document.signatory.title),
      ],
    }],
  }));
};

module.exports = { INTERNAL_MEMO_TEMPLATES, generateInternalMemo, renderInternalMemoDocx, DOCX_MIME };
