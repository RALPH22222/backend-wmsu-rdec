const { createHash } = require('node:crypto');
const { getCallWindow, localDate } = require('../utils/callWindow');
const { invitationResponse } = require('./aihrResponses');
const { canLogVerdict } = require('./aihrRules');
const { isPlaceholderUrl } = require('./pipelineRules');

const one = (value) => (Array.isArray(value) ? value[0] : value) || null;
const DAY = 24 * 60 * 60 * 1000;
const fail = (status, message) => Object.assign(new Error(message), { status });
const selection = `id, call_id, proponent_id, title, submitted_at,
  screening:preliminary_screenings(decision, reviewed_at),
  detail:detailed_proposals(detailed_file_url, submitted_at, status, technical_started_at),
  invitation:aihr_invitations(proponent_id, round_number, event_date, event_time, recipients, confirmed_at, declined_at,
    proxy_requests:aihr_proxy_requests(id, invitation_round, status, requested_at, decided_at)),
  aihr:aihr_results(verdict, logged_at, updated_at)`;

const personName = (person) => (person ? [person.first_name, person.middle_name, person.last_name, person.suffix].filter(Boolean).join(' ') : '');
const INVITE_SELECTION = 'id, email, accepted_at, accepted_user:users!temporary_evaluator_email_invitations_accepted_user_id_fkey(first_name, middle_name, last_name, suffix)';

/** Current workflow updates and outstanding tasks; source records remain authoritative. */
function buildNotifications({ proposals = [], calls = [], evaluatorInvites = [], role, userId, now = new Date() }) {
  if (!['PROPONENT', 'RPDU', 'ADMIN'].includes(role)) return [];
  const staff = role !== 'PROPONENT';
  const base = role === 'ADMIN' ? '/admin' : '/rpdu';
  const items = [];
  const add = (kind, source, version, title, message, href, createdAt, dueAt = null) => {
    if (!Number.isFinite(Date.parse(createdAt))) return;
    const id = createHash('sha256').update(JSON.stringify([kind, source, version])).digest('hex');
    items.push({ id, title, message, href, createdAt, dueAt });
  };
  for (const call of calls) {
    if (getCallWindow(call, now.getTime()).status !== 'OPEN') continue;
    const href = staff ? base : '/proponent/submit';
    add('call-open', call.id, call.start_date, 'Call for proposals open', call.title, href, call.start_date);
    // Call windows close at the end of the Manila calendar date, as in submission validation.
    const due = new Date(`${localDate(call.end_date)}T23:59:59.999+08:00`);
    if (due - now <= DAY && due > now) {
      add('call-deadline', call.id, due.toISOString(), 'Call deadline reminder', call.title, href, new Date(due - DAY).toISOString(), due.toISOString());
    }
  }
  for (const proposal of proposals) {
    if (!staff && proposal.proponent_id !== userId) continue;
    const screening = one(proposal.screening);
    const detail = one(proposal.detail);
    const aihr = one(proposal.aihr);
    const invitation = one(proposal.invitation);
    const detailReceived = detail && !isPlaceholderUrl(detail.detailed_file_url, process.env.SUPABASE_URL);
    const technicalStarted = Boolean(detail && (detail.technical_started_at || detail.status !== 'PENDING_ASSIGNMENT'));
    const href = staff ? `${base}/screening/${proposal.id}` : `/proponent/proposals/${proposal.id}`;
    if (!staff || !screening) {
      add('submission', proposal.id, proposal.submitted_at, staff ? 'Concept awaiting screening' : 'Concept proposal received', proposal.title, href, proposal.submitted_at);
    }
    if (screening && !staff) {
      add('screening', proposal.id, [screening.decision, screening.reviewed_at], `Preliminary screening: ${screening.decision === 'PASS' ? 'Passed' : 'Failed'}`, proposal.title, href, screening.reviewed_at);
    }
    if (screening?.decision !== 'PASS') continue;
    if (!detailReceived && !aihr && !technicalStarted) {
      add('detail-needed', proposal.id, screening.reviewed_at, staff ? 'Detailed manuscript outstanding' : 'Submit your detailed manuscript', proposal.title,
        staff ? `${base}/aihr-invitations` : '/proponent/detailed-proposals', screening.reviewed_at);
    }
    if (detailReceived && !staff) {
      add('detail-received', proposal.id, detail.submitted_at, 'Detailed manuscript received', proposal.title, '/proponent/detailed-proposals', detail.submitted_at);
    }
    const response = invitationResponse(invitation, now);
    const sent = response.replyDeadline !== null;
    const bound = invitation?.proponent_id === proposal.proponent_id;
    const invitationHref = staff ? `${base}/aihr-invitations` : '/proponent/aihr-invitations';
    if (staff && detailReceived && !aihr && !technicalStarted && !sent) {
      add('invite-needed', proposal.id, detail.submitted_at, 'Detailed manuscript ready for AIHR invitation', proposal.title, invitationHref, detail.submitted_at);
    }
    if (sent && (staff || bound)) {
      const sentAt = new Date(Date.parse(response.replyDeadline) - 2 * DAY).toISOString();
      if (!staff) add('aihr-invitation', proposal.id, response.round, 'AIHR invitation received', proposal.title, invitationHref, sentAt, response.replyDeadline);
      if (!aihr && !technicalStarted) {
        if (!staff && response.canReply && Date.parse(response.replyDeadline) - now.getTime() <= DAY) {
          add('reply-deadline', proposal.id, response.round, 'AIHR reply deadline reminder', proposal.title, invitationHref, new Date(Date.parse(response.replyDeadline) - DAY).toISOString(), response.replyDeadline);
        }
        if (staff && response.status === 'CONFIRMED') {
          add('aihr-confirmed', proposal.id, response.round, 'AIHR attendance confirmed', proposal.title, invitationHref, invitation.confirmed_at);
        }
        if (staff && response.canReinvite && response.status !== 'DECLINED') {
          add('aihr-expired', proposal.id, response.round, 'AIHR reply window expired', proposal.title, invitationHref, response.replyDeadline);
        }
        for (const proxy of invitation.proxy_requests || []) {
          if ((proxy.invitation_round || 1) !== response.round) continue;
          if (staff && proxy.status === 'PENDING') {
            add('proxy-pending', proxy.id, response.round, 'AIHR proxy request awaiting decision', proposal.title, invitationHref, proxy.requested_at);
          } else if (!staff && ['APPROVED', 'REJECTED'].includes(proxy.status)) {
            add('proxy-decision', proxy.id, proxy.status, `AIHR proxy request ${proxy.status.toLowerCase()}`, proposal.title, invitationHref, proxy.decided_at);
          }
        }
        if (staff && canLogVerdict({ screeningDecision: screening.decision, detailedSubmitted: detailReceived, technicalStarted, invitation }, now).ok) {
          add('verdict-needed', proposal.id, response.round, 'AIHR outcome ready to record', proposal.title, `${base}/aihr`, `${invitation.event_date}T00:00:00+08:00`);
        }
      }
    }
    if (aihr && !staff) {
      const verdict = { CONDITIONALLY_APPROVED: 'Conditionally approved', FAIL: 'Failed', PASS: 'Passed' }[aihr.verdict] || aihr.verdict;
      add('aihr-result', proposal.id, [aihr.verdict, aihr.updated_at || aihr.logged_at], `AIHR result: ${verdict}`, proposal.title, '/proponent/detailed-proposals', aihr.updated_at || aihr.logged_at);
    }
  }
  if (staff) {
    for (const invite of evaluatorInvites) {
      if (!invite?.accepted_at) continue;
      const account = one(invite.accepted_user);
      const name = personName(account);
      const message = name
        ? `${name} (${invite.email}) set up their evaluator account.`
        : `${invite.email} set up their evaluator account.`;
      add('evaluator-invite-accepted', invite.id, invite.accepted_at, 'Evaluator invitation accepted', message, `${base}?tab=evaluators`, invite.accepted_at);
    }
  }
  return items.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.id.localeCompare(b.id));
}

async function readOptionalInvitePages(db) {
  const rows = [];
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await db.from('temporary_evaluator_email_invitations').select(INVITE_SELECTION).order('id').range(offset, offset + 499);
    if (error) {
      if (['PGRST205', '42P01'].includes(error.code)) return [];
      throw fail(503, 'Unable to load notifications. Check the notification migration and try again.');
    }
    rows.push(...(data || []));
    if (!data || data.length < 500) return rows;
  }
}

async function readPages(makeQuery) {
  const rows = [];
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await makeQuery().range(offset, offset + 499);
    if (error) throw fail(503, 'Unable to load notifications. Check the notification migration and try again.');
    rows.push(...(data || []));
    if (!data || data.length < 500) return rows;
  }
}

async function currentNotifications(db, { userId, role, submissionCallId }, now = new Date()) {
  if (!['PROPONENT', 'RPDU', 'ADMIN'].includes(role)) return [];
  const staff = role !== 'PROPONENT';
  const [proposals, calls, evaluatorInvites] = await Promise.all([
    readPages(() => {
      let query = db.from('concept_proposals').select(selection).order('id');
      if (role === 'PROPONENT') query = query.eq('proponent_id', userId);
      return query;
    }),
    role === 'PROPONENT' && !submissionCallId ? [] : readPages(() => {
      let query = db.from('call_for_proposals').select('id,title,status,start_date,end_date').eq('status', 'OPEN').order('id');
      if (role === 'PROPONENT') query = query.eq('id', submissionCallId);
      return query;
    }),
    staff ? readOptionalInvitePages(db) : [],
  ]);
  return buildNotifications({ proposals, calls, evaluatorInvites, role, userId, now });
}

async function listNotifications(db, context) {
  const items = await currentNotifications(db, context);
  const receipts = await readPages(() => db.from('notification_reads').select('notification_id,read_at').eq('user_id', context.userId).order('notification_id'));
  const read = new Map(receipts.map((row) => [row.notification_id, row.read_at]));
  const result = items.map((item) => ({ ...item, readAt: read.get(item.id) || null }));
  return { items: result, unreadCount: result.filter((item) => !item.readAt).length };
}

async function markNotificationsRead(db, context, ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 200 || ids.some((id) => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))) {
    throw fail(400, 'Choose between 1 and 200 valid notifications.');
  }
  const available = new Set((await currentNotifications(db, context)).map((item) => item.id));
  const unique = [...new Set(ids)];
  if (unique.some((id) => !available.has(id))) throw fail(409, 'These notifications changed. Refresh and try again.');
  const readAt = new Date().toISOString();
  const { error } = await db.from('notification_reads').upsert(unique.map((id) => ({ user_id: context.userId, notification_id: id, read_at: readAt })), {
    onConflict: 'user_id,notification_id', ignoreDuplicates: true,
  });
  if (error) throw fail(503, 'Unable to mark notifications as read. Try again.');
  return { ids: unique, readAt };
}

module.exports = { buildNotifications, currentNotifications, listNotifications, markNotificationsRead };
