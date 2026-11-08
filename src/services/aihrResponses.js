function invitationResponse(invitation, now = new Date()) {
  const round = invitation?.round_number || 1;
  const recipients = invitation?.recipients || [];
  const sent = recipients.length > 0 && recipients.every((r) => r.status === 'sent' && r.messageId && Number.isFinite(Date.parse(r.sentAt)));
  const deadline = sent ? Math.max(...recipients.map((r) => Date.parse(r.sentAt))) + 48 * 60 * 60 * 1000 : null;
  const expired = deadline !== null && now.getTime() >= deadline;
  const proxies = (invitation?.proxy_requests || []).filter((p) => (p.invitation_round || 1) === round);
  const proxy = proxies.find((p) => p.status === 'APPROVED') || proxies.find((p) => p.status === 'PENDING') || proxies[0];
  const status = !sent ? 'NOT_SENT' : invitation.confirmed_at ? 'CONFIRMED' : invitation.declined_at ? 'DECLINED' : proxy ? `PROXY_${proxy.status}` : expired ? 'NO_REPLY' : 'AWAITING_REPLY';
  return {
    round, replyDeadline: deadline === null ? null : new Date(deadline).toISOString(), status,
    canReply: Boolean(invitation?.proponent_id && sent && !expired && !invitation.confirmed_at && !invitation.declined_at && !proxies.some((p) => p.status !== 'REJECTED')),
    canReinvite: Boolean(invitation?.proponent_id && sent && expired && !invitation.confirmed_at && !invitation.declined_at),
  };
}

const safeHistory = (invitation) => (invitation?.history || []).map((item) => ({
  round: item.round_number || 1, eventDate: item.event_date, eventTime: item.event_time, venue: item.venue,
  confirmedAt: item.confirmed_at || null, declinedAt: item.declined_at || null,
}));

async function replyToInvitation(db, { conceptId, userId, body }) {
  if (body?.response !== 'CONFIRMED') throw Object.assign(new Error('Accept the invitation or use the proxy request form if you cannot attend.'), { status: 400 });
  if (!body?.expectedVersion) throw Object.assign(new Error('Refresh the invitation before replying.'), { status: 409 });
  const result = await db.rpc('rpdu_reply_aihr_invitation', { p_concept_id: conceptId, p_user_id: userId, p_version: body.expectedVersion, p_response: body.response });
  if (result.error) throw Object.assign(new Error('This invitation changed, its reply window closed, or a proxy is already active. Refresh before replying.'), { status: 409 });
  return { response: body.response };
}

module.exports = { invitationResponse, safeHistory, replyToInvitation };
