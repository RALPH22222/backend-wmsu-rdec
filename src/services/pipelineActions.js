const rules = require('./pipelineRules');
const aihrRules = require('./aihrRules');
const queries = require('./pipelineQueries');
const { storeReviewFile, storeProposalFile } = require('./pipelineStorage');

const fail = (status, message) => Object.assign(new Error(message), { status });
const one = (value) => (Array.isArray(value) ? value[0] : value) || null;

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

const assignEvaluator = async (db, { proposalId, evaluatorId, actorId }) => {
  const row = await mustLoad(db, proposalId);
  if (!queries.technicalReviewReady(row)) throw fail(409, 'AIHR clearance and any required en banc approval are needed before technical review.');
  const { data: candidate, error } = await db.from('users').select('id, role, department_id').eq('id', evaluatorId).maybeSingle();
  if (error) throw fail(503, `Unable to read the evaluator: ${error.message}`);
  if (!candidate) throw fail(404, 'Evaluator not found.');

  const proponent = Array.isArray(row.proponent) ? row.proponent[0] : row.proponent;
  const check = rules.canAssignEvaluator({
    proposal: { status: row.status, proponentId: row.proponent_id, proponentDepartmentId: proponent?.department_id ?? null, manuscriptSubmitted: !rules.isPlaceholderUrl(row.detailed_file_url, process.env.SUPABASE_URL) },
    reviews: (row.reviews || []).map((review) => ({ evaluatorId: review.evaluator_id })),
    candidate: { id: candidate.id, role: candidate.role, departmentId: candidate.department_id },
  });
  if (!check.ok) throw fail(409, check.reason);

  const { data: inserted, error: insertError } = await db.from('technical_reviews').insert({ detailed_proposal_id: row.id, evaluator_id: candidate.id, assigned_by: actorId, status: 'PENDING' }).select('id').single();
  if (insertError) {
    if (insertError.code === '23505') throw fail(409, 'Already assigned to this proposal');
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

  return { proposal: queries.toRpduProposal(await mustLoad(db, row.id)), warning: check.warning };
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

  const { data: deleted, error: deleteError } = await db.from('technical_reviews').delete().eq('id', reviewId).select('id');
  if (deleteError) {
    if (deleteError.code === '23503') throw fail(409, 'This evaluator has already submitted an evaluation');
    throw fail(503, `Unable to save the removal: ${deleteError.message}`);
  }
  if (!deleted || deleted.length === 0) throw fail(404, 'Assignment not found.');
  const { count, error: countError } = await db.from('technical_reviews').select('id', { count: 'exact', head: true }).eq('detailed_proposal_id', row.id);
  if (countError) throw fail(503, `Unable to count the panel: ${countError.message}`);
  const fresh = await mustLoad(db, row.id);
  const next = rules.statusAfterUnassignment(fresh.status, count || 0);
  if (next !== fresh.status && await setStatus(db, fresh, next, { note: 'Evaluator removed — panel incomplete', by: actorId })) {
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

  return queries.toRpduProposal(await mustLoad(db, row.id));
};

// ---- Evaluator ------------------------------------------------------------

/** Idempotent: re-syncs each review row from its current-round submission and resolves the round when every seat has submitted. Safe to call any time. */
const reconcileRound = async (db, proposalId, actorId = null) => {
  const fresh = await mustLoad(db, proposalId);
  const round = fresh.current_round;
  const reviews = fresh.reviews || [];
  for (const review of reviews) {
    const submission = (review.submissions || []).find((s) => s.round === round);
    if (!submission) {
      if (review.status !== 'PENDING') {
        await write(db.from('technical_reviews').update({ status: 'PENDING', updated_at: new Date().toISOString() }).eq('id', review.id).select('id'), 'the review');
      }
      continue;
    }
    const expectedStatus = rules.REVIEW_STATUS_FOR_RECOMMENDATION[submission.recommendation];
    if (review.status !== expectedStatus || review.assessment_file_url !== submission.assessment_file_url || review.action_sheet_url !== submission.action_sheet_url) {
      await write(db.from('technical_reviews').update({ status: expectedStatus, assessment_file_url: submission.assessment_file_url, action_sheet_url: submission.action_sheet_url, updated_at: new Date().toISOString() }).eq('id', review.id).select('id'), 'the review');
    }
  }
  if (fresh.status !== rules.STATUS.UNDER_REVIEW || reviews.length !== rules.MAX_EVALUATORS_PER_PROPOSAL) return null;
  const recommendations = reviews.map((r) => (r.submissions || []).find((s) => s.round === round)?.recommendation).filter(Boolean);
  const outcome = rules.resolveRoundOutcome(recommendations);
  if (outcome) await setStatus(db, fresh, outcome, { note: `Round ${round} outcome`, by: actorId });
  return outcome;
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
  const gate = rules.canSubmitReview({ proposalStatus: row.status, hasSubmissionThisRound });
  if (!gate.ok) throw fail(409, gate.reason);

  const round = row.current_round;
  const [assessmentUrl, actionSheetUrl] = await Promise.all([
    storeReviewFile(db, reviewId, round, 'assessment', assessment),
    storeReviewFile(db, reviewId, round, 'action-sheet', actionSheet),
  ]);
  const { error: insertError } = await db.from('technical_review_submissions').insert({
    technical_review_id: reviewId, round, checklist, remarks: body.remarks.trim(),
    recommendation: body.recommendation, assessment_file_url: assessmentUrl, action_sheet_url: actionSheetUrl,
  });
  if (insertError) {
    if (insertError.code === '23505') throw fail(409, 'You have already submitted an evaluation for this round');
    throw fail(503, `Unable to save the evaluation: ${insertError.message}`);
  }
  // Sync the review row and resolve the round; idempotent, so a retry after a partial failure heals it.
  const outcome = await reconcileRound(db, row.id);
  return { review: queries.toBlindReview(await mustLoad(db, row.id), reviewId), roundOutcome: outcome };
};

// ---- Proponent ------------------------------------------------------------

const submitDetailedProposal = async (db, { conceptProposalId, userId, file }) => {
  if (!file) throw fail(400, 'Attach the detailed proposal file.');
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
  let update = db.from('detailed_proposals').update({ proponent_id: userId, detailed_file_url: url, submitted_at: now, updated_at: now, status, current_round: 1 })
    .eq('id', proposalId).eq('status', expectedStatus);
  update = expectedUrl == null ? update.is('detailed_file_url', null) : update.eq('detailed_file_url', expectedUrl);
  const { data: updated, error: updateError } = await update.select('id');
  if (updateError) throw fail(503, `Unable to save the detailed proposal: ${updateError.message}`);
  if (!updated || updated.length === 0) throw fail(409, 'The proposal changed while you were uploading. Refresh and try again.');
  await appendHistory(db, { proposalId, status, round: 1, note: cleared ? 'Detailed proposal submitted after clearance' : 'Detailed proposal received for AIHR', by: userId });
  return queries.toProponentProposal(await mustLoad(db, proposalId));
};

const uploadRevision = async (db, { proposalId, userId, files, notes }) => {
  const row = await mustLoad(db, proposalId);
  if (row.proponent_id !== userId) throw fail(404, 'Detailed proposal not found.');
  const revised = files?.revised_file?.[0];
  const history = files?.revision_history_file?.[0];
  const actionSheet = files?.action_sheet_file?.[0];
  if (!revised) throw fail(400, 'Attach the revised manuscript.');
  if (!actionSheet) throw fail(400, 'Attach the accomplished action sheet.');
  if (!history) throw fail(400, 'Attach the revision history document.');
  const text = typeof notes === 'string' ? notes.trim() : '';
  if (text.length > 5000) throw fail(400, 'Notes must be at most 5,000 characters.');
  const gate = rules.canUploadRevision(row.status);
  if (!gate.ok) throw fail(409, gate.reason);

  const revisionNumber = Math.max(0, ...(row.revisions || []).map((r) => r.revision_number)) + 1;
  const [revisedUrl, actionSheetUrl, historyUrl] = await Promise.all([
    storeProposalFile(db, row.id, `revision-${revisionNumber}`, revised),
    storeProposalFile(db, row.id, `revision-action-sheet-${revisionNumber}`, actionSheet),
    storeProposalFile(db, row.id, `revision-history-${revisionNumber}`, history),
  ]);
  const { data: inserted, error: insertError } = await db.from('proposal_revisions').insert({ detailed_proposal_id: row.id, revision_number: revisionNumber, revised_file_url: revisedUrl, action_sheet_file_url: actionSheetUrl, revision_history_file_url: historyUrl, proponent_notes: text || null }).select('id').single();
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
  await write(db.from('proposal_revisions').update(patch).eq('id', revisionId).select('id'), 'the revision check');
  return queries.toRpduProposal(await mustLoad(db, row.id));
};

const forwardToReo = async (db, { proposalId, actorId }) => {
  const row = await mustLoad(db, proposalId);
  const { gateway } = queries.toRpduProposal(row);
  if (!gateway.ok) throw Object.assign(fail(409, 'The proposal is not ready to be forwarded'), { items: gateway.items });
  const moved = await setStatus(db, row, rules.STATUS.FORWARDED_TO_REO, { note: 'Forwarded to the Research Ethics Office', by: actorId });
  if (!moved) throw fail(409, 'The proposal changed while you were working. Refresh and try again.');
  return queries.toRpduProposal(await mustLoad(db, row.id));
};

module.exports = { fail, write, appendHistory, setStatus, mustLoad, assignEvaluator, unassignEvaluator, reconcileRound, submitReview, submitDetailedProposal, uploadRevision, checkRevision, forwardToReo };
