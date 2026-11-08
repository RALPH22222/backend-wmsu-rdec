const queries = require('./aihrQueries');
const rules = require('./aihrRules');
const storage = require('./pipelineStorage');
const { MAX_FILE_SIZE } = require('../middlewares/upload/pipelineUpload');
const { invitationResponse, safeHistory } = require('./aihrResponses');

const fail = (status, message) => Object.assign(new Error(message), { status });
const one = (value) => (Array.isArray(value) ? value[0] : value) || null;
const delivered = (invitation) => Boolean(invitation?.proponent_id && invitation.recipients?.some((r) => r.status === 'sent' && r.sentAt && r.messageId));
const PROXY_FIELDS = 'id, concept_proposal_id, invitation_round, requested_by, proxy_name, proxy_position, reason_text, reason_file_url, reason_file_name, reason_file_size, status, requested_at, decided_by, decided_at';

async function listMyInvitations(db, userId) {
  const { data, error } = await db.from('aihr_invitations').select(`concept_proposal_id, proponent_id, title, event_date, event_time, venue, recipients, version, round_number, confirmed_at, declined_at, history,
    concept:concept_proposals!inner(proponent_id, aihr:aihr_results(id), detail:detailed_proposals(technical_started_at)),
    proxy_requests:aihr_proxy_requests(${PROXY_FIELDS})`).eq('proponent_id', userId).eq('concept.proponent_id', userId).order('event_date', { ascending: false });
  if (error) throw fail(503, 'Unable to load your AIHR invitations. Try again.');
  return (data || []).filter(delivered).map((row) => ({
    conceptId: row.concept_proposal_id, title: row.title, eventDate: row.event_date, eventTime: row.event_time, venue: row.venue,
    version: row.version, response: invitationResponse(row), history: safeHistory(row),
    proxyRequests: row.proxy_requests || [],
    canRequestProxy: !one(one(row.concept)?.aihr) && !one(one(row.concept)?.detail)?.technical_started_at && invitationResponse(row).canReply,
    canConfirmAttendance: !one(one(row.concept)?.aihr) && !one(one(row.concept)?.detail)?.technical_started_at && invitationResponse(row).canReply,
  }));
}

async function requestProxy(db, { conceptId, userId, body, file }) {
  const row = await queries.loadAihrConcept(db, conceptId);
  const invitation = one(row?.invitation);
  if (!row || one(row.proponent)?.id !== userId || invitation?.proponent_id !== userId || !delivered(invitation)) throw fail(404, 'Invitation not found.');
  const gate = rules.canInviteProponent(queries.factsOf(row));
  if (!gate.ok) throw fail(409, gate.reason);
  if (!invitationResponse(invitation).canReply) throw fail(409, 'The reply window has closed, attendance is confirmed, or a proxy is already active.');
  const proxyName = typeof body?.proxyName === 'string' ? body.proxyName.trim() : '';
  const proxyPosition = typeof body?.proxyPosition === 'string' ? body.proxyPosition.trim() : '';
  if (!proxyName || proxyName.length > 200 || !proxyPosition || proxyPosition.length > 200 || /[\x00-\x1f]/.test(proxyName + proxyPosition)) throw fail(400, 'Enter the proxy’s name and position (up to 200 characters each).');
  const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
  if (reason.length > 5000 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(reason)) throw fail(400, 'Keep the reason within 5,000 characters.');
  if (!reason && !file) throw fail(400, 'Explain why you cannot attend in text or attach a PDF.');
  if (file && (file.mimetype !== 'application/pdf' || !/\.pdf$/i.test(file.originalname || '') || !Buffer.isBuffer(file.buffer)
    || file.buffer.length > MAX_FILE_SIZE || !file.buffer.subarray(0, 5).equals(Buffer.from('%PDF-'))
    || !file.buffer.subarray(-1024).includes(Buffer.from('%%EOF')))) throw fail(400, 'Attach a valid PDF no larger than 15 MB.');
  if ((invitation.proxy_requests || []).some((r) => (r.invitation_round || 1) === (invitation.round_number || 1) && r.status !== 'REJECTED')) throw fail(409, 'A proxy is already pending or approved for this invitation.');
  const fileUrl = file ? await storage.storeProxyReason(db, conceptId, file) : null;
  let data;
  try {
    const result = await db.from('aihr_proxy_requests').insert({ concept_proposal_id: conceptId, requested_by: userId, proxy_name: proxyName, proxy_position: proxyPosition, reason_text: reason, reason_file_url: fileUrl,
      reason_file_name: file ? file.originalname.replace(/[\\/\x00-\x1f]/g, '_').slice(-255) : null, reason_file_size: file ? file.buffer.length : null, invitation_round: invitation.round_number || 1, status: 'PENDING' }).select(PROXY_FIELDS).single();
    if (result.error) throw fail(result.error.code === '23505' ? 409 : 503, 'The proxy request could not be saved. Refresh the invitation before retrying.');
    data = result.data;
  } catch (error) {
    if (fileUrl) await storage.removeStoredFiles(db, [fileUrl]);
    throw error;
  }
  return data;
}

async function decideProxy(db, { requestId, actorId, body }) {
  if (!['APPROVED', 'REJECTED'].includes(body?.status)) throw fail(400, 'Choose Approve or Reject.');
  const { data, error } = await db.from('aihr_proxy_requests').update({ status: body.status, decided_by: actorId, decided_at: new Date().toISOString() }).eq('id', requestId).eq('status', 'PENDING').select(PROXY_FIELDS).maybeSingle();
  if (error) throw fail(409, 'The proxy request cannot be decided now. Refresh its status.');
  if (!data) throw fail(409, 'The proxy request has already been decided or is unavailable.');
  return data;
}

module.exports = { listMyInvitations, requestProxy, decideProxy };
