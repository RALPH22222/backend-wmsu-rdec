const { randomUUID, createHash } = require('node:crypto');
const { CODES, fullName } = require('./letterTemplates');
const { emailConfigured, sendScreeningEmail } = require('./screeningMail');

const fail = (status, message) => Object.assign(new Error(message), { status });
const newDispatch = (hold = false) => ({ version: randomUUID(), portalSentAt: null, emailStatus: 'not_sent', approvalRequired: hold });
// Existing letters were published when issued. Keep those recipient records accessible.
const portalVisible = (letter) => !letter.superseded_at && (letter.template_code !== CODES.screening || !letter.template_variables?.dispatch || Boolean(letter.template_variables.dispatch.portalSentAt));
const read = async (query) => { const { data, error } = await query; if (error) throw fail(503, 'Unable to read screening dispatch records.'); return data; };
const previewDigest = (letter, person) => createHash('sha256').update(JSON.stringify([letter.rendered_html, person.id, fullName(person), person.email])).digest('hex');
const previewScreeningDispatch = async (db, id) => {
  const letter = await read(db.from('official_letters').select('*').eq('id', id).eq('template_code', CODES.screening).maybeSingle());
  if (!letter) throw fail(404, 'Issued screening letter not found.');
  const person = await read(db.from('users').select('id,first_name,middle_name,last_name,suffix,email').eq('id', letter.recipient_id).maybeSingle());
  if (!person) throw fail(404, 'Letter recipient not found.');
  return { html: letter.rendered_html, digest: previewDigest(letter, person), recipientName: fullName(person), recipientEmail: person.email || '' };
};

const updateDispatch = async (db, letter, changes) => {
  const variables = letter.template_variables || {};
  const previous = variables.dispatch || { portalSentAt: letter.issued_at };
  const dispatch = { ...previous, ...changes, version: randomUUID() };
  let query = db.from('official_letters').update({ template_variables: { ...variables, dispatch } }).eq('id', letter.id).eq('template_code', CODES.screening);
  query = previous.version ? query.eq('template_variables->dispatch->>version', previous.version) : query.is('template_variables->dispatch->>version', null);
  const updated = await read(query.select('*').maybeSingle());
  if (!updated) throw fail(409, 'This letter changed or another dispatch is in progress. Reload the dispatch page.');
  return updated;
};

const summary = (letter, recipient) => {
  const dispatch = letter.template_variables?.dispatch || {};
  return {
    id: letter.id, proposalId: letter.concept_proposal_id, title: letter.template_variables?.title || 'Concept proposal',
    decision: letter.template_variables?.screeningDecision, recipientName: recipient ? fullName(recipient) : letter.template_variables?.recipientName || 'Proponent',
    recipientEmail: recipient?.email || '', issuedAt: letter.issued_at,
    portalSentAt: dispatch.portalSentAt || (!letter.template_variables?.dispatch ? letter.issued_at : null),
    emailStatus: dispatch.emailStatus || 'not_sent', emailSentAt: dispatch.emailSentAt || null,
    emailTo: dispatch.emailTo || '', emailError: dispatch.emailError || '',
    version: dispatch.version || null,
    approvalRequired: Boolean(dispatch.approvalRequired), approvedAt: dispatch.approvedAt || null,
    approvalName: dispatch.approvalName || '',
  };
};

const getProposalScreeningLetter = async (db, proposalId) => {
  const letter = await read(db.from('official_letters').select('*').eq('concept_proposal_id', proposalId).eq('template_code', CODES.screening).maybeSingle());
  if (!letter) return null;
  const preview = await previewScreeningDispatch(db, letter.id);
  return { ...summary(letter), ...preview, variables: letter.template_variables, letterDate: letter.letter_date };
};

const approveScreeningLetter = async (db, id, actorId, input) => {
  let letter = await read(db.from('official_letters').select('*').eq('id', id).eq('template_code', CODES.screening).maybeSingle());
  if (!letter) throw fail(404, 'Screening letter not found.');
  if (input?.confirmed !== true || typeof input.approvalName !== 'string' || !input.approvalName.trim() || input.approvalName.trim().length > 200) throw fail(400, 'Confirm approval was obtained and record the approving signatory’s name.');
  const preview = await previewScreeningDispatch(db, id);
  if (input.digest !== preview.digest || input.version !== (letter.template_variables?.dispatch?.version || null)) throw fail(409, 'The letter changed. Review it again before recording approval.');
  if (!letter.template_variables?.dispatch?.approvalRequired) throw fail(409, 'This letter does not require approval.');
  if (!letter.template_variables.dispatch.approvedAt) letter = await updateDispatch(db, letter, { approvedAt: new Date().toISOString(), approvedBy: actorId, approvalName: input.approvalName.trim() });
  return summary(letter);
};

const listScreeningDispatch = async (db) => {
  const letters = await read(db.from('official_letters').select('id,concept_proposal_id,recipient_id,template_code,template_variables,issued_at').eq('template_code', CODES.screening).order('issued_at', { ascending: false, nullsFirst: false }).limit(200));
  const ids = [...new Set((letters || []).map((letter) => letter.recipient_id))];
  const recipients = ids.length ? await read(db.from('users').select('id,first_name,middle_name,last_name,suffix,email').in('id', ids)) : [];
  const byId = new Map((recipients || []).map((recipient) => [recipient.id, recipient]));
  return { emailAvailable: emailConfigured(), letters: (letters || []).map((letter) => summary(letter, byId.get(letter.recipient_id))) };
};

const dispatchScreeningLetter = async (db, id, channel, actorId, generatePdf, digest) => {
  if (!['portal', 'email', 'both'].includes(channel)) throw fail(400, 'Choose portal, email, or both delivery channels.');
  let letter = await read(db.from('official_letters').select('*').eq('id', id).eq('template_code', CODES.screening).maybeSingle());
  if (!letter) throw fail(404, 'Issued screening letter not found. Generate and issue the letter first.');
  const [concept, screening, person] = await Promise.all([
    read(db.from('concept_proposals').select('proponent_id').eq('id', letter.concept_proposal_id).maybeSingle()),
    read(db.from('preliminary_screenings').select('decision,rejection_reason').eq('proposal_id', letter.concept_proposal_id).maybeSingle()),
    read(db.from('users').select('id,first_name,middle_name,last_name,suffix,email').eq('id', letter.recipient_id).maybeSingle()),
  ]);
  if (!concept || !person || concept.proponent_id !== letter.recipient_id) throw fail(409, 'The letter recipient no longer matches the proposal owner. Regenerate the letter.');
  if (digest !== previewDigest(letter, person)) throw fail(409, 'The letter or recipient changed after your preview. Review it again before sending.');
  const variables = letter.template_variables || {};
  if (!screening || screening.decision !== variables.screeningDecision || (screening.rejection_reason || '') !== (variables.screeningReason || '')) throw fail(409, 'Screening feedback changed after this letter was generated. Regenerate the letter before sending.');
  const previous = variables.dispatch || {};
  if (previous.approvalRequired && !previous.approvedAt) throw fail(409, 'This letter is held for approval/signature. Record approval before sending.');
  const wantsEmail = channel !== 'portal' && previous.emailStatus !== 'sent';
  const wantsPortal = channel !== 'email' && !portalVisible(letter);
  if (previous.emailStatus === 'sending' || previous.emailStatus === 'unknown') throw fail(409, 'An email is in progress or its outcome is uncertain. Check the sending mailbox before another dispatch.');
  if (wantsEmail && !emailConfigured()) throw fail(503, 'Email delivery is not configured. You can send this letter through the portal.');
  if (wantsEmail && !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(person.email || '')) throw fail(400, 'The proponent needs a valid email address before email delivery.');
  if (!wantsEmail && !wantsPortal) return summary(letter, person);
  const now = new Date().toISOString();
  letter = await updateDispatch(db, letter, {
    ...(wantsPortal ? { portalSentAt: now, portalSentBy: actorId } : {}),
    ...(wantsEmail ? { emailStatus: 'sending', emailKey: randomUUID(), emailTo: person.email, emailAttemptedAt: now, emailSentBy: actorId, emailError: '' } : {}),
  });
  if (!wantsEmail) return summary(letter, person);
  let messageId;
  let attemptedEmail = false;
  try {
    const pdf = await generatePdf(letter.rendered_html);
    const [latestScreening, latestPerson] = await Promise.all([
      read(db.from('preliminary_screenings').select('decision,rejection_reason').eq('proposal_id', letter.concept_proposal_id).maybeSingle()),
      read(db.from('users').select('id,first_name,middle_name,last_name,suffix,email').eq('id', letter.recipient_id).maybeSingle()),
    ]);
    if (!latestScreening || latestScreening.decision !== screening.decision || (latestScreening.rejection_reason || '') !== (screening.rejection_reason || '') || !latestPerson || previewDigest(letter, latestPerson) !== digest) throw fail(409, 'The screening result or recipient changed while preparing the email. Review the letter again before sending.');
    attemptedEmail = true;
    messageId = await sendScreeningEmail({ recipient: { name: fullName(person), email: person.email }, title: variables.title, decision: screening.decision, comments: screening.rejection_reason, pdf, idempotencyKey: letter.template_variables.dispatch.emailKey });
  } catch (error) {
    const uncertain = attemptedEmail && (error.code === 'DELIVERY_UNCERTAIN' || error.name === 'TimeoutError' || error.name === 'AbortError' || error instanceof TypeError);
    const message = error.status === 409 ? error.message : uncertain ? 'Email delivery could not be confirmed. Check the email provider log before retrying.' : 'Email could not be sent. Check the sender configuration and try again.';
    await updateDispatch(db, letter, { emailStatus: uncertain ? 'unknown' : 'failed', emailError: message });
    throw fail(error.status === 409 ? 409 : 502, message);
  }
  try {
    letter = await updateDispatch(db, letter, { emailStatus: 'sent', emailSentAt: new Date().toISOString(), emailMessageId: messageId, emailError: '' });
  } catch { throw fail(503, 'The email was accepted, but its status could not be saved. Check the sending mailbox before retrying.'); }
  return summary(letter, person);
};

module.exports = { newDispatch, portalVisible, listScreeningDispatch, previewScreeningDispatch, dispatchScreeningLetter, getProposalScreeningLetter, approveScreeningLetter };
