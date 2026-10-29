// Flow 5.1: the en banc notice. Recording APPROVED_FOR_IMPLEMENTATION issues (or replaces) a system
// letter to the proponent in official_letters and emails it once when SMTP is configured. Email is
// best-effort: its outcome is recorded on template_variables.dispatch and surfaced as a warning.
// Only a failure to write the letter itself is an error (503).
const { randomUUID } = require('node:crypto');
const { CODES, fullName, renderLetter, escapeHtml } = require('./letterTemplates');
const { manilaDate } = require('./actionSheetDocx');

const defaults = {
  emailConfigured: (...args) => require('./screeningMail').emailConfigured(...args),
  sendNotificationEmail: (...args) => require('./notificationMail').sendNotificationEmail(...args),
};

const fail = (status, message) => Object.assign(new Error(message), { status });
const portalUrl = () => (process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/$/, '');
const longDate = (value) => new Intl.DateTimeFormat('en-PH', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${value}T12:00:00Z`));
const validEmail = (value) => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value || '');

const NOT_CONFIGURED = 'Email delivery is not configured — the notice is available in the proponent portal only.';
const EMAIL_FAILED = 'The notice was issued in the portal but the email could not be sent.';

const noticeEmail = ({ name, title, link, deliberatedOn, note }) => {
  const subject = `WMSU RDEC | Qualified for technical review | ${title}`;
  const held = deliberatedOn ? ` held on ${longDate(deliberatedOn)}` : '';
  const intro = `We are pleased to inform you that, after the en banc deliberation${held}, your research proposal "${title}" has been qualified to proceed to technical review.`;
  const next = 'You may now proceed to technical review. If AIHR led to changes, submit an updated manuscript through Detailed Proposal Submission before reviewers are assigned. An identical second upload is not required. Later technical, budget, and implementation approvals remain separate.';
  const text = [
    `Dear ${name},`, '', intro, '', next, '',
    ...(note ? ['Deliberation note', note, ''] : []),
    `Read the formal notice in the portal: ${link}`, '',
    'Should you have any clarifications, kindly visit RDEC-RPDU.', '',
    'Respectfully,', 'Research Project Development Unit', 'Research Development and Evaluation Center', 'Western Mindanao State University',
  ].join('\n');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Qualified for technical review</title></head>
<body style="margin:0;padding:0;background:#f5f5f4;color:#17202d;font-family:Arial,Helvetica,sans-serif;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f5f5f4;"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:640px;background:#ffffff;">
<tr><td style="padding:28px 24px;background:#8b1026;color:#ffffff;"><p style="margin:0 0 8px;font-size:16px;font-weight:bold;">Western Mindanao State University</p><p style="margin:0;font-size:13px;line-height:1.6;">Research Development and Evaluation Center<br>Research Project Development Unit</p></td></tr>
<tr><td style="padding:28px 24px;font-size:15px;line-height:1.7;overflow-wrap:anywhere;word-break:break-word;">
<h1 style="margin:0 0 24px;font-size:24px;line-height:1.3;color:#17202d;">Qualified for technical review</h1>
<p style="margin:0 0 16px;">Dear ${escapeHtml(name)},</p><p style="margin:0 0 16px;">${escapeHtml(intro)}</p><p style="margin:0 0 24px;">${escapeHtml(next)}</p>
${note ? `<h2 style="margin:0 0 12px;font-size:18px;">Deliberation note</h2><div style="margin:0 0 24px;padding:18px;background:#f8fafc;color:#334155;">${escapeHtml(note).replace(/\r?\n/g, '<br>')}</div>` : ''}
<p style="margin:0 0 24px;"><a href="${escapeHtml(link)}" style="display:inline-block;padding:10px 18px;background:#C8102E;color:#ffffff;text-decoration:none;font-weight:bold;">Read the formal notice</a></p>
<p style="margin:0 0 24px;font-size:13px;color:#475569;">Or open this link: ${escapeHtml(link)}</p>
<p style="margin:0;">Respectfully,<br><strong>Research Project Development Unit</strong><br>Western Mindanao State University</p>
</td></tr></table></td></tr></table></body></html>`;
  return { subject, text, html };
};

/** Issues or replaces the notice for an APPROVED_FOR_IMPLEMENTATION decision. → { letterId, emailStatus, warning } */
const dispatchEnBancNotice = async (db, { concept, decision = {}, actorId }, deps = defaults) => {
  let proponent = null;
  try {
    const { data, error } = await db.from('users').select('id,first_name,middle_name,last_name,suffix,email').eq('id', concept.proponent_id).maybeSingle();
    if (error) throw new Error(error.message);
    proponent = data;
  } catch (error) {
    console.warn(`[en banc notice] proponent lookup failed for concept ${concept?.id}: ${error.message}`);
  }
  if (!proponent) {
    return { letterId: null, emailStatus: 'not_sent', warning: 'The decision was saved, but the en banc notice could not be issued because the proponent record could not be read.' };
  }

  const title = concept.title || 'Research proposal';
  const deliberatedOn = decision.deliberated_on || null;
  const note = typeof decision.note === 'string' ? decision.note.trim() : '';
  const letterDate = deliberatedOn || manilaDate();
  const recipientName = fullName(proponent);
  const html = renderLetter({ templateCode: CODES.enBanc, title, recipient: proponent, letterDate, deliberatedOn, note });

  const { data: existing, error: readError } = await db.from('official_letters').select('id,template_variables')
    .eq('concept_proposal_id', concept.id).eq('template_code', CODES.enBanc).eq('recipient_id', proponent.id).is('superseded_at', null)
    .order('issued_at', { ascending: false }).limit(1).maybeSingle();
  if (readError) throw fail(503, `Unable to issue the en banc notice: ${readError.message}`);

  let dispatch = existing?.template_variables?.dispatch || { emailStatus: 'not_sent', emailKey: randomUUID() };
  if (!dispatch.emailKey) dispatch = { ...dispatch, emailKey: randomUUID() };
  const variables = { title, recipientName, outcome: 'APPROVED_FOR_IMPLEMENTATION', deliberatedOn, note, dispatch };
  const fields = { letter_date: letterDate, template_variables: variables, rendered_html: html, issued_by: actorId };
  const { data: written, error: writeError } = existing
    ? await db.from('official_letters').update({ ...fields, issued_at: new Date().toISOString() }).eq('id', existing.id).select('id').single()
    : await db.from('official_letters').insert({ concept_proposal_id: concept.id, template_code: CODES.enBanc, recipient_id: proponent.id, ...fields }).select('id').single();
  if (writeError || !written) throw fail(503, `Unable to issue the en banc notice: ${writeError?.message || 'no row returned'}`);
  const letterId = written.id;

  if (dispatch.emailStatus === 'sent') return { letterId, emailStatus: 'sent', warning: null };
  if (!deps.emailConfigured()) return { letterId, emailStatus: dispatch.emailStatus || 'not_sent', warning: NOT_CONFIGURED };

  let warning = null;
  const attemptedAt = new Date().toISOString();
  try {
    if (!validEmail(proponent.email)) throw Object.assign(new Error('The proponent has no valid email address.'), { code: 'NO_ADDRESS' });
    const messageId = await deps.sendNotificationEmail({
      recipient: { name: recipientName, email: proponent.email },
      ...noticeEmail({ name: recipientName, title, link: `${portalUrl()}/proponent/letters/${letterId}/preview`, deliberatedOn, note }),
      idempotencyKey: dispatch.emailKey,
    });
    dispatch = { ...dispatch, emailStatus: 'sent', emailTo: proponent.email, emailSentAt: new Date().toISOString(), emailMessageId: messageId, emailAttemptedAt: attemptedAt, emailError: '' };
  } catch (error) {
    console.warn(`[en banc notice] email for letter ${letterId} failed: ${error.code || ''} ${error.message}`);
    dispatch = {
      ...dispatch, emailStatus: 'failed', emailTo: proponent.email || '', emailAttemptedAt: attemptedAt,
      emailError: error.code === 'NO_ADDRESS' ? error.message : error.code === 'DELIVERY_UNCERTAIN' ? 'Email delivery could not be confirmed.' : 'Email could not be sent.',
    };
    warning = EMAIL_FAILED;
  }

  const { error: dispatchError } = await db.from('official_letters').update({ template_variables: { ...variables, dispatch } }).eq('id', letterId);
  if (dispatchError) {
    console.warn(`[en banc notice] could not record the email status of letter ${letterId}: ${dispatchError.message}`);
    if (dispatch.emailStatus === 'sent') warning = 'The notice was emailed, but its email status could not be saved.';
  }
  return { letterId, emailStatus: dispatch.emailStatus, warning };
};

/** Withdraws the portal copy while retaining the issued notice for staff history. */
const retractEnBancNotice = async (db, conceptId) => {
  const { data, error } = await db.from('official_letters').select('id,template_variables')
    .eq('concept_proposal_id', conceptId).eq('template_code', CODES.enBanc).is('superseded_at', null);
  if (error) throw fail(503, `Unable to read the en banc notice: ${error.message}`);
  const rows = Array.isArray(data) ? data : data ? [data] : [];
  if (!rows.length) return { removed: false, emailWasSent: false };
  const { error: deleteError } = await db.from('official_letters').update({ superseded_at: new Date().toISOString() })
    .eq('concept_proposal_id', conceptId).eq('template_code', CODES.enBanc).is('superseded_at', null);
  if (deleteError) throw fail(503, `Unable to remove the en banc notice: ${deleteError.message}`);
  return { removed: true, emailWasSent: rows.some((row) => row.template_variables?.dispatch?.emailStatus === 'sent') };
};

module.exports = { dispatchEnBancNotice, retractEnBancNotice };
