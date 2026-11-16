// Emails the proponent the published technical-review outcome (Approved / Revision needed / Not approved) with the Head's cover note,
// the overall remarks and the merged per-point comments, labelled only Evaluator A/B/C. For rounds with e-mailed evaluations the Head may
// also include each evaluator's original message and review attachment. Delivery is best effort: it never throws, and its result is
// recorded on round_summaries (email_status SENT | FAILED | NOT_CONFIGURED, emailed_at, email_error).
const { randomUUID } = require('node:crypto');
const { escapeHtml } = require('./letterTemplates');
const { ACTION_SHEET_ROWS } = require('./actionSheetDocx');

const defaults = {
  emailConfigured: (...args) => require('./screeningMail').emailConfigured(...args),
  sendNotificationEmail: (...args) => require('./notificationMail').sendNotificationEmail(...args),
};

const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;
const MAX_ERROR_LENGTH = 500;
const OUTCOME_LABELS = Object.freeze({ APPROVED: 'Approved', REVISION_REQUESTED: 'Revision needed', REJECTED: 'Not approved' });
const OUTCOME_LEAD = Object.freeze({
  APPROVED: 'The technical review panel has recommended your proposal for approval.',
  REVISION_REQUESTED: 'The technical review panel asks for revisions before your proposal can proceed. Please address the comments below and upload a revision in the portal.',
  REJECTED: 'After technical review, your proposal was not approved to proceed.',
});

const portalUrl = () => (process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/$/, '');
const validEmail = (value) => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value || '');
const trim = (value) => (typeof value === 'string' ? value.trim() : '');
const nl2br = (value) => escapeHtml(value).replace(/\r?\n/g, '<br>');
const dateTime = (value) => {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Intl.DateTimeFormat('en-PH', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Asia/Manila' }).format(new Date(ms)) : '';
};

/** Pure composition. `points` maps assessment point ids to merged comments; `evaluatorMessages` are `[{ blindLabel, message, receivedAt }]`;
 *  `attached` lists the blind labels whose review attachment is on the mail and `skipped` those that could not be attached. */
const buildOutcomeEmail = ({ name, title, code, round, outcome, coverNote, remarks, points, evaluatorMessages = [], attached = [], skipped = [], link }) => {
  const label = OUTCOME_LABELS[outcome] || 'Outcome published';
  const lead = OUTCOME_LEAD[outcome] || 'The outcome of the technical review is published in the portal.';
  const subject = `WMSU RDEC | Technical review outcome: ${label} | ${title}`;
  const pointRows = ACTION_SHEET_ROWS.map((row) => ({ label: row.label, text: trim(points?.[row.id]) })).filter((row) => row.text);
  const note = trim(coverNote);
  const overall = trim(remarks);
  const messages = evaluatorMessages.filter((item) => trim(item.message));

  const attachmentLines = [
    ...(attached.length ? [`Attached: the review attachment from ${attached.join(', ')}.`] : []),
    ...(skipped.length ? [`The review attachment from ${skipped.join(', ')} could not be attached; it is available in the portal.`] : []),
  ];

  const text = [
    `Dear ${name},`, '',
    `Technical review outcome for "${title}" (${code}), round ${round}: ${label.toUpperCase()}`, '',
    lead, '',
    ...(note ? ['Note from the RPDU', note, ''] : []),
    ...(overall ? ['Overall remarks', overall, ''] : []),
    ...(pointRows.length ? ['Comments by assessment point', ...pointRows.flatMap((row) => [`${row.label}`, row.text, '']) ] : []),
    ...(messages.length ? ['Original evaluator messages', ...messages.flatMap((item) => [`${item.blindLabel}${item.receivedAt ? ` (received ${dateTime(item.receivedAt)})` : ''}`, ...item.message.split(/\r?\n/).map((line) => `> ${line}`), '']) ] : []),
    ...(attachmentLines.length ? [...attachmentLines, ''] : []),
    `Open the proposal in the portal: ${link}`, '',
    'Should you have any clarifications, kindly visit RDEC-RPDU.', '',
    'Respectfully,', 'Research Project Development Unit', 'Research Development and Evaluation Center', 'Western Mindanao State University',
  ].join('\n');

  const tone = { APPROVED: '#047857', REVISION_REQUESTED: '#b45309', REJECTED: '#b91c1c' }[outcome] || '#334155';
  const section = (heading, body) => `<h2 style="margin:24px 0 8px;font-size:16px;color:#17202d;">${escapeHtml(heading)}</h2>${body}`;
  const block = (value) => `<div style="margin:0 0 8px;padding:14px 16px;background:#f8fafc;color:#334155;font-size:14px;line-height:1.6;">${nl2br(value)}</div>`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Technical review outcome</title></head>
<body style="margin:0;padding:0;background:#f5f5f4;color:#17202d;font-family:Arial,Helvetica,sans-serif;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f5f5f4;"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:640px;background:#ffffff;">
<tr><td style="padding:28px 24px;background:#8b1026;color:#ffffff;"><p style="margin:0 0 8px;font-size:16px;font-weight:bold;">Western Mindanao State University</p><p style="margin:0;font-size:13px;line-height:1.6;">Research Development and Evaluation Center<br>Research Project Development Unit</p></td></tr>
<tr><td style="padding:28px 24px;font-size:15px;line-height:1.7;overflow-wrap:anywhere;word-break:break-word;">
<h1 style="margin:0 0 8px;font-size:22px;line-height:1.3;color:#17202d;">Technical review outcome</h1>
<p style="margin:0 0 20px;font-size:13px;color:#475569;">${escapeHtml(code)} &middot; Round ${escapeHtml(round)}</p>
<p style="margin:0 0 16px;">Dear ${escapeHtml(name)},</p>
<p style="margin:0 0 8px;">Your proposal <strong>${escapeHtml(title)}</strong></p>
<p style="margin:0 0 16px;"><span style="display:inline-block;padding:4px 12px;border:1px solid ${tone};color:${tone};font-weight:bold;font-size:14px;">${escapeHtml(label)}</span></p>
<p style="margin:0 0 8px;">${escapeHtml(lead)}</p>
${note ? section('Note from the RPDU', block(note)) : ''}
${overall ? section('Overall remarks', block(overall)) : ''}
${pointRows.length ? section('Comments by assessment point', pointRows.map((row) => `<p style="margin:0 0 4px;font-size:13px;font-weight:bold;color:#475569;">${escapeHtml(row.label)}</p>${block(row.text)}`).join('')) : ''}
${messages.length ? section('Original evaluator messages', messages.map((item) => `<p style="margin:0 0 4px;font-size:13px;font-weight:bold;color:#475569;">${escapeHtml(item.blindLabel)}${item.receivedAt ? ` &middot; received ${escapeHtml(dateTime(item.receivedAt))}` : ''}</p><blockquote style="margin:0 0 8px;padding:10px 14px;border-left:3px solid #cbd5e1;color:#334155;font-size:14px;line-height:1.6;">${nl2br(item.message)}</blockquote>`).join('')) : ''}
${attachmentLines.length ? `<p style="margin:16px 0 0;font-size:13px;color:#475569;">${attachmentLines.map(escapeHtml).join('<br>')}</p>` : ''}
<p style="margin:24px 0;"><a href="${escapeHtml(link)}" style="display:inline-block;padding:10px 18px;background:#C8102E;color:#ffffff;text-decoration:none;font-weight:bold;">Open the proposal</a></p>
<p style="margin:0 0 24px;font-size:13px;color:#475569;">Or open this link: ${escapeHtml(link)}</p>
<p style="margin:0;">Respectfully,<br><strong>Research Project Development Unit</strong><br>Western Mindanao State University</p>
</td></tr></table></td></tr></table></body></html>`;
  return { subject, text, html };
};

const STORAGE_PATH = /^\/storage\/v1\/object\/(?:sign|public|authenticated)\/(proposals|reviews)\/(.+)$/;

/** Downloads a stored review file through the service client (never a client-supplied URL). Returns { buffer, extension } or null. */
const downloadStored = async (db, fileUrl) => {
  try {
    const url = new URL(fileUrl);
    if (url.origin !== new URL(process.env.SUPABASE_URL).origin) return null;
    const match = STORAGE_PATH.exec(url.pathname);
    if (!match) return null;
    const objectPath = decodeURIComponent(match[2]);
    const { data, error } = await db.storage.from(match[1]).download(objectPath);
    if (error || !data) return null;
    const extension = /\.[A-Za-z0-9]{1,5}$/.exec(objectPath)?.[0] || '';
    return { buffer: Buffer.from(await data.arrayBuffer()), extension };
  } catch {
    return null;
  }
};

/** Fetches each e-mailed evaluator's review attachment, staying under the total size cap. → { attachments, attached, skipped } (blind labels). */
const collectAttachments = async (db, emailed, download = downloadStored) => {
  const attachments = [];
  const attached = [];
  const skipped = [];
  let total = 0;
  for (const item of emailed) {
    const file = item.fileUrl ? await download(db, item.fileUrl) : null;
    if (!file || total + file.buffer.length > MAX_ATTACHMENT_BYTES) { skipped.push(item.blindLabel); continue; }
    total += file.buffer.length;
    attachments.push({ filename: `${item.blindLabel.replace(/\s+/g, '-')}-review${file.extension}`, content: file.buffer });
    attached.push(item.blindLabel);
  }
  return { attachments, attached, skipped };
};

const safeError = (error) => {
  if (error?.code === 'NO_ADDRESS') return error.message;
  if (error?.code === 'DELIVERY_UNCERTAIN') return 'Email delivery could not be confirmed.';
  return 'Email could not be sent.';
};

/** Builds and sends the mail for a published summary. Never throws. → { status: 'SENT' | 'FAILED' | 'NOT_CONFIGURED', error: string | null, messageId? } */
const sendOutcomeEmail = async (db, { row, summary, emailed = [], blindCode, title }, deps = defaults, download = downloadStored) => {
  try {
    if (!deps.emailConfigured()) return { status: 'NOT_CONFIGURED', error: null };
    const { data: proponent, error } = await db.from('users').select('id, first_name, middle_name, last_name, suffix, email').eq('id', row.proponent_id).maybeSingle();
    if (error || !proponent) throw Object.assign(new Error('The proponent record could not be read.'), { code: 'NO_ADDRESS' });
    if (!validEmail(proponent.email)) throw Object.assign(new Error('The proponent has no valid email address.'), { code: 'NO_ADDRESS' });
    const name = [proponent.first_name, proponent.middle_name, proponent.last_name, proponent.suffix].filter(Boolean).join(' ') || 'Proponent';

    const evaluatorMessages = summary.include_evaluator_messages ? emailed.filter((item) => trim(item.message)) : [];
    const collected = summary.include_review_attachments ? await collectAttachments(db, emailed, download) : { attachments: [], attached: [], skipped: [] };
    const content = buildOutcomeEmail({
      name, title, code: blindCode, round: summary.round, outcome: summary.outcome, coverNote: summary.cover_note, remarks: summary.remarks, points: summary.points,
      evaluatorMessages, attached: collected.attached, skipped: collected.skipped, link: `${portalUrl()}/proponent/revisions`,
    });
    const messageId = await deps.sendNotificationEmail({
      recipient: { name, email: proponent.email }, ...content, attachments: collected.attachments, idempotencyKey: `outcome-${summary.id}-${randomUUID()}`,
    });
    return { status: 'SENT', error: null, messageId };
  } catch (error) {
    console.warn(`[outcome email] round ${summary?.round} of proposal ${row?.id}: ${error.code || ''} ${error.message}`);
    return { status: 'FAILED', error: safeError(error) };
  }
};

/** Sends and records the result on the round_summaries row. Never throws; returns the recorded { status, error, emailedAt }. */
const deliverOutcomeEmail = async (db, { row, summary, emailed, blindCode, title }, deps = defaults, download = downloadStored) => {
  const result = await sendOutcomeEmail(db, { row, summary, emailed, blindCode, title }, deps, download);
  const emailedAt = result.status === 'SENT' ? new Date().toISOString() : null;
  try {
    const { error } = await db.from('round_summaries')
      .update({ email_status: result.status, emailed_at: emailedAt, email_error: result.error ? result.error.slice(0, MAX_ERROR_LENGTH) : null })
      .eq('id', summary.id).select('id');
    if (error) console.warn(`[outcome email] could not record the delivery status of summary ${summary.id}: ${error.message}`);
  } catch (error) {
    console.warn(`[outcome email] could not record the delivery status of summary ${summary.id}: ${error.message}`);
  }
  return { status: result.status, error: result.error, emailedAt };
};

module.exports = { buildOutcomeEmail, collectAttachments, sendOutcomeEmail, deliverOutcomeEmail, OUTCOME_LABELS, MAX_ATTACHMENT_BYTES };
