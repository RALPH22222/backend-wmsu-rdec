// Best-effort email sent when RPDU assigns a portal evaluator: delivers portal access
// instructions, direct review link, and pre-filled NDA (.docx) attachment without blocking assignment.
const { escapeHtml } = require('./letterTemplates');
const { portalUrl } = require('./temporaryEvaluators');

const defaults = {
  emailConfigured: (...args) => require('./screeningMail').emailConfigured(...args),
  sendNotificationEmail: (...args) => require('./notificationMail').sendNotificationEmail(...args),
  renderNda: (...args) => require('./ndaDocx').render(...args),
  fileNameForNda: (...args) => require('./ndaDocx').fileNameFor(...args),
  manilaDate: (...args) => require('./actionSheetDocx').manilaDate(...args),
};

const validEmail = (value) => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(typeof value === 'string' ? value.trim() : '');
const fullName = (person) => (person ? [person.first_name, person.middle_name, person.last_name, person.suffix].filter(Boolean).join(' ') : '');

/** Builds plain-text and HTML portal access instructions for an assigned review seat (blind code + title only). */
const buildEvaluatorAssignmentEmail = ({ reviewerName, email, code, title, reviewUrl, loginUrl, isTemporary = false }) => {
  const greetingName = reviewerName || 'Evaluator';
  const subject = `WMSU RDEC | Technical review assignment & NDA (${code})`;
  const tempNote = 'Please note: once all assigned evaluations are submitted and no proposals remain, your evaluator account automatically deactivates after 12 hours unless reactivated by RPDU.';

  const text = [
    `Dear ${greetingName},`,
    '',
    `You have been assigned to evaluate a research proposal (${code}): "${title}".`,
    '',
    'How to access the proposal and submit your NDA:',
    `1. Sign in at ${loginUrl} using your evaluator email (${email}).`,
    `2. Open your assigned review (${reviewUrl}) and accept the review invitation.`,
    '3. Sign the attached Technical Reviewer Non-Disclosure Undertaking (.docx, also available in the portal) and upload a PDF or clear photo of the signed copy.',
    '4. Once RPDU verifies your signed NDA, the blinded manuscript and Proposal Assessment Form will unlock.',
    '',
    ...(tempNote ? [tempNote, ''] : []),
    'Double-blind protocol: proponent identities remain hidden and your identity is shown only as an evaluator label.',
    '',
    'Respectfully,',
    'Research Project Development Unit',
    'Research Development and Evaluation Center',
    'Western Mindanao State University',
  ].join('\n');

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Technical review assignment</title></head>
<body style="margin:0;padding:0;background:#f5f5f4;color:#17202d;font-family:Arial,Helvetica,sans-serif;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f5f5f4;"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:640px;background:#ffffff;">
<tr><td style="padding:28px 24px;background:#8b1026;color:#ffffff;"><p style="margin:0 0 8px;font-size:16px;font-weight:bold;">Western Mindanao State University</p><p style="margin:0;font-size:13px;line-height:1.6;">Research Development and Evaluation Center<br>Research Project Development Unit</p></td></tr>
<tr><td style="padding:28px 24px;font-size:15px;line-height:1.7;overflow-wrap:anywhere;word-break:break-word;">
<h1 style="margin:0 0 8px;font-size:22px;line-height:1.3;color:#17202d;">Technical review assignment</h1>
<p style="margin:0 0 18px;font-size:13px;color:#475569;">${escapeHtml(code)}</p>
<p style="margin:0 0 16px;">Dear ${escapeHtml(greetingName)},</p>
<p style="margin:0 0 16px;">You have been assigned to evaluate <strong>${escapeHtml(title)}</strong>.</p>
<div style="margin:0 0 20px;padding:16px 18px;background:#f8fafc;border-left:3px solid #C8102E;">
<p style="margin:0 0 8px;font-size:14px;font-weight:bold;color:#17202d;">Portal access instructions</p>
<ol style="margin:0;padding-left:18px;font-size:14px;line-height:1.6;color:#334155;">
<li>Sign in at <a href="${escapeHtml(loginUrl)}" style="color:#C8102E;">${escapeHtml(loginUrl)}</a> using <strong>${escapeHtml(email)}</strong>.</li>
<li>Open your review assignment and click <strong>Accept</strong>.</li>
<li>Sign the attached <strong>Non-Disclosure Undertaking (.docx)</strong> (also downloadable in the portal) and upload a PDF or clear photo of the signed copy.</li>
<li>Once RPDU verifies your signed NDA, the blinded proposal manuscript and assessment form will unlock.</li>
</ol>
</div>
<p style="margin:0 0 20px;"><a href="${escapeHtml(reviewUrl)}" style="display:inline-block;padding:12px 20px;background:#C8102E;color:#ffffff;text-decoration:none;font-weight:bold;">Open review in portal</a></p>
<p style="margin:0 0 16px;font-size:13px;color:#475569;">Direct review link: ${escapeHtml(reviewUrl)}</p>
${tempNote ? `<p style="margin:0 0 16px;font-size:13px;color:#475569;">${escapeHtml(tempNote)}</p>` : ''}
<p style="margin:0 0 24px;font-size:13px;color:#475569;">Double-blind protocol: proponent identities remain hidden and your identity is shown only as an evaluator label.</p>
<p style="margin:0;">Respectfully,<br><strong>Research Project Development Unit</strong><br>Western Mindanao State University</p>
</td></tr></table></td></tr></table></body></html>`;

  return { subject, text, html };
};

/** Sends portal instructions + NDA .docx attachment to an assigned evaluator; never throws. */
const sendEvaluatorAssignmentEmail = async ({ reviewId, code, title, candidate, origin } = {}, deps = defaults) => {
  const email = typeof candidate?.email === 'string' ? candidate.email.trim().toLowerCase() : '';
  if (!validEmail(email)) {
    return { status: 'SKIPPED', warning: null };
  }
  if (!deps.emailConfigured()) {
    return {
      status: 'NOT_CONFIGURED',
      warning: 'Evaluator assigned, but SMTP email delivery is not configured — share portal access instructions and the NDA template manually.',
    };
  }

  const reviewerName = fullName(candidate) || email;
  const baseUrl = portalUrl(origin);
  const reviewUrl = `${baseUrl}/evaluator/reviews/${encodeURIComponent(reviewId)}`;
  const loginUrl = `${baseUrl}/login`;

  try {
    const ndaBuffer = await deps.renderNda({ code, title, reviewerName, date: deps.manilaDate() });
    const filename = deps.fileNameForNda(code);
    const mail = buildEvaluatorAssignmentEmail({
      reviewerName,
      email,
      code,
      title,
      reviewUrl,
      loginUrl,
      isTemporary: Boolean(candidate?.is_temporary_evaluator),
    });

    await deps.sendNotificationEmail({
      recipient: { name: reviewerName, email },
      ...mail,
      attachments: [{ filename, content: ndaBuffer }],
      idempotencyKey: `evaluator-assignment-${reviewId}`,
    });
    return { status: 'SENT', warning: null };
  } catch (error) {
    console.warn(`[evaluator assignment email] failed for review ${reviewId}: ${error?.message || 'unknown error'}`);
    return {
      status: 'FAILED',
      warning: 'Evaluator assigned, but the access instructions and NDA email could not be sent.',
    };
  }
};

/** Builds plain-text and HTML email-only invitation + NDA instructions (no portal account or login link). */
const buildEmailOnlyAssignmentEmail = ({ reviewerName, code, title }) => {
  const greetingName = reviewerName || 'Evaluator';
  const subject = `WMSU RDEC | Technical review invitation & NDA (${code})`;

  const text = [
    `Dear ${greetingName},`,
    '',
    `You have been invited as an email-only technical evaluator for a research proposal (${code}): "${title}".`,
    '',
    'Next steps (all by email — no portal account required):',
    '1. Review and sign the attached Technical Reviewer Non-Disclosure Undertaking (.docx).',
    '2. Reply to this email with a PDF or clear photo of your signed NDA.',
    '3. Once RPDU verifies receipt of your signed NDA, we will email you the blinded proposal manuscript and Proposal Assessment Form.',
    '',
    'Double-blind protocol: proponent identities remain hidden and your identity is shown only as an evaluator label.',
    '',
    'Respectfully,',
    'Research Project Development Unit',
    'Research Development and Evaluation Center',
    'Western Mindanao State University',
  ].join('\n');

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Technical review invitation</title></head>
<body style="margin:0;padding:0;background:#f5f5f4;color:#17202d;font-family:Arial,Helvetica,sans-serif;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f5f5f4;"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:640px;background:#ffffff;">
<tr><td style="padding:28px 24px;background:#8b1026;color:#ffffff;"><p style="margin:0 0 8px;font-size:16px;font-weight:bold;">Western Mindanao State University</p><p style="margin:0;font-size:13px;line-height:1.6;">Research Development and Evaluation Center<br>Research Project Development Unit</p></td></tr>
<tr><td style="padding:28px 24px;font-size:15px;line-height:1.7;overflow-wrap:anywhere;word-break:break-word;">
<h1 style="margin:0 0 8px;font-size:22px;line-height:1.3;color:#17202d;">Technical review invitation (email-only)</h1>
<p style="margin:0 0 18px;font-size:13px;color:#475569;">${escapeHtml(code)}</p>
<p style="margin:0 0 16px;">Dear ${escapeHtml(greetingName)},</p>
<p style="margin:0 0 16px;">You have been invited to evaluate <strong>${escapeHtml(title)}</strong> by email. No portal account is required.</p>
<div style="margin:0 0 20px;padding:16px 18px;background:#f8fafc;border-left:3px solid #C8102E;">
<p style="margin:0 0 8px;font-size:14px;font-weight:bold;color:#17202d;">How to proceed by email</p>
<ol style="margin:0;padding-left:18px;font-size:14px;line-height:1.6;color:#334155;">
<li>Sign the attached <strong>Non-Disclosure Undertaking (.docx)</strong>.</li>
<li>Reply by email with a PDF or clear photo of your signed NDA.</li>
<li>Once RPDU verifies your signed NDA, we will email you the blinded proposal manuscript and Proposal Assessment Form.</li>
</ol>
</div>
<p style="margin:0 0 24px;font-size:13px;color:#475569;">Double-blind protocol: proponent identities remain hidden and your identity is shown only as an evaluator label.</p>
<p style="margin:0;">Respectfully,<br><strong>Research Project Development Unit</strong><br>Western Mindanao State University</p>
</td></tr></table></td></tr></table></body></html>`;

  return { subject, text, html };
};

/** Sends email-only invitation + NDA .docx attachment without portal links; never throws. */
const sendEmailOnlyAssignmentEmail = async ({ reviewId, code, title, reviewerName, email } = {}, deps = defaults) => {
  const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!validEmail(cleanEmail)) {
    return { status: 'SKIPPED', warning: null };
  }
  if (!deps.emailConfigured()) {
    return {
      status: 'NOT_CONFIGURED',
      warning: 'Email-only evaluator assigned, but SMTP email delivery is not configured — download and email the NDA template manually.',
    };
  }

  const displayName = (reviewerName || '').trim() || cleanEmail;
  try {
    const ndaBuffer = await deps.renderNda({ code, title, reviewerName: displayName, date: deps.manilaDate() });
    const filename = deps.fileNameForNda(code);
    const mail = buildEmailOnlyAssignmentEmail({ reviewerName: displayName, code, title });

    await deps.sendNotificationEmail({
      recipient: { name: displayName, email: cleanEmail },
      ...mail,
      attachments: [{ filename, content: ndaBuffer }],
      idempotencyKey: `email-only-evaluator-assignment-${reviewId}`,
    });
    return { status: 'SENT', warning: null };
  } catch (error) {
    console.warn(`[email-only assignment email] failed for review ${reviewId}: ${error?.message || 'unknown error'}`);
    return {
      status: 'FAILED',
      warning: 'Email-only evaluator assigned, but the NDA email could not be sent — download and email the NDA template manually.',
    };
  }
};

module.exports = {
  buildEvaluatorAssignmentEmail,
  sendEvaluatorAssignmentEmail,
  buildEmailOnlyAssignmentEmail,
  sendEmailOnlyAssignmentEmail,
};
