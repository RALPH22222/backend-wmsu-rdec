const rules = require('./pipelineRules');
const aihrRules = require('./aihrRules');
const queries = require('./pipelineQueries');
const { storeReviewFile, storeProposalFile, removeStoredFiles } = require('./pipelineStorage');
const { temporaryAccountState, activateForProposalAssignment, syncAfterEvaluationChange, reopenForNewRound } = require('./temporaryEvaluators');
const { sendEvaluatorAssignmentEmail, sendEmailOnlyAssignmentEmail } = require('./evaluatorAssignmentEmail');

const fail = (status, message) => Object.assign(new Error(message), { status });
const one = (value) => (Array.isArray(value) ? value[0] : value) || null;
const many = (value) => (Array.isArray(value) ? value : value ? [value] : []);

const write = async (query, what) => {
  const { data, error } = await query;
  if (error) throw fail(503, `Unable to save ${what}: ${error.message}`);
  return data;
};

const appendHistory = (db, { proposalId, status, round, note, by }) =>
  write(db.from('detailed_proposal_status_history').insert({ detailed_proposal_id: proposalId, status, round, note: note || null, changed_by: by || null }).select('id').single(), 'status history');

/** Moves a proposal to `nextStatus` (checked against the state machine) and records it. `extra` holds additional detailed_proposals columns.
 *  Compare-and-set on `row.status`: returns false (and records nothing) when another request transitioned the proposal first. */
const setStatus = async (db, row, nextStatus, { note, by, extra = {} }) => {
  if (!rules.canTransition(row.status, nextStatus)) throw fail(409, `Illegal status transition: ${row.status} → ${nextStatus}`);
  const round = extra.current_round ?? row.current_round;
  const { data: updated, error } = await db.from('detailed_proposals')
    .update({ status: nextStatus, updated_at: new Date().toISOString(), ...extra })
    .eq('id', row.id).eq('status', row.status)
    .select('id, status');
  if (error) throw fail(503, `Unable to save the proposal status: ${error.message}`);
  if (!updated || updated.length === 0) return false; // someone else transitioned first; the caller re-reads
  await appendHistory(db, { proposalId: row.id, status: nextStatus, round, note, by });
  return true;
};

const mustLoad = async (db, proposalId) => {
  const row = await queries.loadProposalGraph(db, proposalId);
  if (!row) throw fail(404, 'Detailed proposal not found.');
  return row;
};

// ---- RPDU / Admin ---------------------------------------------------------

const assignEvaluator = async (db, { proposalId, evaluatorId, actorId, origin }, deps) => {
  const row = await mustLoad(db, proposalId);
  if (!queries.technicalReviewReady(row)) throw fail(409, 'AIHR clearance and any required en banc approval are needed before technical review.');
  if (!row.funding_classification) throw fail(409, 'Set the proposal funding classification before assigning evaluators.');
  if (row.funding_classification !== 'INSTITUTIONAL') throw fail(409, 'Outsourced proposals do not enter technical review.');
  const { data: candidate, error } = await db.from('users')
    .select('id, role, department_id, email, first_name, middle_name, last_name, suffix, is_temporary_evaluator, evaluator_closes_at, evaluator_reopened_at')
    .eq('id', evaluatorId).maybeSingle();
  if (error) throw fail(503, `Unable to read the evaluator: ${error.message}`);
  if (!candidate) throw fail(404, 'Evaluator not found.');
  const candidateAccount = temporaryAccountState(candidate);
  if (candidateAccount.status === 'CLOSED') {
    throw fail(409, 'This temporary evaluator account is closed. Reopen or reactivate the account before assigning a proposal.');
  }
  if (candidateAccount.status === 'DEACTIVATED') {
    throw fail(409, 'This evaluator account is deactivated. Reactivate the account before assigning a proposal.');
  }

  const proponent = Array.isArray(row.proponent) ? row.proponent[0] : row.proponent;
  const duplicateExternalEmail = Boolean(candidate.email) && (row.reviews || []).some((review) =>
    review.delivery_mode === 'EMAIL_ONLY'
    && review.external_evaluator_email
    && review.external_evaluator_email.trim().toLowerCase() === candidate.email.trim().toLowerCase());
  if (duplicateExternalEmail) throw fail(409, 'Already assigned to this proposal');

  const check = rules.canAssignEvaluator({
    proposal: {
      status: row.status, proponentId: row.proponent_id, proponentDepartmentId: proponent?.department_id ?? null,
      manuscriptSubmitted: !rules.isPlaceholderUrl(row.detailed_file_url, process.env.SUPABASE_URL), anonymityChecked: Boolean(row.anonymity_checked_at),
    },
    reviews: (row.reviews || []).map((review) => ({ evaluatorId: review.evaluator_id })),
    candidate: { id: candidate.id, role: candidate.role, departmentId: candidate.department_id },
    declinedEvaluatorIds: many(row.declines).map((decline) => decline.evaluator_id),
  });
  if (!check.ok) throw fail(409, check.reason);

  const { data: inserted, error: insertError } = await db.from('technical_reviews').insert({ detailed_proposal_id: row.id, evaluator_id: candidate.id, assigned_by: actorId, status: 'PENDING' }).select('id').single();
  if (insertError) {
    if (insertError.code === '23505') throw fail(409, 'Already assigned to this proposal');
    if (['23514', '40P01'].includes(insertError.code)) throw fail(409, insertError.message);
    throw fail(503, `Unable to save the assignment: ${insertError.message}`);
  }

  // Re-count after the insert: roll back an over-cap panel, and decide the transition on fresh state.
  const { count, error: countError } = await db.from('technical_reviews').select('id', { count: 'exact', head: true }).eq('detailed_proposal_id', row.id);
  if (countError) throw fail(503, `Unable to count the panel: ${countError.message}`);
  if ((count || 0) > rules.MAX_EVALUATORS_PER_PROPOSAL) {
    await write(db.from('technical_reviews').delete().eq('id', inserted.id).select('id'), 'the rollback of the assignment');
    throw fail(409, 'Maximum of 3 evaluators already assigned');
  }
  const fresh = await mustLoad(db, row.id);
  const next = rules.statusAfterAssignment(fresh.status, count || 0);
  if (next !== fresh.status) await setStatus(db, fresh, next, { note: 'Panel complete — review opened', by: actorId });
  await activateForProposalAssignment(db, candidate.id);

  const finalRow = await mustLoad(db, row.id);
  const blind = queries.toBlindReview(finalRow, inserted.id);
  const mailResult = await (deps?.sendEvaluatorAssignmentEmail || sendEvaluatorAssignmentEmail)({
    reviewId: inserted.id,
    code: blind?.code || rules.blindCodeFor(finalRow),
    title: blind?.title || 'Research proposal',
    candidate,
    origin,
  });
  const warnings = [check.warning, mailResult?.warning].filter(Boolean);
  return { proposal: queries.toRpduProposal(finalRow), warning: warnings.length ? warnings.join(' ') : null };
};

/** Assigns an email-only evaluator directly to a seat without creating a portal user account; emails blind invite + NDA .docx. */
const assignEmailOnlyEvaluator = async (db, { proposalId, name, email, affiliation = '', actorId }, deps) => {
  const input = rules.validateEmailOnlyEvaluator({ name, email, affiliation });
  if (!input.ok) throw fail(400, input.errors.join('. '));

  const row = await mustLoad(db, proposalId);
  if (!queries.technicalReviewReady(row)) throw fail(409, 'AIHR clearance and any required en banc approval are needed before technical review.');
  if (!row.funding_classification) throw fail(409, 'Set the proposal funding classification before assigning evaluators.');
  if (row.funding_classification !== 'INSTITUTIONAL') throw fail(409, 'Outsourced proposals do not enter technical review.');

  const proponent = one(row.proponent);
  const existingReviews = (row.reviews || []).map((review) => ({
    evaluatorId: review.evaluator_id,
    email: review.delivery_mode === 'EMAIL_ONLY' ? review.external_evaluator_email : one(review.evaluator)?.email,
  }));
  const check = rules.canAssignEmailOnlyEvaluator({
    proposal: {
      status: row.status,
      manuscriptSubmitted: !rules.isPlaceholderUrl(row.detailed_file_url, process.env.SUPABASE_URL),
      anonymityChecked: Boolean(row.anonymity_checked_at),
    },
    reviews: existingReviews,
    candidateEmail: input.value.email,
    proponentEmail: proponent?.email || null,
  });
  if (!check.ok) throw fail(409, check.reason);

  const { data: inserted, error: insertError } = await db
    .from('technical_reviews')
    .insert({
      detailed_proposal_id: row.id,
      evaluator_id: null,
      delivery_mode: 'EMAIL_ONLY',
      external_evaluator_name: input.value.name,
      external_evaluator_email: input.value.email,
      external_evaluator_affiliation: input.value.affiliation,
      assigned_by: actorId,
      status: 'PENDING',
    })
    .select('id')
    .single();
  if (insertError) {
    if (insertError.code === '23505') throw fail(409, 'Already assigned to this proposal');
    if (['23514', '40P01'].includes(insertError.code)) throw fail(409, insertError.message);
    throw fail(503, `Unable to save the assignment: ${insertError.message}`);
  }

  const { count, error: countError } = await db.from('technical_reviews').select('id', { count: 'exact', head: true }).eq('detailed_proposal_id', row.id);
  if (countError) throw fail(503, `Unable to count the panel: ${countError.message}`);
  if ((count || 0) > rules.MAX_EVALUATORS_PER_PROPOSAL) {
    await write(db.from('technical_reviews').delete().eq('id', inserted.id).select('id'), 'the rollback of the assignment');
    throw fail(409, 'Maximum of 3 evaluators already assigned');
  }

  const fresh = await mustLoad(db, row.id);
  const next = rules.statusAfterAssignment(fresh.status, count || 0);
  if (next !== fresh.status) await setStatus(db, fresh, next, { note: 'Panel complete — review opened', by: actorId });

  const finalRow = await mustLoad(db, row.id);
  const blind = queries.toBlindReview(finalRow, inserted.id);
  const mailResult = await (deps?.sendEmailOnlyAssignmentEmail || sendEmailOnlyAssignmentEmail)({
    reviewId: inserted.id,
    code: blind?.code || rules.blindCodeFor(finalRow),
    title: blind?.title || 'Research proposal',
    reviewerName: input.value.name,
    email: input.value.email,
  });
  return { proposal: queries.toRpduProposal(finalRow), warning: mailResult?.warning || null };
};

/** After an evaluator's compare-and-set matched zero rows: the seat is gone (RPDU removed it) → 404, otherwise they already responded → 409.
 *  A failed re-read keeps the 409. */
const respondedOrGone = async (db, reviewId) => {
  const { data: seat, error } = await db.from('technical_reviews').select('id').eq('id', reviewId).maybeSingle();
  if (!error && !seat) return fail(404, 'Assigned review not found.');
  return fail(409, 'You have already responded to this invitation.');
};

/** Deletes one seat. `requireUnaccepted` deletes it only while it has not accepted (compare-and-set for a decline racing an accept).
 *  A restricted delete (23503, the seat has a submission) → 409; zero rows matched → 409 (404 for a decline whose seat is gone);
 *  any other error → 503. */
const deleteSeat = async (db, { reviewId, requireUnaccepted = false }) => {
  let removal = db.from('technical_reviews').delete().eq('id', reviewId);
  if (requireUnaccepted) removal = removal.is('accepted_at', null);
  const { data: deleted, error: deleteError } = await removal.select('id');
  if (deleteError) {
    if (deleteError.code === '23503') throw fail(409, 'This evaluator has already submitted an evaluation');
    throw fail(503, `Unable to save the removal: ${deleteError.message}`);
  }
  if (!deleted || deleted.length === 0) {
    if (requireUnaccepted) throw await respondedOrGone(db, reviewId);
    throw fail(409, 'This assignment was already removed. Refresh.');
  }
};

/** After a seat is gone: moves the proposal back to PENDING_ASSIGNMENT when the panel dropped below 3, and reopens the review if a racing
 *  assignment refilled the panel. Idempotent; a later assign/unassign heals a run that failed midway. Shared by RPDU removal and a decline. */
const settlePanelAfterRemoval = async (db, { row, actorId, note }) => {
  const { count, error: countError } = await db.from('technical_reviews').select('id', { count: 'exact', head: true }).eq('detailed_proposal_id', row.id);
  if (countError) throw fail(503, `Unable to count the panel: ${countError.message}`);
  const fresh = await mustLoad(db, row.id);
  const next = rules.statusAfterUnassignment(fresh.status, count || 0);
  if (next !== fresh.status && await setStatus(db, fresh, next, { note, by: actorId })) {
    // An assignment that raced this removal may have refilled the panel after our count; reopen the review if so.
    const { count: recount, error: recountError } = await db.from('technical_reviews').select('id', { count: 'exact', head: true }).eq('detailed_proposal_id', row.id);
    if (recountError) throw fail(503, `Unable to count the panel: ${recountError.message}`);
    if ((recount || 0) >= rules.MAX_EVALUATORS_PER_PROPOSAL) {
      const reloaded = await mustLoad(db, row.id);
      if (reloaded.status === rules.STATUS.PENDING_ASSIGNMENT) {
        await setStatus(db, reloaded, rules.STATUS.UNDER_REVIEW, { note: 'Panel complete — review reopened', by: actorId });
      }
    }
  }
};

const unassignEvaluator = async (db, { reviewId, actorId }) => {
  const { data: review, error } = await db.from('technical_reviews').select('id, detailed_proposal_id, evaluator_id').eq('id', reviewId).maybeSingle();
  if (error) throw fail(503, `Unable to read the assignment: ${error.message}`);
  if (!review) throw fail(404, 'Assignment not found.');
  const row = await mustLoad(db, review.detailed_proposal_id);

  const [{ count: submissionCount, error: subError }, { count: letterCount, error: letterError }] = await Promise.all([
    db.from('technical_review_submissions').select('id', { count: 'exact', head: true }).eq('technical_review_id', reviewId),
    db.from('official_letters').select('id', { count: 'exact', head: true }).eq('template_code', rules.INVITATION_TEMPLATE_CODE).contains('template_variables', { reviewIds: [reviewId] }),
  ]);
  if (subError) throw fail(503, `Unable to check submissions: ${subError.message}`);
  if (letterError) throw fail(503, `Unable to check invitation letters: ${letterError.message}`);

  const check = rules.canUnassign({ proposalStatus: row.status, submissionCount: submissionCount || 0, invitationIssued: (letterCount || 0) > 0 });
  if (!check.ok) throw fail(409, check.reason);

  await deleteSeat(db, { reviewId });
  await settlePanelAfterRemoval(db, { row, actorId, note: 'Evaluator removed — panel incomplete' });
  if (review.evaluator_id) await syncAfterEvaluationChange(db, review.evaluator_id);
  return queries.toRpduProposal(await mustLoad(db, row.id));
};

// ---- Evaluator ------------------------------------------------------------

const currentSubmission = (review, round) => (review.submissions || []).find((s) => s.round === round);
const updateSeat = (db, reviewId, fields) =>
  write(db.from('technical_reviews').update({ ...fields, updated_at: new Date().toISOString() }).eq('id', reviewId).select('id'), 'the review');

/** Mirrors each seat's current-round recommendation onto its status (and file links); seats without a submission → PENDING.
 *  Used once a round's outcome is published, and by reconcileRound for any status outside UNDER_REVIEW / AWAITING_SUMMARY. */
const syncSeatStatuses = async (db, row) => {
  for (const review of row.reviews || []) {
    const submission = currentSubmission(review, row.current_round);
    if (!submission) {
      if (review.status !== 'PENDING') await updateSeat(db, review.id, { status: 'PENDING' });
      continue;
    }
    const expectedStatus = rules.REVIEW_STATUS_FOR_RECOMMENDATION[submission.recommendation];
    if (review.status !== expectedStatus || review.assessment_file_url !== submission.assessment_file_url || review.action_sheet_url !== submission.action_sheet_url) {
      await updateSeat(db, review.id, { status: expectedStatus, assessment_file_url: submission.assessment_file_url, action_sheet_url: submission.action_sheet_url });
    }
  }
};

/** Idempotent; safe to call any time. While the round is open or awaiting RPDU's Evaluation Summary (PENDING_ASSIGNMENT / UNDER_REVIEW / AWAITING_SUMMARY) it syncs
 *  only the file links of seats with a current-round submission and resets the others to PENDING, so no recommendation leaks into a seat status
 *  before the outcome is published. Once all three seats have submitted on UNDER_REVIEW it moves the proposal to AWAITING_SUMMARY; RPDU decides
 *  the outcome from there. Any other status keeps the legacy mirror (syncSeatStatuses). Always returns null. */
const reconcileRound = async (db, proposalId) => {
  const fresh = await mustLoad(db, proposalId);
  const round = fresh.current_round;
  const reviews = fresh.reviews || [];
  // PENDING_ASSIGNMENT counts as open: a heal on a partial panel must never mirror recommendations onto seats.
  const roundOpen = [rules.STATUS.PENDING_ASSIGNMENT, rules.STATUS.UNDER_REVIEW, rules.STATUS.AWAITING_SUMMARY].includes(fresh.status);
  if (!roundOpen) {
    await syncSeatStatuses(db, fresh);
    return null;
  }
  for (const review of reviews) {
    const submission = currentSubmission(review, round);
    if (!submission) {
      if (review.status !== 'PENDING') await updateSeat(db, review.id, { status: 'PENDING' });
      continue;
    }
    // A seat mirrored before AWAITING_SUMMARY existed (or by a PENDING_ASSIGNMENT heal) may still carry a recommendation; PENDING is the
    // only status this branch ever writes, so nothing reaches the Letter Desk or the tracker before the summary is published.
    const staleStatus = review.status !== 'PENDING';
    if (staleStatus || review.assessment_file_url !== submission.assessment_file_url || review.action_sheet_url !== submission.action_sheet_url) {
      await updateSeat(db, review.id, {
        ...(staleStatus ? { status: 'PENDING' } : {}),
        assessment_file_url: submission.assessment_file_url, action_sheet_url: submission.action_sheet_url,
      });
    }
  }
  const allSubmitted = reviews.length === rules.MAX_EVALUATORS_PER_PROPOSAL && reviews.every((review) => currentSubmission(review, round));
  if (fresh.status === rules.STATUS.UNDER_REVIEW && allSubmitted) {
    await setStatus(db, fresh, rules.STATUS.AWAITING_SUMMARY, { note: `Round ${round} evaluations complete` });
  }
  return null;
};

/** Stores the seat's files and inserts its submission row (shared by the portal path and RPDU's e-mailed-evaluation path).
 *  `extra` adds columns (source, email_message, …). Without an action sheet file the assessment file link fills the NOT NULL
 *  action_sheet_url, so the gateway and the certificate trigger still see both seat files. A failed insert removes what it stored. */
const insertSubmission = async (db, { reviewId, round, checklist, remarks, recommendation, assessmentFile, actionSheetFile, extra = {}, duplicateMessage }) => {
  const assessmentUrl = await storeReviewFile(db, reviewId, round, 'assessment', assessmentFile);
  let actionSheetUrl = assessmentUrl;
  if (actionSheetFile) {
    try { actionSheetUrl = await storeReviewFile(db, reviewId, round, 'action-sheet', actionSheetFile); } catch (error) { await removeStoredFiles(db, [assessmentUrl]); throw error; }
  }
  const { error: insertError } = await db.from('technical_review_submissions').insert({
    technical_review_id: reviewId, round, checklist, remarks, recommendation, assessment_file_url: assessmentUrl, action_sheet_url: actionSheetUrl, ...extra,
  });
  if (insertError) {
    await removeStoredFiles(db, [...new Set([assessmentUrl, actionSheetUrl])]);
    if (insertError.code === '23505') throw fail(409, duplicateMessage);
    throw fail(503, `Unable to save the evaluation: ${insertError.message}`);
  }
};

const submitReview = async (db, { reviewId, userId, body, files }) => {
  const { data: review, error } = await db.from('technical_reviews').select('id, detailed_proposal_id, evaluator_id').eq('id', reviewId).maybeSingle();
  if (error) throw fail(503, `Unable to read the assignment: ${error.message}`);
  if (!review || review.evaluator_id !== userId) throw fail(404, 'Assigned review not found.');
  let row = await mustLoad(db, review.detailed_proposal_id);
  // Heal a round left half-resolved by an earlier partial failure, then decide on the healed state.
  await reconcileRound(db, row.id);
  row = await mustLoad(db, row.id);

  const assessment = files?.assessment_file?.[0];
  const actionSheet = files?.action_sheet_file?.[0];
  const checklist = rules.normaliseChecklist(body?.checklist);
  const validation = rules.validateSubmission({ recommendation: body?.recommendation, checklist, remarks: body?.remarks, hasAssessmentFile: Boolean(assessment), hasActionSheetFile: Boolean(actionSheet) });
  if (!validation.ok) throw fail(400, validation.errors.join('. '));

  const mine = (row.reviews || []).find((item) => item.id === reviewId);
  const hasSubmissionThisRound = (mine?.submissions || []).some((s) => s.round === row.current_round);
  const ndaVerified = rules.ndaStateFor({ acceptedAt: mine?.accepted_at, ndaFileUrl: mine?.nda_file_url, ndaCheckOutcome: mine?.nda_check_outcome }) === rules.NDA_STATE.VERIFIED;
  const gate = rules.canSubmitReview({ proposalStatus: row.status, hasSubmissionThisRound, accepted: Boolean(mine?.accepted_at), ndaVerified });
  if (!gate.ok) throw fail(409, gate.reason);

  await insertSubmission(db, {
    reviewId, round: row.current_round, checklist, remarks: body.remarks.trim(), recommendation: body.recommendation,
    assessmentFile: assessment, actionSheetFile: actionSheet, duplicateMessage: 'You have already submitted an evaluation for this round',
  });
  // Sync the seat's file links and, once every seat has submitted, hand the round to RPDU's Evaluation Summary; idempotent, so a retry heals it.
  // roundOutcome stays in the response for the route; RPDU now publishes the outcome, so it is always null here.
  await reconcileRound(db, row.id);
  await syncAfterEvaluationChange(db, userId);
  return { review: queries.toBlindReview(await mustLoad(db, row.id), reviewId), roundOutcome: null };
};

/** RPDU/ADMIN records an evaluation the evaluator sent by e-mail. Same post-submission path as the portal (reconcileRound), but the seat needs
 *  neither portal acceptance nor a verified NDA; an unaccepted seat is marked accepted now. The checklist is stored empty ({}). */
const recordEmailReview = async (db, { proposalId, reviewId, actorId, body, files }) => {
  let row = await mustLoad(db, proposalId);
  const seat = (row.reviews || []).find((item) => item.id === reviewId);
  if (!seat) throw fail(404, 'Assigned review not found.');
  await reconcileRound(db, row.id);
  row = await mustLoad(db, row.id);
  const mine = (row.reviews || []).find((item) => item.id === reviewId);

  const assessment = files?.assessment_file?.[0];
  const actionSheet = files?.action_sheet_file?.[0];
  const ndaState = ndaStateOfSeat(mine || {});
  const gate = rules.canRecordEmailReview({
    proposalStatus: row.status,
    hasSubmissionThisRound: (mine?.submissions || []).some((s) => s.round === row.current_round),
    ndaState,
  });
  if (!gate.ok) throw fail(409, gate.reason);
  const input = rules.validateEmailSubmission({
    recommendation: body?.recommendation, remarks: body?.remarks, emailMessage: body?.email_message, emailReceivedAt: body?.email_received_at, hasAssessmentFile: Boolean(assessment),
  });
  if (!input.ok) throw fail(400, input.errors.join('. '));

  const round = row.current_round;
  await insertSubmission(db, {
    reviewId, round, checklist: {}, remarks: input.value.remarks, recommendation: input.value.recommendation,
    assessmentFile: assessment, actionSheetFile: actionSheet, duplicateMessage: 'This evaluator already has an evaluation for this round',
    extra: { source: 'EMAIL', email_message: input.value.emailMessage, email_received_at: input.value.emailReceivedAt, recorded_by: actorId },
  });
  if (!mine?.accepted_at) {
    const now = new Date().toISOString();
    const { error } = await db.from('technical_reviews').update({ accepted_at: now, updated_at: now }).eq('id', reviewId).is('accepted_at', null).select('id');
    if (error) console.warn(`Could not mark seat ${reviewId} accepted after an e-mailed evaluation: ${error.message}`);
  }
  const label = queries.sortedReviews(row).find((item) => item.id === reviewId)?.blindLabel || 'Evaluator';
  await appendHistory(db, { proposalId: row.id, status: row.status, round, note: `${label}'s evaluation recorded from e-mail by RPDU`, by: actorId });
  await reconcileRound(db, row.id);
  if (mine?.evaluator_id) await syncAfterEvaluationChange(db, mine.evaluator_id);
  return queries.toRpduProposal(await mustLoad(db, row.id));
};

/** Flow 7.1: the evaluator accepts (with the no-conflict declaration) or declines the invitation for their seat.
 *  Accept → `{ accepted: true, review: BlindReview }`; decline → the seat is freed and `{ accepted: false }`. */
const respondToInvitation = async (db, { reviewId, userId, body }) => {
  const { data: review, error } = await db.from('technical_reviews').select('id, detailed_proposal_id, evaluator_id, accepted_at').eq('id', reviewId).maybeSingle();
  if (error) throw fail(503, `Unable to read the assignment: ${error.message}`);
  if (!review || review.evaluator_id !== userId) throw fail(404, 'Assigned review not found.');
  const row = await mustLoad(db, review.detailed_proposal_id);
  const mine = (row.reviews || []).find((item) => item.id === reviewId);
  const gate = rules.canRespondToInvitation({ proposalStatus: row.status, acceptedAt: review.accepted_at, submissionCount: (mine?.submissions || []).length });
  if (!gate.ok) throw fail(409, gate.reason);

  if (body?.accept === true) {
    if (body.declaration !== true) throw fail(400, 'Confirm the no-conflict-of-interest declaration to accept.');
    const now = new Date().toISOString();
    const { data: updated, error: updateError } = await db.from('technical_reviews').update({ accepted_at: now, updated_at: now }).eq('id', reviewId).is('accepted_at', null).select('id');
    if (updateError) throw fail(503, `Unable to save your response: ${updateError.message}`);
    if (!updated || updated.length === 0) throw await respondedOrGone(db, reviewId);
    return { accepted: true, review: queries.toBlindReview(await mustLoad(db, row.id), reviewId) };
  }
  if (body?.accept !== false) throw fail(400, '`accept` must be true or false.');

  const input = rules.validateDeclineInput({ reason: body.reason, note: body.note });
  if (!input.ok) throw fail(400, input.errors.join('. '));
  const { data: decline, error: declineError } = await db.from('technical_review_declines')
    .insert({ detailed_proposal_id: row.id, evaluator_id: userId, reason: input.value.reason, note: input.value.note }).select('id').single();
  if (declineError) {
    if (declineError.code === '23505') throw fail(409, 'You have already declined this invitation.');
    throw fail(503, `Unable to save your response: ${declineError.message}`);
  }
  try {
    await deleteSeat(db, { reviewId, requireUnaccepted: true });
  } catch (removalError) {
    // The seat stays (it was accepted or evaluated meanwhile, or the delete failed); drop the decline so RPDU does not see a phantom one.
    const { error: undoError } = await db.from('technical_review_declines').delete().eq('id', decline.id);
    if (undoError) console.warn(`Unable to undo decline ${decline.id} after the seat delete failed: ${undoError.message}`);
    throw removalError;
  }
  // The seat is gone, so the decline stands even if settling fails; the settle is idempotent and a later assign/unassign heals it.
  // The proponent-visible history note names neither the evaluator nor the reason (decision 5).
  await settlePanelAfterRemoval(db, { row, actorId: userId, note: 'Evaluator declined the invitation — panel incomplete' });
  await syncAfterEvaluationChange(db, userId);
  return { accepted: false };
};

// ---- Evaluator NDA (signed undertaking) and RPDU's check -------------------

const NDA_SEAT_SELECT = 'id, detailed_proposal_id, evaluator_id, delivery_mode, accepted_at, nda_file_url, nda_uploaded_at, nda_reported_emailed_at, nda_source, nda_check_outcome';
const ndaStateOfSeat = (seat) => rules.ndaStateFor({
  deliveryMode: seat.delivery_mode === 'EMAIL_ONLY' ? 'EMAIL_ONLY' : 'PORTAL',
  acceptedAt: seat.accepted_at,
  ndaFileUrl: seat.nda_file_url,
  ndaCheckOutcome: seat.nda_check_outcome,
});
const loadNdaSeat = async (db, reviewId) => {
  const { data: seat, error } = await db.from('technical_reviews').select(NDA_SEAT_SELECT).eq('id', reviewId).maybeSingle();
  if (error) throw fail(503, `Unable to read the assignment: ${error.message}`);
  return seat;
};

/** The evaluator uploads (or replaces, until RPDU verifies it) the signed NDA for an accepted seat; any earlier check is cleared. */
const uploadNda = async (db, { reviewId, userId, file }) => {
  const seat = await loadNdaSeat(db, reviewId);
  if (!seat || seat.evaluator_id !== userId) throw fail(404, 'Assigned review not found.');
  const row = await mustLoad(db, seat.detailed_proposal_id);
  const gate = rules.canUploadNda({ proposalStatus: row.status, acceptedAt: seat.accepted_at, ndaState: ndaStateOfSeat(seat) });
  if (!gate.ok) throw fail(409, gate.reason);
  if (!file) throw fail(400, 'Attach the signed NDA.');

  const previous = seat.nda_file_url && seat.nda_file_url !== rules.NDA_WAIVED_SENTINEL ? seat.nda_file_url : null;
  const url = await storeReviewFile(db, reviewId, 0, 'nda', file);
  const now = new Date().toISOString();
  // Compare-and-set: never overwrite an NDA that RPDU verified while this upload was in flight.
  const { data: updated, error } = await db.from('technical_reviews')
    .update({
      nda_file_url: url,
      nda_uploaded_at: now,
      nda_source: 'PORTAL',
      nda_recorded_by: null,
      nda_checked_at: null,
      nda_checked_by: null,
      nda_check_outcome: null,
      nda_check_note: '',
    })
    .eq('id', reviewId).or('nda_check_outcome.is.null,nda_check_outcome.eq.REJECTED')
    .select('id');
  if (error || !updated?.length) {
    await removeStoredFiles(db, [url]);
    if (error) throw fail(503, `Unable to save the NDA: ${error.message}`);
    throw fail(409, 'The NDA was already verified');
  }
  // Only once the CAS has won, so a concurrent verifier never loses the file it looked at.
  if (previous) await removeStoredFiles(db, [previous]);
  return queries.toBlindReview(await mustLoad(db, row.id), reviewId);
};

/** Portal evaluator reports they sent their signed NDA by email; manuscript stays locked until RPDU records and verifies the copy. */
const reportNdaEmailed = async (db, { reviewId, userId }) => {
  const seat = await loadNdaSeat(db, reviewId);
  if (!seat || seat.evaluator_id !== userId) throw fail(404, 'Assigned review not found.');
  const row = await mustLoad(db, seat.detailed_proposal_id);
  const gate = rules.canReportNdaEmailed({ proposalStatus: row.status, acceptedAt: seat.accepted_at, ndaState: ndaStateOfSeat(seat) });
  if (!gate.ok) throw fail(409, gate.reason);

  const now = new Date().toISOString();
  const { data: updated, error } = await db.from('technical_reviews')
    .update({ nda_reported_emailed_at: now, updated_at: now })
    .eq('id', reviewId)
    .or('nda_check_outcome.is.null,nda_check_outcome.eq.REJECTED')
    .select('id');
  if (error) throw fail(503, `Unable to record your NDA notice: ${error.message}`);
  if (!updated?.length) throw fail(409, 'The NDA was already verified');
  return queries.toBlindReview(await mustLoad(db, row.id), reviewId);
};

/** RPDU Staff/Head/ADMIN uploads a signed NDA received by email for either a portal or email-only seat, queuing it for verification. */
const recordEmailedNda = async (db, { proposalId, reviewId, actorId, file }) => {
  const seat = await loadNdaSeat(db, reviewId);
  if (!seat || seat.detailed_proposal_id !== proposalId) throw fail(404, 'Assignment not found.');
  const row = await mustLoad(db, seat.detailed_proposal_id);
  const gate = rules.canRecordEmailedNda({ proposalStatus: row.status, ndaState: ndaStateOfSeat(seat) });
  if (!gate.ok) throw fail(409, gate.reason);
  if (!file) throw fail(400, 'Attach the signed NDA received by email.');

  const previous = seat.nda_file_url && seat.nda_file_url !== rules.NDA_WAIVED_SENTINEL ? seat.nda_file_url : null;
  const url = await storeReviewFile(db, reviewId, 0, 'nda', file);
  const now = new Date().toISOString();
  const { data: updated, error } = await db.from('technical_reviews')
    .update({
      ...(seat.accepted_at ? {} : { accepted_at: now }),
      nda_file_url: url,
      nda_uploaded_at: now,
      nda_source: 'EMAIL',
      nda_recorded_by: actorId,
      nda_checked_at: null,
      nda_checked_by: null,
      nda_check_outcome: null,
      nda_check_note: '',
      updated_at: now,
    })
    .eq('id', reviewId)
    .or('nda_check_outcome.is.null,nda_check_outcome.eq.REJECTED')
    .select('id');
  if (error || !updated?.length) {
    await removeStoredFiles(db, [url]);
    if (error) throw fail(503, `Unable to save the emailed NDA: ${error.message}`);
    throw fail(409, 'The NDA was already verified');
  }
  if (previous) await removeStoredFiles(db, [previous]);
  return queries.toRpduProposal(await mustLoad(db, row.id));
};

/** RPDU/ADMIN verifies or rejects (with a reason) the uploaded NDA of one seat. */
const checkNda = async (db, { reviewId, actorId, outcome, note }) => {
  const seat = await loadNdaSeat(db, reviewId);
  if (!seat) throw fail(404, 'Assignment not found.');
  const row = await mustLoad(db, seat.detailed_proposal_id);
  const input = rules.validateNdaCheckInput({ outcome, note });
  if (!input.ok) throw fail(400, input.errors.join('. '));
  const gate = rules.canCheckNda({ proposalStatus: row.status, ndaState: ndaStateOfSeat(seat) });
  if (!gate.ok) throw fail(409, gate.reason);

  // Compare-and-set on the upload we looked at: a re-upload or a concurrent check makes this match zero rows.
  const { data: updated, error } = await db.from('technical_reviews')
    .update({ nda_checked_at: new Date().toISOString(), nda_checked_by: actorId, nda_check_outcome: input.value.outcome, nda_check_note: input.value.note })
    .eq('id', reviewId).eq('nda_uploaded_at', seat.nda_uploaded_at).is('nda_check_outcome', null)
    .select('id');
  if (error) throw fail(503, `Unable to save the NDA check: ${error.message}`);
  if (!updated?.length) throw fail(409, 'The NDA changed. Refresh and check again');
  return queries.toRpduProposal(await mustLoad(db, row.id));
};

// ---- Proponent ------------------------------------------------------------

const ATTESTATION_REQUIRED = 'Confirm that the manuscript contains no proponent names, college, or acknowledgements that identify the research team.';

const submitDetailedProposal = async (db, { conceptProposalId, userId, file, anonymityAttested }) => {
  if (!file) throw fail(400, 'Attach the detailed proposal file.');
  if (!rules.isAnonymityAttested(anonymityAttested)) throw fail(400, ATTESTATION_REQUIRED);
  const { data: concept, error } = await db.from('concept_proposals')
    .select('id, proponent_id, screening:preliminary_screenings(decision), aihr:aihr_results(verdict), en_banc:en_banc_decisions(outcome), detail:detailed_proposals(id, detailed_file_url, status)')
    .eq('id', conceptProposalId).maybeSingle();
  if (error) throw fail(503, `Unable to read the concept proposal: ${error.message}`);
  if (!concept || concept.proponent_id !== userId) throw fail(404, 'Concept proposal not found.');
  const screening = Array.isArray(concept.screening) ? concept.screening[0] : concept.screening;
  if (screening?.decision !== 'PASS') throw fail(409, 'Only concept proposals that passed preliminary screening can submit a detailed proposal.');
  if (!aihrRules.isClearedForDetailedSubmission({ screeningDecision: screening.decision, verdict: one(concept.aihr)?.verdict, outcome: one(concept.en_banc)?.outcome })) throw fail(409, 'This proposal was not approved at AIHR or en banc and is closed for submission.');
  const existing = Array.isArray(concept.detail) ? concept.detail[0] : concept.detail;
  if (existing && !rules.isPlaceholderUrl(existing.detailed_file_url, process.env.SUPABASE_URL)) throw fail(409, 'A detailed proposal has already been submitted for this concept.');

  const now = new Date().toISOString();
  let proposalId;
  let expectedStatus;
  let expectedUrl;
  if (existing) {
    // A Letter-Desk placeholder may only be replaced before any evaluation has been submitted against it.
    const graph = await mustLoad(db, existing.id);
    const hasSubmissions = (graph.reviews || []).some((r) => (r.submissions || []).length > 0);
    const replaceable = graph.status === rules.STATUS.PENDING_ASSIGNMENT || (graph.status === rules.STATUS.UNDER_REVIEW && !hasSubmissions);
    if (!replaceable) throw fail(409, 'This proposal is already under technical review and cannot be replaced.');
    proposalId = existing.id;
    expectedStatus = graph.status;
    expectedUrl = existing.detailed_file_url;
  } else {
    const { data: created, error: insertError } = await db.from('detailed_proposals').insert({ concept_proposal_id: conceptProposalId, proponent_id: userId, detailed_file_url: 'pending-upload', submitted_at: now, status: 'PENDING_ASSIGNMENT', current_round: 1 }).select('id').single();
    if (insertError) {
      if (insertError.code === '23505') throw fail(409, 'A detailed proposal has already been submitted for this concept.');
      throw fail(503, `Unable to save the detailed proposal: ${insertError.message}`);
    }
    proposalId = created.id;
    expectedStatus = rules.STATUS.PENDING_ASSIGNMENT;
    expectedUrl = 'pending-upload';
  }
  // A placeholder row may already carry a full panel; open the review straight away in that case.
  const { count, error: countError } = await db.from('technical_reviews').select('id', { count: 'exact', head: true }).eq('detailed_proposal_id', proposalId);
  if (countError) throw fail(503, `Unable to count the panel: ${countError.message}`);
  const cleared = aihrRules.isClearedForTechnicalReview({ screeningDecision: screening.decision, verdict: one(concept.aihr)?.verdict, outcome: one(concept.en_banc)?.outcome });
  if (count && !cleared) throw fail(409, 'This existing panel requires AIHR clearance before the manuscript can be submitted.');
  const status = rules.statusAfterAssignment(rules.STATUS.PENDING_ASSIGNMENT, count || 0);
  const url = await storeProposalFile(db, proposalId, 'manuscript', file);
  // Compare-and-set on the state we checked: a concurrent submit or Letter-Desk edit makes this match zero rows.
  let update = db.from('detailed_proposals').update({ proponent_id: userId, detailed_file_url: url, submitted_at: now, updated_at: now, status, current_round: 1, anonymity_attested_at: now })
    .eq('id', proposalId).eq('status', expectedStatus);
  update = expectedUrl == null ? update.is('detailed_file_url', null) : update.eq('detailed_file_url', expectedUrl);
  const { data: updated, error: updateError } = await update.select('id');
  if (updateError || !updated?.length) {
    await removeStoredFiles(db, [url]);
    throw fail(updateError && !['23514', '40P01'].includes(updateError.code) ? 503 : 409, updateError?.message || 'The proposal changed while you were uploading. Refresh and try again.');
  }
  await appendHistory(db, { proposalId, status, round: 1, note: cleared ? 'Detailed proposal submitted after clearance' : 'Detailed proposal received for AIHR', by: userId });
  return queries.toProponentProposal(await mustLoad(db, proposalId));
};

const updateAfterAihr = async (db, { proposalId, userId, file, anonymityAttested }) => {
  const row = await mustLoad(db, proposalId);
  if (row.proponent_id !== userId) throw fail(404, 'Proposal not found.');
  if (!queries.canUpdateAfterAihr(row)) throw fail(409, 'An updated manuscript requires AIHR clearance and no technical-review activity.');
  if (!file) throw fail(400, 'Attach the updated manuscript.');
  if (!rules.isAnonymityAttested(anonymityAttested)) throw fail(400, ATTESTATION_REQUIRED);
  const url = await storeProposalFile(db, row.id, 'post-aihr', file);
  const now = new Date().toISOString();
  const { data, error } = await db.from('detailed_proposals').update({ detailed_file_url: url, submitted_at: now, updated_at: now, anonymity_attested_at: now, anonymity_checked_at: null, anonymity_checked_by: null })
    .eq('id', row.id).eq('detailed_file_url', row.detailed_file_url).select('id');
  if (error || !data?.length) {
    await removeStoredFiles(db, [url]);
    throw fail(error && !['23514', '40P01'].includes(error.code) ? 503 : 409, error?.message || 'The manuscript changed. Refresh before retrying.');
  }
  return queries.toProponentProposal(await mustLoad(db, row.id));
};

const uploadRevision = async (db, { proposalId, userId, files, notes, historyDraft, historyReviewed, anonymityAttested }) => {
  const row = await mustLoad(db, proposalId);
  if (row.proponent_id !== userId) throw fail(404, 'Detailed proposal not found.');
  const revised = files?.revised_file?.[0];
  let history = files?.revision_history_file?.[0];
  const actionSheet = files?.action_sheet_file?.[0];
  if (!revised) throw fail(400, 'Attach the revised manuscript.');
  if (!actionSheet) throw fail(400, 'Attach the accomplished action sheet.');
  if (!rules.isAnonymityAttested(anonymityAttested)) throw fail(400, ATTESTATION_REQUIRED);
  if (history && historyDraft !== undefined) throw fail(400, 'Choose either an uploaded revision history or the compiler draft.');
  if (!history && historyDraft === undefined) throw fail(400, 'Attach the revision history document or review a compiler draft.');
  if (historyDraft !== undefined && historyReviewed !== 'true') throw fail(400, 'Confirm that you reviewed the compiled revision history before submitting.');
  let text = typeof notes === 'string' ? notes.trim() : '';
  if (text.length > 5000) throw fail(400, 'Notes must be at most 5,000 characters.');
  const gate = rules.canUploadRevision(row.status);
  if (!gate.ok) throw fail(409, gate.reason);

  const revisionNumber = Math.max(0, ...(row.revisions || []).map((r) => r.revision_number)) + 1;
  const submittedAt = new Date().toISOString();
  if (!history) {
    const { compileRevisionHistory, DOCX_MIME } = require('./revisionHistoryDocx');
    history = { buffer: await compileRevisionHistory(db, row, historyDraft, { submittedAt }), originalname: `Revision_History_Revision_${revisionNumber}.docx`, mimetype: DOCX_MIME };
    text = (typeof historyDraft === 'string' ? JSON.parse(historyDraft) : historyDraft).currentRemarks.trim();
  }
  const [revisedUrl, actionSheetUrl, historyUrl] = await Promise.all([
    storeProposalFile(db, row.id, `revision-${revisionNumber}`, revised),
    storeProposalFile(db, row.id, `revision-action-sheet-${revisionNumber}`, actionSheet),
    storeProposalFile(db, row.id, `revision-history-${revisionNumber}`, history),
  ]);
  const { data: inserted, error: insertError } = await db.from('proposal_revisions').insert({ detailed_proposal_id: row.id, revision_number: revisionNumber, revised_file_url: revisedUrl, action_sheet_file_url: actionSheetUrl, revision_history_file_url: historyUrl, proponent_notes: text || null, submitted_at: submittedAt, anonymity_attested_at: submittedAt }).select('id').single();
  if (insertError) {
    if (insertError.code === '23505') throw fail(409, 'Another revision was just uploaded for this proposal. Refresh and try again.');
    throw fail(503, `Unable to save the revision: ${insertError.message}`);
  }
  const moved = await setStatus(db, row, rules.STATUS.UNDER_REVIEW, { note: `Revision ${revisionNumber} uploaded`, by: userId, extra: { current_round: row.current_round + 1 } });
  if (!moved) {
    // Another request moved the proposal first; drop our revision row so it does not dangle.
    await write(db.from('proposal_revisions').delete().eq('id', inserted.id).select('id'), 'the rollback of the revision');
    throw fail(409, 'Another revision was just uploaded for this proposal. Refresh and try again.');
  }
  await reopenForNewRound(db, many(row.reviews).map((review) => review.evaluator_id));
  // Resets every review row to PENDING for the new round (no submissions exist for it yet).
  await reconcileRound(db, row.id);
  return queries.toProponentProposal(await mustLoad(db, row.id));
};

// ---- RPDU / Admin: revision cross-check and the REO gateway ---------------

const checkRevision = async (db, { proposalId, revisionId, actorId, checked, note }) => {
  const row = await mustLoad(db, proposalId);
  const revision = (row.revisions || []).find((item) => item.id === revisionId);
  if (!revision) throw fail(404, 'Revision not found.');
  const gate = rules.canCheckRevision(row.status);
  if (!gate.ok) throw fail(409, gate.reason);
  const text = typeof note === 'string' ? note.trim() : '';
  if (text.length > 2000) throw fail(400, 'Note must be at most 2,000 characters.');
  const patch = checked ? { checked_by: actorId, checked_at: new Date().toISOString(), check_note: text || null } : { checked_by: null, checked_at: null, check_note: null };
  // A revision that RPDU returned for correction cannot be cross-checked until the proponent corrects it (or the return is withdrawn).
  let update = db.from('proposal_revisions').update(patch).eq('id', revisionId);
  if (checked) update = update.is('returned_at', null);
  const updated = await write(update.select('id'), 'the revision check');
  if (checked && (!Array.isArray(updated) || updated.length === 0)) throw fail(409, 'This revision was returned for correction. Wait for the corrected files or withdraw the return first.');
  return queries.toRpduProposal(await mustLoad(db, row.id));
};

/** RPDU confirms (or withdraws the confirmation) that the manuscript carries no identifying details; gates the third seat. */
const checkAnonymity = async (db, { proposalId, actorId, checked, expectedUpdatedAt }) => {
  const row = await mustLoad(db, proposalId);
  if (expectedUpdatedAt !== (row.updated_at || null)) throw fail(409, 'The proposal changed. Refresh and inspect the current manuscript before checking anonymity.');
  const gate = rules.canCheckAnonymity({ status: row.status, manuscriptSubmitted: !rules.isPlaceholderUrl(row.detailed_file_url, process.env.SUPABASE_URL) });
  if (!gate.ok) throw fail(409, gate.reason);
  const now = new Date().toISOString();
  const patch = checked ? { anonymity_checked_by: actorId, anonymity_checked_at: now, updated_at: now } : { anonymity_checked_by: null, anonymity_checked_at: null, updated_at: now };
  let update = db.from('detailed_proposals').update(patch).eq('id', row.id).eq('detailed_file_url', row.detailed_file_url).eq('status', row.status);
  update = row.updated_at ? update.eq('updated_at', row.updated_at) : update.is('updated_at', null);
  const saved = await write(update.select('id'), 'the anonymity check');
  if (!saved?.length) throw fail(409, 'The manuscript or proposal changed. Refresh and inspect the current file before checking anonymity.');
  return queries.toRpduProposal(await mustLoad(db, row.id));
};

/** RPDU sets (or changes) the project period after the technical review; locked once the contract is notarized. Never changes status. */
const setProjectPeriod = async (db, { proposalId, actorId, body }) => {
  const row = await mustLoad(db, proposalId);
  const hadPeriod = rules.hasProjectPeriod(row);
  const gate = rules.canSetProjectPeriod({ status: row.status, hasPeriod: hadPeriod, contractNotarized: Boolean(one(row.contract)?.is_notarized) });
  if (!gate.ok) throw fail(409, gate.reason);
  const input = rules.validateProjectPeriodInput(body || {});
  if (!input.ok) throw fail(400, input.errors.join('. '));
  const { startDate, durationMonths, endDate } = input.value;
  const now = new Date().toISOString();
  const saved = await write(db.from('detailed_proposals')
    .update({ implementation_start: startDate, duration_months: durationMonths, implementation_end: endDate, duration_set_by: actorId, duration_set_at: now, updated_at: now })
    .eq('id', row.id).eq('status', row.status)
    .select('id'), 'the project period');
  if (!saved?.length) throw fail(409, 'The proposal changed. Refresh and try again');
  const note = `Project period ${hadPeriod ? 'changed' : 'set'}: ${startDate} → ${endDate} (${durationMonths} months)`;
  await appendHistory(db, { proposalId: row.id, status: row.status, round: row.current_round, note, by: actorId });
  return queries.toRpduProposal(await mustLoad(db, row.id));
};

const peso = (amount) => `₱${Number(amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Writes the approved budget (concept_proposals.proposed_budget) set with the AIHR verdict; notes it on the detailed proposal's history when one exists.
 *  A no-op when the amount is unchanged, so re-logging a verdict never appends a duplicate note. Never changes status. */
const applyApprovedBudget = async (db, { conceptId, previousAmount, amount, detailedRow, actorId }) => {
  const previous = Number(previousAmount) || 0;
  if (amount === previous) return;
  const saved = await write(db.from('concept_proposals').update({ proposed_budget: amount, updated_at: new Date().toISOString() }).eq('id', conceptId).select('id'), 'the approved budget');
  if (!saved?.length) throw fail(409, 'The proposal changed. Refresh and try again');
  if (!detailedRow) return;
  const note = previous > 0 ? `Approved budget changed: ${peso(previous)} → ${peso(amount)}` : `Approved budget set: ${peso(amount)}`;
  await appendHistory(db, { proposalId: detailedRow.id, status: detailedRow.status, round: detailedRow.current_round, note, by: actorId });
};

const forwardToReo = async (db, { proposalId, actorId }) => {
  const row = await mustLoad(db, proposalId);
  const { gateway } = queries.toRpduProposal(row);
  if (!gateway.ok) throw Object.assign(fail(409, 'The proposal is not ready to be forwarded'), { items: gateway.items });
  const moved = await setStatus(db, row, rules.STATUS.FORWARDED_TO_REO, { note: 'Forwarded to the Research Ethics Office', by: actorId });
  if (!moved) throw fail(409, 'The proposal changed while you were working. Refresh and try again.');
  return queries.toRpduProposal(await mustLoad(db, row.id));
};

// ---- Flow 7.3 Proposal Action Sheet and 7.4–7.5 clarifications ------------

/** Renders the FR-007.00 .docx for `round`, stores it and upserts the round's proposal_action_sheets row. No gating: callers check first. */
const generateActionSheetFiles = async (db, row, round, actorId, { points, otherComments }) => {
  const docx = require('./actionSheetDocx');
  const buffer = await docx.render({
    title: one(row.concept)?.title || 'Untitled proposal',
    principalInvestigator: queries.fullName(one(row.proponent)),
    date: docx.manilaDate(),
    round,
    points,
    otherComments,
  });
  const fileUrl = await storeProposalFile(db, row.id, `action-sheet-round-${round}`, { buffer, originalname: 'action-sheet.docx', mimetype: docx.DOCX_MIME });
  const { error: upsertError } = await db.from('proposal_action_sheets').upsert({
    detailed_proposal_id: row.id, round, points, other_comments: otherComments,
    file_url: fileUrl, prepared_by: actorId, updated_at: new Date().toISOString(),
  }, { onConflict: 'detailed_proposal_id,round' }).select('id');
  if (upsertError) throw fail(503, `Unable to save the action sheet: ${upsertError.message}`);
  return fileUrl;
};

/** RPDU builds (or rebuilds) the consolidated FR-007.00 action sheet for the open revision round; the .docx is generated and stored. */
const buildActionSheet = async (db, { proposalId, round, actorId, body }) => {
  const row = await mustLoad(db, proposalId);
  const gate = rules.canBuildActionSheet({ status: row.status, round, currentRound: row.current_round });
  if (!gate.ok) throw fail(409, gate.reason);
  const input = rules.validateActionSheetInput(body || {});
  if (!input.ok) throw fail(400, input.errors.join('. '));

  await generateActionSheetFiles(db, row, round, actorId, { points: input.value.points, otherComments: input.value.otherComments });
  // If a revision upload advanced the round meanwhile, the row for the old round is harmless; return the fresh state either way.
  return queries.toRpduProposal(await mustLoad(db, row.id));
};

// ---- Evaluation Summary: the RPDU Head compiles and publishes the round's outcome --------

const summaryRowFor = (row, round) => many(row.summaries).find((s) => Number(s.round) === Number(round)) || null;
const roundRecommendations = (row, round) => queries.recommendationsFor(row, round);
const summaryFacts = (row, round) => ({ status: row.status, round, currentRound: row.current_round, published: Boolean(summaryRowFor(row, round)?.published_at) });

/** The disclosure choices as round_summaries columns; both are false unless the round has an e-mailed evaluation. */
const disclosureColumns = (row, round, body) => {
  const choice = rules.resolveDisclosure(body, { hasEmailEvaluations: queries.emailEvaluationsFor(row, round).length > 0 });
  return { include_evaluator_messages: choice.includeEvaluatorMessages, include_review_attachments: choice.includeReviewAttachments };
};

/** Best-effort e-mail of a published summary to the proponent; records the result on the summary row. Never throws.
 *  → { status, error, emailedAt } */
const emailOutcome = async (db, proposalId, round) => {
  try {
    const row = await mustLoad(db, proposalId);
    const summary = summaryRowFor(row, round);
    if (!summary?.published_at) return { status: 'SKIPPED', error: null, emailedAt: null };
    return await require('./outcomeEmail').deliverOutcomeEmail(db, {
      row, summary, emailed: queries.emailEvaluationsFor(row, round), blindCode: rules.blindCodeFor(row), title: one(row.concept)?.title || one(row.external)?.title || 'Untitled proposal',
    });
  } catch (error) {
    console.warn(`[outcome email] proposal ${proposalId} round ${round}: ${error.message}`);
    return { status: 'FAILED', error: 'Email could not be sent.', emailedAt: null };
  }
};

// Only a real failure is a warning; "not configured" is shown by the delivery chip on the summary instead.
const EMAIL_WARNINGS = {
  FAILED: 'The outcome was published, but the e-mail to the proponent could not be sent. Use Resend once the problem is fixed.',
};
const joinWarnings = (...parts) => parts.filter(Boolean).join(' ') || null;

/** RPDU Head/ADMIN re-sends the outcome e-mail of a published summary (after a failure, or on request). */
const resendOutcomeEmail = async (db, { proposalId, round }) => {
  const row = await mustLoad(db, proposalId);
  const summary = summaryRowFor(row, round);
  if (!summary?.published_at) throw fail(409, 'Publish the summary before e-mailing the outcome.');
  const result = await emailOutcome(db, row.id, round);
  const warning = result.status === 'FAILED' ? 'The e-mail to the proponent could not be sent.' : result.status === 'NOT_CONFIGURED' ? 'E-mail delivery is not configured.' : null;
  return { proposal: queries.toRpduProposal(await mustLoad(db, row.id)), warning };
};

/** Saves (creates or replaces) the round's draft summary while the proposal awaits it. The write is conditional on the row still being
 *  unpublished, so a publish that lands between the gate read and this write is never overwritten (409). */
const saveSummary = async (db, { proposalId, round, actorId, body }) => {
  const row = await mustLoad(db, proposalId);
  const gate = rules.canSaveSummary(summaryFacts(row, round));
  if (!gate.ok) throw fail(409, gate.reason);
  const input = rules.validateSummaryInput(body || {});
  if (!input.ok) throw fail(400, input.errors.join('. '));
  const { points, remarks, coverNote } = input.value;
  const disclosure = disclosureColumns(row, round, body);
  const rowId = await ensureSummaryRow(db, row, round, { ...input.value, disclosure }, actorId);
  const updated = await write(db.from('round_summaries')
    .update({ points, remarks, cover_note: coverNote, ...disclosure, prepared_by: actorId, updated_at: new Date().toISOString() })
    .eq('id', rowId).is('published_at', null)
    .select('id'), 'the evaluation summary');
  if (!Array.isArray(updated) || updated.length === 0) throw fail(409, 'This summary was already published');
  return queries.toRpduProposal(await mustLoad(db, row.id));
};

/** Applies a published summary's outcome: mirrors the seats, then compare-and-sets AWAITING_SUMMARY → outcome. */
const STATUS_NOT_APPLIED = 'The summary is published but the proposal status did not update. Press Publish again to finish.';
const applySummaryOutcome = async (db, row, round, outcome, actorId) => {
  if (row.status === outcome) return; // another request already completed the transition
  if (row.status !== rules.STATUS.AWAITING_SUMMARY) throw fail(409, STATUS_NOT_APPLIED);
  await syncSeatStatuses(db, row);
  const moved = await setStatus(db, row, outcome, { note: `Round ${round} evaluation summary published`, by: actorId });
  if (moved) return;
  if ((await mustLoad(db, row.id)).status === outcome) return; // lost the compare-and-set to a request that applied the same outcome
  throw fail(409, STATUS_NOT_APPLIED);
};

/** Builds the round's Action Sheet after a REVISION_REQUESTED publish; a failure is returned as a warning, never thrown. */
const actionSheetAfterPublish = async (db, proposalId, round, actorId, { points, otherComments }) => {
  try {
    await generateActionSheetFiles(db, await mustLoad(db, proposalId), round, actorId, { points, otherComments });
    return null;
  } catch (error) {
    return `Summary published, but the Action Sheet could not be generated: ${error.message}. Rebuild it from the Proposal Action Sheet card.`;
  }
};

/** Returns the id of the round's summary row, inserting a draft when there is none (a concurrent save may have created it). */
const ensureSummaryRow = async (db, row, round, value, actorId) => {
  const existing = summaryRowFor(row, round);
  if (existing) return existing.id;
  const { data, error } = await db.from('round_summaries').insert({
    detailed_proposal_id: row.id, round, points: value.points, remarks: value.remarks, cover_note: value.coverNote, ...(value.disclosure || {}),
    prepared_by: actorId, updated_at: new Date().toISOString(),
  }).select('id').single();
  if (!error) return data.id;
  if (error.code !== '23505') throw fail(503, `Unable to save the evaluation summary: ${error.message}`);
  const { data: raced, error: readError } = await db.from('round_summaries').select('id').eq('detailed_proposal_id', row.id).eq('round', round).maybeSingle();
  if (readError || !raced) throw fail(503, `Unable to read the evaluation summary: ${readError?.message || 'not found'}`);
  return raced.id;
};

/** Publishes the round's summary: stores the report, marks the row published (compare-and-set), syncs the seats, applies the outcome,
 *  and builds the Action Sheet when revision is requested (a failure there is returned as `warning`). Retries a half-published round. */
const publishSummary = async (db, { proposalId, round, actorId, body }) => {
  const row = await mustLoad(db, proposalId);
  const existing = summaryRowFor(row, round);

  // A previous publish of the current round stored the summary but lost (or never reached) the status write: finish it, including the
  // Action Sheet that step would have built. A stale round falls through to the gates, which refuse it.
  if (existing?.published_at && row.status === rules.STATUS.AWAITING_SUMMARY && Number(round) === Number(row.current_round)) {
    await applySummaryOutcome(db, row, round, existing.outcome, actorId);
    const sheetExists = many(row.action_sheets).some((sheet) => Number(sheet.round) === Number(round));
    const warning = existing.outcome === rules.STATUS.REVISION_REQUESTED && !sheetExists
      ? await actionSheetAfterPublish(db, row.id, round, actorId, { points: existing.points || {}, otherComments: existing.remarks || '' })
      : null;
    const mail = existing.email_status ? null : await emailOutcome(db, row.id, round);
    return { proposal: queries.toRpduProposal(await mustLoad(db, row.id)), warning: joinWarnings(warning, mail && EMAIL_WARNINGS[mail.status]) };
  }

  const recommendations = roundRecommendations(row, round);
  const gate = rules.canPublishSummary({ ...summaryFacts(row, round), recommendations: recommendations.map((r) => r.recommendation).filter(Boolean) });
  if (!gate.ok) throw fail(409, gate.reason);
  const input = rules.validateSummaryInput(body || {}, { forPublish: true });
  if (!input.ok) throw fail(400, input.errors.join('. '));
  const { points, remarks, coverNote } = input.value;
  const disclosure = disclosureColumns(row, round, body);
  const outcome = rules.resolveRoundOutcome(recommendations.map((r) => r.recommendation).filter(Boolean));

  const { data: publisher } = await db.from('users').select('first_name, middle_name, last_name, suffix').eq('id', actorId).maybeSingle();
  const docx = require('./roundSummaryDocx');
  const { manilaDate } = require('./actionSheetDocx');
  const buffer = await docx.render({
    code: rules.blindCodeFor(row), title: one(row.concept)?.title || one(row.external)?.title || 'Untitled proposal', round, outcome,
    recommendations, points, remarks, coverNote, publishedBy: queries.fullName(publisher) || 'the RPDU Head', date: manilaDate(),
  });
  const fileUrl = await storeProposalFile(db, row.id, `evaluation-summary-round-${round}`, {
    buffer, originalname: docx.fileNameFor(rules.blindCodeFor(row), round), mimetype: docx.DOCX_MIME,
  });

  let published;
  try {
    const rowId = await ensureSummaryRow(db, row, round, { ...input.value, disclosure }, actorId);
    const now = new Date().toISOString();
    const { data, error } = await db.from('round_summaries')
      .update({ points, remarks, cover_note: coverNote, ...disclosure, email_status: null, emailed_at: null, email_error: null, outcome, file_url: fileUrl, published_by: actorId, published_at: now, updated_at: now })
      .eq('id', rowId).is('published_at', null)
      .select('id');
    if (error) throw fail(503, `Unable to publish the evaluation summary: ${error.message}`);
    published = Array.isArray(data) && data.length > 0;
  } catch (error) {
    await removeStoredFiles(db, [fileUrl]);
    throw error;
  }
  if (!published) {
    await removeStoredFiles(db, [fileUrl]);
    throw fail(409, 'This summary was already published');
  }

  await applySummaryOutcome(db, await mustLoad(db, row.id), round, outcome, actorId);

  const warning = outcome === rules.STATUS.REVISION_REQUESTED
    ? await actionSheetAfterPublish(db, row.id, round, actorId, { points, otherComments: remarks })
    : null;
  // The e-mail is best effort: whatever happens, the outcome is already published and applied.
  const mail = await emailOutcome(db, row.id, round);
  return { proposal: queries.toRpduProposal(await mustLoad(db, row.id)), warning: joinWarnings(warning, EMAIL_WARNINGS[mail.status]) };
};

/** Proponent (owner) or RPDU/ADMIN posts a message to the round's clarification thread while a revision is requested. */
const postClarification = async (db, { proposalId, round, userId, role, body }) => {
  const row = await mustLoad(db, proposalId);
  if (role === 'PROPONENT' && row.proponent_id !== userId) throw fail(404, 'Detailed proposal not found.');
  const input = rules.validateClarificationBody(body);
  if (!input.ok) throw fail(400, input.errors.join('. '));
  const gate = rules.canPostClarification({ status: row.status, round, currentRound: row.current_round });
  if (!gate.ok) throw fail(409, gate.reason);
  await write(db.from('revision_clarifications').insert({ detailed_proposal_id: row.id, round, author_id: userId, body: input.value }).select('id'), 'your message');
  const fresh = await mustLoad(db, row.id);
  return role === 'PROPONENT' ? queries.toProponentProposal(fresh) : queries.toRpduProposal(fresh);
};

module.exports = {
  updateAfterAihr,
  fail, write, appendHistory, setStatus, mustLoad, assignEvaluator, assignEmailOnlyEvaluator, unassignEvaluator, syncSeatStatuses, reconcileRound, submitReview,
  submitDetailedProposal, uploadRevision, checkRevision, checkAnonymity, setProjectPeriod, applyApprovedBudget, forwardToReo, respondToInvitation, buildActionSheet, postClarification,
  uploadNda, reportNdaEmailed, recordEmailedNda, checkNda, generateActionSheetFiles, saveSummary, publishSummary, resendOutcomeEmail, recordEmailReview,
};
