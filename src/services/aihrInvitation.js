const { randomUUID } = require('node:crypto');
const queries = require('./aihrQueries');
const rules = require('./aihrRules');
const { localDate } = require('../utils/callWindow');
const { escapeHtml } = require('./letterTemplates');
const mail = require('./notificationMail');
const { fullName } = require('./pipelineQueries');
const { invitationResponse } = require('./aihrResponses');

const fail = (status, message) => Object.assign(new Error(message), { status });
const one = (value) => (Array.isArray(value) ? value[0] : value) || null;
const locked = (invitation) => invitation?.recipients.some((r) => ['sending', 'sent', 'uncertain'].includes(r.status));

function validateInvitation(body, now = new Date()) {
  if (!body?.eventDate || !rules.isValidDate(body.eventDate) || body.eventDate < localDate(now)) throw fail(400, 'Choose an AIHR date today or later in Manila.');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(body.eventTime || '')) throw fail(400, 'Enter the AIHR time in Manila (HH:MM).');
  if (typeof body.venue !== 'string' || !body.venue.trim() || body.venue.length > 500 || /[\x00-\x1f]/.test(body.venue)) throw fail(400, 'Enter the venue (up to 500 characters).');
  if (!Array.isArray(body.recipients) || body.recipients.length < 1 || body.recipients.length > 50) throw fail(400, 'List between 1 and 50 invitation recipients.');
  const emails = new Set();
  const recipients = body.recipients.map((recipient) => {
    const name = typeof recipient?.name === 'string' ? recipient.name.trim() : '';
    const email = typeof recipient?.email === 'string' ? recipient.email.trim().toLowerCase() : '';
    if (!name || name.length > 200 || /[\x00-\x1f]/.test(name)) throw fail(400, 'Enter each recipient’s name (up to 200 characters).');
    if (email.length > 254 || !/^[^\s@<>(),;:"\\]+@[^\s@<>(),;:"\\]+\.[^\s@<>(),;:"\\]+$/.test(email) || emails.has(email)) throw fail(400, 'Use valid, distinct recipient email addresses.');
    emails.add(email);
    // Delivery evidence is always assigned by the server, never accepted from the form.
    return { name, email, status: 'not_sent', sentAt: null, messageId: null };
  });
  return { event_date: body.eventDate, event_time: body.eventTime, venue: body.venue.trim(), recipients };
}

const AIHR_TEMPLATE_FILE = 'Template-RPDU_AIHR.pptx';
const configuredPortalUrl = () => (process.env.FRONTEND_URL || '').trim().replace(/\/$/, '');

function renderInvitation(title, invitation, recipient) {
  const subject = `WMSU RDEC | AIHR invitation | ${title}`;
  const portalBase = configuredPortalUrl();
  const templateLine = portalBase
    ? `Template: ${AIHR_TEMPLATE_FILE} (${portalBase}/${AIHR_TEMPLATE_FILE} — also downloadable in the portal under AIHR Invitations).`
    : `Template: ${AIHR_TEMPLATE_FILE} (downloadable in the portal under AIHR Invitations).`;
  const text = `Dear ${recipient.name},\n\nYou are invited to the Agency In-House Review (AIHR) for the research proposal “${title}”.\n\nDate: ${invitation.event_date}\nTime: ${invitation.event_time.slice(0, 5)} (Asia/Manila)\nVenue: ${invitation.venue}\n\nPlease reply within 2 days (48 hours) after this invitation is sent. Sign in to the portal, open AIHR Invitations, and accept the invitation to confirm attendance or request a proxy. If the reply window closes without a reply, RPDU may invite you again.\n\nPresentation PPT template\nPlease follow the RPDU PowerPoint (PPT) template when preparing your AIHR presentation and upload your presentation file (.ppt, .pptx, or .pdf) in the portal under AIHR Invitations before your review session.\n${templateLine}\n\nThe AIHR presentation and review will take place outside the system. Please coordinate with RPDU for the presentation arrangements and applicable evaluation materials.\n\nResearch Project Development Unit\nWestern Mindanao State University`;
  return { subject, text, html: `<html lang="en"><head><meta charset="utf-8"><title>AIHR invitation</title></head><body style="font:16px/1.6 Arial,sans-serif;color:#0f172a;max-width:700px;padding:24px"><h1 style="font-size:24px">AIHR invitation</h1>${text.split('\n\n').map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('')}</body></html>` };
}

async function loadForInvitation(db, conceptId, allPassers) {
  const row = await queries.loadAihrConcept(db, conceptId);
  if (!row) throw fail(404, 'Screened proposal not found.');
  const gate = rules.canInviteProponent(queries.factsOf(row));
  if (!gate.ok) throw fail(409, gate.reason);
  if (allPassers) await queries.assertCallReady(db, row.call_id);
  return row;
}

async function saveInvitation(db, { conceptId, actorId, body }) {
  const row = await loadForInvitation(db, conceptId, body.allPassers === true);
  const proponent = one(row.proponent);
  if (!proponent?.id || !proponent.email) throw fail(409, 'The proponent needs a valid profile and email address before inviting.');
  // Recipient identity comes from proposal ownership, never from the browser selection.
  const input = validateInvitation({ ...body, recipients: [{ name: fullName(proponent), email: proponent.email }] });
  const existing = one(row.invitation);
  const restart = body.restart === true;
  if (restart && (!existing || !invitationResponse(existing).canReinvite)) throw fail(409, 'Only unanswered or proxy invitations whose two-day reply window has closed can be invited again.');
  if (locked(existing) && !restart) throw fail(409, 'Invitation details are locked after sending starts. Keep the sent event details unchanged.');
  const values = { ...input, batch_required: body.allPassers === true, proponent_id: proponent.id, title: row.title, version: randomUUID(), updated_by: actorId, updated_at: new Date().toISOString() };
  if (existing && body.expectedVersion !== existing.version) throw fail(409, 'The invitation changed. Reload it before saving.');
  if (restart) {
    const result = await db.rpc('rpdu_restart_aihr_invitation', { p_concept_id: conceptId, p_actor_id: actorId, p_version: existing.version, p_event_date: input.event_date, p_event_time: input.event_time, p_venue: input.venue, p_all_passers: body.allPassers === true });
    const invitation = one(result.data);
    if (result.error || !invitation) throw fail(409, 'The invitation changed or cannot be invited again. Refresh before retrying.');
    return invitation;
  }
  const result = existing
    ? await db.from('aihr_invitations').update(values).eq('concept_proposal_id', conceptId).eq('version', existing.version).select('*').maybeSingle()
    : await db.from('aihr_invitations').insert({ ...values, concept_proposal_id: conceptId, created_by: actorId }).select('*').single();
  if (result.error || !result.data) throw fail(409, 'The invitation changed or could not be saved. Reload and try again.');
  return result.data;
}

async function sendInvitationRecipient(db, { conceptId, actorId, body }, deps = mail) {
  const row = await loadForInvitation(db, conceptId, body?.allPassers === true);
  const invitation = one(row.invitation);
  if (!invitation) throw fail(409, 'Save and review the AIHR invitation first.');
  if (invitation.batch_required && body?.allPassers !== true) await queries.assertCallReady(db, row.call_id);
  if (body?.expectedVersion !== invitation.version) throw fail(409, 'The invitation changed. Reload and review it before sending.');
  const recipient = invitation.recipients.find((r) => r.email === body.recipientEmail);
  if (!recipient) throw fail(400, 'Choose a recipient from the saved invitation.');
  if (recipient.status === 'sent') return { invitation, warning: null };
  if (invitation.recipients.some((r) => ['sending', 'uncertain'].includes(r.status))) throw fail(409, 'Delivery is in progress or unconfirmed. Staff must reconcile it before another send.');
  if (invitation.event_date < localDate(new Date())) throw fail(409, 'The AIHR invitation date has passed. Do not send a late invitation to unlock a verdict.');
  if (!deps.emailConfigured()) throw fail(503, 'Email delivery is not configured. The invitation remains unsent and verdicts stay locked.');
  const attemptId = randomUUID();
  const replaceRecipient = (patch) => invitation.recipients.map((r) => r.email === recipient.email ? { ...r, ...patch } : r);
  const claim = await db.from('aihr_invitations').update({ recipients: replaceRecipient({ status: 'sending', attemptId }), version: attemptId, updated_by: actorId, updated_at: new Date().toISOString() })
    .eq('concept_proposal_id', conceptId).eq('version', invitation.version).select('*').maybeSingle();
  if (claim.error || !claim.data) throw fail(409, 'The invitation changed or another send started. Reload its status.');
  let delivery;
  try {
    const messageId = await deps.sendNotificationEmail({ recipient, ...renderInvitation(invitation.title, invitation, recipient), idempotencyKey: attemptId });
    if (!messageId) throw new Error('Mail service did not return acceptance evidence.');
    delivery = { status: 'sent', sentAt: new Date().toISOString(), messageId, attemptId };
  } catch (error) {
    delivery = { status: error.code === 'DELIVERY_REJECTED' ? 'failed' : 'uncertain', sentAt: null, messageId: null, attemptId };
  }
  const saved = await db.from('aihr_invitations').update({ recipients: replaceRecipient(delivery), version: randomUUID(), updated_at: new Date().toISOString() })
    .eq('concept_proposal_id', conceptId).eq('version', attemptId).select('*').maybeSingle();
  if (saved.error || !saved.data) throw fail(503, 'Email was attempted but its status could not be saved. Do not resend; staff must reconcile delivery.');
  return { invitation: saved.data, warning: delivery.status === 'sent' ? null : delivery.status === 'failed' ? 'The mail service rejected the invitation. Correct the delivery problem and retry.' : 'Delivery is uncertain. Do not resend until staff reconcile delivery. Verdicts remain locked.' };
}

async function dispatchInvitation(db, { conceptId, actorId, body }, deps = mail) {
  const invitation = await saveInvitation(db, { conceptId, actorId, body });
  return sendInvitationRecipient(db, {
    conceptId, actorId,
    body: { expectedVersion: invitation.version, recipientEmail: invitation.recipients[0].email, allPassers: body.allPassers === true },
  }, deps);
}

module.exports = { validateInvitation, renderInvitation, saveInvitation, sendInvitationRecipient, dispatchInvitation };
