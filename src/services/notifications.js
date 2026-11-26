const { createHash } = require('node:crypto');
const { getCallWindow, localDate } = require('../utils/callWindow');
const { invitationResponse } = require('./aihrResponses');
const { canLogVerdict } = require('./aihrRules');
const { isPlaceholderUrl } = require('./pipelineRules');

const one = (value) => (Array.isArray(value) ? value[0] : value) || null;
const many = (value) => (Array.isArray(value) ? value : value ? [value] : []);
const DAY = 24 * 60 * 60 * 1000;
const fail = (status, message) => Object.assign(new Error(message), { status });

const selection = `id, call_id, proponent_id, title, submitted_at,
  screening:preliminary_screenings(decision, reviewed_at),
  en_banc:en_banc_decisions(outcome, decided_at),
  memos:memorandums(id, memo_subject, created_at),
  detail:detailed_proposals(
    id, detailed_file_url, submitted_at, updated_at, status, current_round, funding_classification, technical_started_at,
    reviews:technical_reviews(id, evaluator_id, delivery_mode, status, accepted_at, created_at, updated_at, nda_file_url, nda_uploaded_at, nda_reported_emailed_at, nda_checked_at, nda_check_outcome),
    revisions:proposal_revisions(id, revision_number, submitted_at, checked_at, returned_at, corrected_at),
    summaries:round_summaries(round, outcome, published_at),
    post_approval:post_approval_documents(id, kind, version, status, uploaded_at, checked_at),
    clearance:technical_clearances(id, issued_at),
    budget:budget_allocations(id, is_approved, created_at),
    contract:professional_service_contracts(id, is_notarized, created_at),
    implementation:project_implementations(id, status, inception_meeting_date, special_order_file_url, created_at)
  ),
  invitation:aihr_invitations(proponent_id, round_number, event_date, event_time, recipients, confirmed_at, declined_at,
    proxy_requests:aihr_proxy_requests(id, invitation_round, status, requested_at, decided_at)),
  aihr:aihr_results(verdict, logged_at, updated_at)`;

// Blind-only selection for evaluators: never reads proponent_id, proponent profile, or other reviewers.
const EVALUATOR_REVIEW_SELECTION = `id, detailed_proposal_id, evaluator_id, status, accepted_at, created_at, updated_at,
  nda_file_url, nda_uploaded_at, nda_reported_emailed_at, nda_checked_at, nda_check_outcome,
  submissions:technical_review_submissions(round, submitted_at),
  proposal:detailed_proposals!technical_reviews_detailed_proposal_id_fkey(
    id, status, current_round, submitted_at, updated_at,
    concept:concept_proposals!detailed_proposals_concept_proposal_id_fkey(title),
    external:external_funding_requests!detailed_proposals_external_funding_request_id_fkey(title)
  )`;

const EXTERNAL_REQUEST_SELECTION = 'id, proponent_id, title, status, submitted_at, cleared_at';

const personName = (person) => (person ? [person.first_name, person.middle_name, person.last_name, person.suffix].filter(Boolean).join(' ') : '');
const INVITE_SELECTION = 'id, email, accepted_at, accepted_user:users!temporary_evaluator_email_invitations_accepted_user_id_fkey(first_name, middle_name, last_name, suffix)';

const POST_APPROVAL_LABELS = {
  ACTION_SHEET: 'Proposal Action Sheet',
  WORK_PLAN: 'Research Work Plan',
  TECHNICAL_CERTIFICATE: 'Certificate of Technical Review',
};

const parseImplementationMeta = (implementation) => {
  if (!implementation?.special_order_file_url) return {};
  try {
    const parsed = JSON.parse(implementation.special_order_file_url);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
};

const latestByKind = (docs) => {
  const byKind = new Map();
  for (const doc of many(docs)) {
    if (!doc?.kind) continue;
    const prev = byKind.get(doc.kind);
    if (!prev || Number(doc.version || 0) > Number(prev.version || 0)) byKind.set(doc.kind, doc);
  }
  return [...byKind.values()];
};

function addEvaluatorNotifications(add, evaluatorReviews, userId) {
  for (const review of many(evaluatorReviews)) {
    if (!review || (userId && review.evaluator_id && review.evaluator_id !== userId)) continue;
    const proposal = one(review.proposal);
    const title = one(proposal?.concept)?.title || one(proposal?.external)?.title || 'Assigned research proposal';
    const href = `/evaluator/reviews/${review.id}`;
    const proposalStatus = proposal?.status || '';
    const terminal = ['APPROVED', 'REJECTED', 'FORWARDED_TO_REO', 'OUTSOURCED'].includes(proposalStatus);

    if (!review.accepted_at) {
      if (!terminal) {
        add('eval-invitation', review.id, review.created_at, 'New technical review assignment', title, href, review.created_at);
      }
      continue;
    }

    const ndaOutcome = review.nda_check_outcome || null;
    if (ndaOutcome === 'REJECTED') {
      if (!terminal) {
        add('eval-nda-rejected', review.id, review.nda_checked_at || review.updated_at, 'NDA returned — upload a corrected copy', title, href, review.nda_checked_at || review.updated_at);
      }
      continue;
    }

    if (ndaOutcome !== 'VERIFIED') {
      if (!terminal && !review.nda_file_url && !review.nda_reported_emailed_at) {
        add('eval-nda-needed', review.id, review.accepted_at, 'Upload signed NDA to unlock proposal', title, href, review.accepted_at);
      }
      continue;
    }

    if (proposalStatus === 'UNDER_REVIEW') {
      const round = Number(proposal?.current_round) || 1;
      const submittedCurrentRound = many(review.submissions).some((sub) => Number(sub.round) === round);
      if (!submittedCurrentRound) {
        if (round > 1) {
          const ts = proposal?.updated_at || review.updated_at || review.nda_checked_at;
          add('eval-revision-ready', review.id, [round, ts], `Revised proposal ready for Round ${round} review`, title, href, ts);
        } else {
          const ts = review.nda_checked_at || proposal?.updated_at || review.accepted_at;
          add('eval-ready', review.id, [round, review.nda_checked_at || review.accepted_at], 'Proposal ready for technical evaluation', title, href, ts);
        }
      }
    }
  }
}

/** Current workflow updates and outstanding tasks; source records remain authoritative. */
function buildNotifications({
  proposals = [],
  calls = [],
  evaluatorInvites = [],
  evaluatorReviews = [],
  externalRequests = [],
  role,
  userId,
  now = new Date(),
}) {
  if (!['PROPONENT', 'RPDU', 'ADMIN', 'EVALUATOR'].includes(role)) return [];
  const items = [];
  const add = (kind, source, version, title, message, href, createdAt, dueAt = null) => {
    if (!Number.isFinite(Date.parse(createdAt))) return;
    const id = createHash('sha256').update(JSON.stringify([kind, source, version])).digest('hex');
    items.push({ id, title, message, href, createdAt, dueAt });
  };

  if (role === 'EVALUATOR') {
    addEvaluatorNotifications(add, evaluatorReviews, userId);
    return items.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.id.localeCompare(b.id));
  }

  const staff = role !== 'PROPONENT';
  const base = role === 'ADMIN' ? '/admin' : '/rpdu';

  // Step 1: Call for proposals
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

  // Step 6 (external funding intake)
  for (const ext of many(externalRequests)) {
    if (!ext) continue;
    if (!staff && ext.proponent_id !== userId) continue;
    const title = ext.title || 'External funding proposal';
    if (ext.cleared_at) {
      if (!staff) {
        add('external-funding-cleared', ext.id, ext.cleared_at, 'External funding request cleared for technical review', title, '/proponent/revisions', ext.cleared_at);
      }
    } else if (ext.status === 'SUBMITTED') {
      if (staff) {
        add('external-funding-received', ext.id, ext.submitted_at, 'External funding request awaiting clearance', title, '/rpdu/external-funding', ext.submitted_at);
      } else {
        add('external-funding-submitted', ext.id, ext.submitted_at, 'External funding request submitted', title, '/proponent/external-funding', ext.submitted_at);
      }
    }
  }

  for (const proposal of proposals) {
    if (!staff && proposal.proponent_id !== userId) continue;
    const screening = one(proposal.screening);
    const detail = one(proposal.detail);
    const aihr = one(proposal.aihr);
    const enBanc = one(proposal.en_banc);
    const invitation = one(proposal.invitation);
    const detailReceived = Boolean(detail && !isPlaceholderUrl(detail.detailed_file_url, process.env.SUPABASE_URL));
    const reviews = many(detail?.reviews);
    const revisions = many(detail?.revisions).slice().sort((a, b) => Number(b.revision_number || 0) - Number(a.revision_number || 0) || Date.parse(b.submitted_at || '') - Date.parse(a.submitted_at || ''));
    const summaries = many(detail?.summaries).filter((s) => s?.published_at).sort((a, b) => Number(b.round || 0) - Number(a.round || 0));
    const postApprovalDocs = latestByKind(detail?.post_approval);
    const clearance = one(detail?.clearance);
    const budget = one(detail?.budget);
    const contract = one(detail?.contract);
    const implementation = one(detail?.implementation);
    const implMeta = parseImplementationMeta(implementation);
    const isOutsourced = detail?.status === 'OUTSOURCED' || detail?.funding_classification === 'OUTSOURCE';
    const technicalStarted = Boolean(detail && (detail.technical_started_at || (detail.status && detail.status !== 'PENDING_ASSIGNMENT') || reviews.length > 0));
    const href = staff ? `${base}/screening/${proposal.id}` : `/proponent/proposals/${proposal.id}`;

    // Step 2: Concept submission
    if (!staff || !screening) {
      add('submission', proposal.id, proposal.submitted_at, staff ? 'Concept awaiting screening' : 'Concept proposal received', proposal.title, href, proposal.submitted_at);
    }

    // Step 3: Preliminary screening
    if (screening && !staff) {
      add('screening', proposal.id, [screening.decision, screening.reviewed_at], `Preliminary screening: ${screening.decision === 'PASS' ? 'Passed' : 'Failed'}`, proposal.title, href, screening.reviewed_at);
    }
    if (screening?.decision !== 'PASS') continue;

    // Step 6 (initial manuscript collected after Step 3 PASS)
    if (!detailReceived && !aihr && !technicalStarted) {
      add('detail-needed', proposal.id, screening.reviewed_at, staff ? 'Detailed manuscript outstanding' : 'Submit your detailed manuscript', proposal.title,
        staff ? `${base}/aihr-invitations` : '/proponent/detailed-proposals', screening.reviewed_at);
    }
    if (detailReceived && !staff) {
      add('detail-received', proposal.id, detail.submitted_at, 'Detailed manuscript received', proposal.title, '/proponent/detailed-proposals', detail.submitted_at);
    }

    // Step 4: AIHR invitations, replies, proxies, and verdict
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

    // Step 5: Outsourced routing & En Banc deliberation
    if (isOutsourced) {
      const outsourcedAt = aihr?.updated_at || aihr?.logged_at || detail?.updated_at || detail?.submitted_at;
      if (staff) {
        const outsourceHref = detail?.id ? `${base}/outsourced-projects/${detail.id}` : `${base}/outsourced-projects`;
        add('outsourced-project', proposal.id, outsourcedAt, 'Outsourced project ready for endorsement', proposal.title, outsourceHref, outsourcedAt);
      } else {
        add('proposal-outsourced', proposal.id, outsourcedAt, 'Routed for external funding endorsement', proposal.title, '/proponent/detailed-proposals', outsourcedAt);
      }
      continue;
    }

    if (staff && aihr?.verdict === 'CONDITIONALLY_APPROVED' && !enBanc) {
      add('en-banc-needed', proposal.id, aihr.updated_at || aihr.logged_at, 'En banc deliberation pending', proposal.title, `${base}/aihr`, aihr.updated_at || aihr.logged_at);
    }
    if (enBanc && !staff) {
      const label = enBanc.outcome === 'APPROVED_FOR_IMPLEMENTATION' ? 'Approved for implementation' : 'Not approved';
      add('en-banc-result', proposal.id, [enBanc.outcome, enBanc.decided_at], `En banc decision: ${label}`, proposal.title, '/proponent/detailed-proposals', enBanc.decided_at);
    }

    // Step 7: Technical review assessment, revisions, post-approval documents, COTR & REO handoff
    const clearedForTech = detailReceived && (enBanc?.outcome === 'APPROVED_FOR_IMPLEMENTATION' || aihr?.verdict === 'PASS' || technicalStarted);
    if (clearedForTech && detail?.id) {
      const evalHref = `${base}/evaluations/${detail.id}`;
      const round = Number(detail.current_round) || 1;
      const latestRevision = revisions[0] || null;
      const latestSummary = summaries[0] || null;

      if (staff) {
        if (detail.status === 'PENDING_ASSIGNMENT' && reviews.length < 3) {
          const ts = enBanc?.decided_at || aihr?.updated_at || aihr?.logged_at || detail.submitted_at;
          add('eval-assign-needed', detail.id, [reviews.length, ts], `Assign evaluators (${reviews.length}/3 assigned)`, proposal.title, `${evalHref}/assign`, ts);
        }
        for (const review of reviews) {
          const ndaTs = review.nda_uploaded_at || review.nda_reported_emailed_at;
          if (ndaTs && !review.nda_checked_at) {
            const ndaTitle = review.nda_file_url ? 'Evaluator NDA awaiting verification' : 'Emailed NDA reported — record and verify';
            add('nda-check-needed', review.id, ndaTs, ndaTitle, proposal.title, evalHref, ndaTs);
          }
        }
        if (detail.status === 'AWAITING_SUMMARY') {
          add('summary-needed', detail.id, [round, detail.updated_at], `All evaluations in — publish Round ${round} summary`, proposal.title, evalHref, detail.updated_at || detail.submitted_at);
        }
        if (latestRevision && !latestRevision.checked_at) {
          const needsCheck = !latestRevision.returned_at || (latestRevision.corrected_at && Date.parse(latestRevision.corrected_at) >= Date.parse(latestRevision.returned_at));
          if (needsCheck && !['APPROVED', 'REJECTED', 'FORWARDED_TO_REO'].includes(detail.status)) {
            const revTs = latestRevision.corrected_at || latestRevision.submitted_at;
            add('revision-check-needed', latestRevision.id, revTs, `Revision ${latestRevision.revision_number} awaiting check`, proposal.title, evalHref, revTs);
          }
        }
        for (const doc of postApprovalDocs) {
          if (doc.status === 'SUBMITTED') {
            const label = POST_APPROVAL_LABELS[doc.kind] || doc.kind;
            add('post-approval-check-needed', doc.id, [doc.version, doc.uploaded_at], `${label} uploaded — awaiting check`, proposal.title, `${evalHref}#document-checks`, doc.uploaded_at);
          }
        }
        if (detail.status === 'APPROVED' && clearance) {
          add('reo-forward-needed', detail.id, clearance.issued_at, 'Technical clearance verified — ready to forward to REO', proposal.title, evalHref, clearance.issued_at);
        }
      } else {
        if (detail.status === 'REVISION_REQUESTED') {
          const ts = latestSummary?.published_at || detail.updated_at || detail.submitted_at;
          add('revision-requested', detail.id, [round, ts], `Revision requested (Round ${round})`, proposal.title, '/proponent/revisions', ts);
        }
        if (latestRevision?.returned_at && (!latestRevision.corrected_at || Date.parse(latestRevision.corrected_at) < Date.parse(latestRevision.returned_at))) {
          add('revision-returned', latestRevision.id, latestRevision.returned_at, `Revision ${latestRevision.revision_number} returned for correction`, proposal.title, '/proponent/revisions', latestRevision.returned_at);
        }
        if (detail.status === 'APPROVED' && !clearance) {
          const ts = latestSummary?.published_at || detail.updated_at || detail.submitted_at;
          add('tech-approved', detail.id, ts, 'Detailed proposal approved — upload post-approval docs & COTR', proposal.title, '/proponent/revisions', ts);
        } else if (detail.status === 'REJECTED') {
          const ts = latestSummary?.published_at || detail.updated_at || detail.submitted_at;
          add('tech-rejected', detail.id, ts, 'Technical review outcome: Not endorsed', proposal.title, '/proponent/revisions', ts);
        } else if (detail.status === 'FORWARDED_TO_REO') {
          const ts = detail.updated_at || clearance?.issued_at || detail.submitted_at;
          add('forwarded-to-reo', detail.id, ts, 'Proposal forwarded to Research Ethics Office (REO)', proposal.title, '/proponent/revisions', ts);
        }
        for (const doc of postApprovalDocs) {
          if (['CHECKED', 'RETURNED'].includes(doc.status) && doc.checked_at) {
            const label = POST_APPROVAL_LABELS[doc.kind] || doc.kind;
            const outcomeText = doc.status === 'CHECKED' ? 'Approved' : 'Returned for correction';
            add('post-approval-decision', doc.id, [doc.status, doc.checked_at], `${label}: ${outcomeText}`, proposal.title, '/proponent/revisions', doc.checked_at);
          }
        }
      }
    }

    // Step 8: Funding budget allocation (LIB)
    if (clearance) {
      if (!staff && !budget) {
        add('budget-needed', detail.id, clearance.issued_at, 'Prepare your Line-Item Budget (LIB)', proposal.title, '/proponent/budget', clearance.issued_at);
      }
      if (budget && budget.is_approved !== true && staff) {
        add('budget-review-needed', budget.id, budget.created_at, 'Line-Item Budget awaiting review', proposal.title, `/rpdu/budgets/${budget.id}`, budget.created_at);
      }
      if (budget?.is_approved === true && !staff) {
        add('budget-approved', budget.id, budget.created_at, 'Line-Item Budget approved', proposal.title, '/proponent/budget', budget.created_at);
      }
    }

    // Step 9: Professional Service Contract (PSC)
    if (budget?.is_approved === true) {
      if (staff && !contract) {
        add('contract-needed', detail.id, budget.created_at, 'Prepare Professional Service Contract (PSC)', proposal.title, `${base}/letters`, budget.created_at);
      }
      if (contract && contract.is_notarized !== true) {
        if (staff) {
          add('contract-notarization-needed', contract.id, contract.created_at, 'Service contract awaiting signing & notarization', proposal.title, `${base}/archive?filter=CONTRACT`, contract.created_at);
        } else {
          add('contract-prepared', contract.id, contract.created_at, 'Professional Service Contract ready for signing', proposal.title, '/proponent/documents', contract.created_at);
        }
      }
      if (contract?.is_notarized === true && !staff) {
        add('contract-notarized', contract.id, contract.created_at, 'Professional Service Contract notarized', proposal.title, '/proponent/documents', contract.created_at);
      }
    }

    // Steps 10 & 11: Inception meeting, Special Order & designations
    if (contract?.is_notarized === true) {
      if (staff && !implementation) {
        add('inception-needed', detail.id, contract.created_at, 'Schedule inception meeting & Special Order', proposal.title, `${base}/scheduling`, contract.created_at);
      }
      if (implementation) {
        const soStatus = implMeta.specialOrderStatus || 'pending_request';
        const soApproved = soStatus === 'approved' || soStatus === 'so_issued';
        if (staff && !soApproved) {
          const soTitle = soStatus === 'forwarded_to_op'
            ? 'Special Order awaiting OP approval'
            : 'Forward Special Order request to OP';
          add('so-approval-needed', implementation.id, [soStatus, implementation.created_at], soTitle, proposal.title, `${base}/scheduling`, implementation.created_at);
        }
        if (!staff && soApproved) {
          const soLabel = implMeta.specialOrderNumber ? `Special Order ${implMeta.specialOrderNumber} approved` : 'Special Order approved';
          add('special-order-approved', implementation.id, [soStatus, implMeta.specialOrderNumber || ''], soLabel, proposal.title, '/proponent/memos', implementation.created_at);
          if (implementation.status === 'completed') {
            add('inception-completed', implementation.id, implementation.status, 'Inception meeting completed', proposal.title, '/proponent/memos', implementation.inception_meeting_date || implementation.created_at);
          } else if (implementation.inception_meeting_date) {
            const meetingDue = Number.isFinite(Date.parse(implementation.inception_meeting_date)) ? implementation.inception_meeting_date : null;
            add('inception-scheduled', implementation.id, implementation.inception_meeting_date, 'Inception meeting scheduled', proposal.title, '/proponent/memos', implementation.created_at, meetingDue);
          }
        }
      }
    }

    // Step 11 (and Steps 8/10) dispatched official memorandums linked to proponent's proposal
    if (!staff) {
      for (const memo of many(proposal.memos)) {
        if (!memo?.id) continue;
        add('proposal-memo', memo.id, memo.created_at, `Official memorandum: ${memo.memo_subject || 'Memorandum'}`, proposal.title, `/proponent/memos/preview/${memo.id}`, memo.created_at);
      }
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

async function readOptionalPages(makeQuery) {
  const rows = [];
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await makeQuery().range(offset, offset + 499);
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
  if (!['PROPONENT', 'RPDU', 'ADMIN', 'EVALUATOR'].includes(role)) return [];

  if (role === 'EVALUATOR') {
    const evaluatorReviews = await readPages(() => db
      .from('technical_reviews')
      .select(EVALUATOR_REVIEW_SELECTION)
      .eq('evaluator_id', userId)
      .order('id'));
    return buildNotifications({ evaluatorReviews, role, userId, now });
  }

  const staff = role !== 'PROPONENT';
  const [proposals, calls, evaluatorInvites, externalRequests] = await Promise.all([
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
    staff ? readOptionalPages(() => db.from('temporary_evaluator_email_invitations').select(INVITE_SELECTION).order('id')) : [],
    readOptionalPages(() => {
      let query = db.from('external_funding_requests').select(EXTERNAL_REQUEST_SELECTION).order('id');
      if (role === 'PROPONENT') query = query.eq('proponent_id', userId);
      return query;
    }),
  ]);
  return buildNotifications({ proposals, calls, evaluatorInvites, externalRequests, role, userId, now });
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
