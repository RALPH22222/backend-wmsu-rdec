const { randomUUID } = require('node:crypto');
const { escapeHtml, fullName } = require('./letterTemplates');
const { manilaDate } = require('./actionSheetDocx');
const mail = require('./notificationMail');
const CODE = 'AIHR_PASS_NOTICE';
const NEXT = 'Your proposal is qualified to proceed to technical review. If AIHR led to changes, submit an updated manuscript through Detailed Proposal Submission before reviewers are assigned. An identical second upload is not required. Later technical, budget, and implementation approvals remain separate.';

function renderAihrPassNotice({ title, recipient, letterDate, presentedOn, remarks }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>AIHR qualification notice</title><style>body{font:16px/1.6 Georgia,serif;color:#17202d;max-width:700px;margin:auto;padding:32px}header{font:16px/1.5 Arial,sans-serif}h1{font-size:23px}@media print{body{padding:0}}</style></head><body><header><strong>Western Mindanao State University</strong><br>Research Development and Evaluation Center<br>Research Project Development Unit</header><p>Date: ${escapeHtml(letterDate)}</p><h1>AIHR qualification notice</h1><p>Dear ${escapeHtml(fullName(recipient))},</p><p>Your research proposal, “${escapeHtml(title)}”, received an AIHR outcome of PASS${presentedOn ? ` following the presentation on ${escapeHtml(presentedOn)}` : ''}.</p><p>${NEXT}</p>${remarks ? `<p>Recorded remarks: ${escapeHtml(remarks).replace(/\r?\n/g, '<br>')}</p>` : ''}<p>Research Project Development Unit</p></body></html>`;
}

async function dispatchAihrPassNotice(db, { concept, result, actorId }, deps = mail) {
  const fail = (message) => { throw new Error(message); };
  const person = await db.from('users').select('id,first_name,middle_name,last_name,suffix,email').eq('id', concept.proponent_id).maybeSingle();
  if (person.error || !person.data) fail('The proponent record could not be read.');
  const recipient = person.data;
  const read = () => db.from('official_letters').select('id,template_variables').eq('concept_proposal_id', concept.id).eq('recipient_id', recipient.id).eq('template_code', CODE).is('superseded_at', null).maybeSingle();
  let existing = await read();
  if (existing.error) fail('The existing notice could not be read.');
  if (!existing.data) {
    const letterDate = manilaDate();
    const variables = { title: concept.title, recipientName: fullName(recipient), presentedOn: result.presented_on, remarks: result.remarks || '', dispatch: { emailStatus: 'not_sent', emailKey: randomUUID() } };
    const saved = await db.from('official_letters').insert({ concept_proposal_id: concept.id, recipient_id: recipient.id, template_code: CODE, letter_date: letterDate, issued_by: actorId, template_variables: variables, rendered_html: renderAihrPassNotice({ title: concept.title, recipient, letterDate, presentedOn: result.presented_on, remarks: result.remarks }) }).select('id,template_variables').single();
    if (saved.error?.code === '23505') existing = await read();
    else existing = saved;
    if (existing.error || !existing.data) fail('The portal notice could not be issued.');
  }
  const letter = existing.data;
  const variables = letter.template_variables;
  const dispatch = variables.dispatch;
  if (dispatch.emailStatus === 'sent') return { warning: null };
  if (['sending', 'uncertain'].includes(dispatch.emailStatus)) return { warning: 'The portal notice is available. Email delivery is unconfirmed; do not retry sending until staff reconcile delivery.' };
  if (!deps.emailConfigured()) return { warning: 'The notice is available in the portal. Email delivery is not configured.' };
  const claimed = await db.from('official_letters').update({ template_variables: { ...variables, dispatch: { ...dispatch, emailStatus: 'sending' } } })
    .eq('id', letter.id).is('superseded_at', null).eq('template_variables->dispatch->>emailStatus', dispatch.emailStatus).select('id');
  if (claimed.error) fail('Email delivery could not be reserved. Retry the recorded outcome.');
  if (!claimed.data?.length) return { warning: 'The notice changed or email delivery is already in progress. Refresh its status.' };
  let next;
  try {
    const messageId = await deps.sendNotificationEmail({ recipient: { name: fullName(recipient), email: recipient.email }, subject: `WMSU RDEC | AIHR passed | ${concept.title}`, text: `Your proposal "${concept.title}" passed AIHR.\n\n${NEXT}`, html: renderAihrPassNotice({ title: concept.title, recipient, letterDate: manilaDate(), presentedOn: result.presented_on, remarks: result.remarks }), idempotencyKey: dispatch.emailKey });
    next = { ...dispatch, emailStatus: 'sent', emailSentAt: new Date().toISOString(), emailMessageId: messageId };
  } catch (error) {
    next = { ...dispatch, emailStatus: error.code === 'DELIVERY_REJECTED' ? 'failed' : 'uncertain', emailAttemptedAt: new Date().toISOString() };
  }
  const saved = await db.from('official_letters').update({ template_variables: { ...variables, dispatch: next } }).eq('id', letter.id);
  return { warning: saved.error ? 'The notice is in the portal, but email status could not be saved. Staff must reconcile delivery before retrying.' : next.emailStatus === 'sent' ? null : `The notice is in the portal. Email delivery ${next.emailStatus === 'failed' ? 'failed; save the outcome again to retry' : 'is uncertain; staff must reconcile delivery before retrying'}.` };
}

module.exports = { CODE, NEXT, renderAihrPassNotice, dispatchAihrPassNotice };
