const rules = require('./pipelineRules');
const aihrRules = require('./aihrRules');
const { CODES } = require('./letterTemplates');
const { listEvaluatorProfiles, toEvaluatorProfile } = require('./evaluatorProfiles');
const {
  EVALUATOR_REVIEWS_SELECT,
  temporaryAccountState,
  isTemporaryEvaluatorClosed,
  summarizeEvaluatorReviews,
  formatEvaluatorRosterItem,
} = require('./temporaryEvaluators');
const { assessmentFormFor, canSetFundingClassification } = require('./fundingClassification');
const { researchAgendaList } = require('./researchAgendas');

const fail = (status, message) => Object.assign(new Error(message), { status });
const one = (value) => (Array.isArray(value) ? value[0] : value) || null;
const many = (value) => (Array.isArray(value) ? value : value ? [value] : []);

const fullName = (person) => person ? [person.first_name, person.middle_name, person.last_name, person.suffix].filter(Boolean).join(' ') : '';
const departmentOf = (person) => one(person?.departments)?.name || person?.college_department || '';
const EN_BANC_NOTICE_CODE = CODES.enBanc || 'EN_BANC_NOTICE';

const GRAPH_SELECT = `
  id, concept_proposal_id, external_funding_request_id, technical_started_at, proponent_id, detailed_file_url, submitted_at, updated_at, status, current_round, funding_classification,
  external:external_funding_requests!detailed_proposals_external_funding_request_id_fkey(id,title,cleared_at,letters:official_letters(id,template_code,reviewIds:template_variables->reviewIds)),
  versions:proposal_manuscript_versions(id,version_number,stage,file_url,submitted_at,submitted_by),
  concept:concept_proposals!detailed_proposals_concept_proposal_id_fkey(id, title, proposed_budget, research_agenda, research_agendas, custom_research_agenda, screening:preliminary_screenings(decision), aihr:aihr_results(verdict,presented_on,remarks,scoresheet_file_url,logged_at), en_banc:en_banc_decisions(outcome), letters:official_letters(id, template_code, reviewIds:template_variables->reviewIds)),
  anonymity_attested_at, anonymity_checked_by, anonymity_checked_at,
  anonymity_checker:users!detailed_proposals_anonymity_checked_by_fkey(first_name, middle_name, last_name, suffix),
  implementation_start, duration_months, implementation_end, duration_set_by, duration_set_at,
  duration_setter:users!detailed_proposals_duration_set_by_fkey(first_name, middle_name, last_name, suffix),
  contract:professional_service_contracts(id, is_notarized),
  proponent:users!detailed_proposals_proponent_id_fkey(id, email, first_name, middle_name, last_name, suffix, department_id, college_department, departments:department_id(name)),
  reviews:technical_reviews(id, evaluator_id, delivery_mode, external_evaluator_name, external_evaluator_email, external_evaluator_affiliation, assigned_by, status, assessment_file_url, action_sheet_url, accepted_at, created_at, updated_at,
    nda_file_url, nda_uploaded_at, nda_reported_emailed_at, nda_source, nda_recorded_by, nda_checked_at, nda_checked_by, nda_check_outcome, nda_check_note,
    nda_checker:users!technical_reviews_nda_checked_by_fkey(first_name, middle_name, last_name, suffix),
    nda_recorder:users!technical_reviews_nda_recorded_by_fkey(first_name, middle_name, last_name, suffix),
    evaluator:users!technical_reviews_evaluator_id_fkey(id, email, first_name, middle_name, last_name, suffix, department_id, college_department, is_temporary_evaluator, evaluator_closes_at, evaluator_reopened_at, departments:department_id(name)),
    submissions:technical_review_submissions(id, round, checklist, remarks, recommendation, assessment_file_url, action_sheet_url, submitted_at, source, email_message, email_received_at, recorded_by,
      recorder:users!technical_review_submissions_recorded_by_fkey(first_name, middle_name, last_name, suffix))),
  revisions:proposal_revisions(id, revision_number, revised_file_url, action_sheet_file_url, revision_history_file_url, proponent_notes, submitted_at, anonymity_attested_at, checked_by, checked_at, check_note,
    checker:users!proposal_revisions_checked_by_fkey(first_name, middle_name, last_name, suffix)),
  clearance:technical_clearances(id, issued_at, clearance_file_url),
  declines:technical_review_declines(id, evaluator_id, reason, note, declined_at,
    evaluator:users!technical_review_declines_evaluator_id_fkey(first_name, middle_name, last_name, suffix)),
  action_sheets:proposal_action_sheets(id, round, points, other_comments, file_url, prepared_at, updated_at,
    preparer:users!proposal_action_sheets_prepared_by_fkey(first_name, middle_name, last_name, suffix)),
  clarifications:revision_clarifications(id, round, author_id, body, created_at,
    author:users!revision_clarifications_author_id_fkey(first_name, middle_name, last_name, suffix)),
  summaries:round_summaries(id, round, outcome, points, remarks, cover_note, file_url, prepared_by, updated_at, published_by, published_at,
    include_evaluator_messages, include_review_attachments, email_status, emailed_at, email_error,
    publisher:users!round_summaries_published_by_fkey(first_name, middle_name, last_name, suffix)),
  history:detailed_proposal_status_history(id, status, round, note, changed_by, changed_at,
    actor:users!detailed_proposal_status_history_changed_by_fkey(role, first_name, middle_name, last_name, suffix))
`;

const run = async (query, what) => {
  const { data, error } = await query;
  if (error) throw fail(503, `Unable to read ${what}: ${error.message}`);
  return data;
};

const loadProposalGraph = async (db, id) =>
  (await run(db.from('detailed_proposals').select(GRAPH_SELECT).eq('id', id).maybeSingle(), 'the proposal')) || null;

const listProposalGraphs = async (db, { ids, proponentId } = {}) => {
  let query = db.from('detailed_proposals').select(GRAPH_SELECT)
    .order('submitted_at', { ascending: false, nullsFirst: false })
    .order('updated_at', { ascending: false, nullsFirst: false })
    .order('id', { ascending: false });
  if (!ids && !proponentId) query = query.neq('status', rules.STATUS.OUTSOURCED);
  if (ids) query = query.in('id', ids);
  if (proponentId) query = query.eq('proponent_id', proponentId);
  return (await run(query, 'proposals')) || [];
};

const listEvaluators = async (db, { includeTempCredentials = false } = {}) => {
  const userColumns = includeTempCredentials
    ? 'id, first_name, middle_name, last_name, suffix, email, college_department, created_at, is_temporary_evaluator, evaluator_closes_at, evaluator_reopened_at, evaluator_temp_password, departments:department_id(name)'
    : 'id, first_name, middle_name, last_name, suffix, email, college_department, created_at, is_temporary_evaluator, evaluator_closes_at, evaluator_reopened_at, departments:department_id(name)';
  const [people, reviews, profiles] = await Promise.all([
    run(db.from('users').select(userColumns).eq('role', 'EVALUATOR').order('last_name'), 'evaluators'),
    run(db.from('technical_reviews').select(EVALUATOR_REVIEWS_SELECT), 'evaluator load'),
    listEvaluatorProfiles(db),
  ]);
  const reviewsByEvaluator = new Map();
  for (const review of reviews || []) {
    if (!review.evaluator_id) continue;
    const bucket = reviewsByEvaluator.get(review.evaluator_id) || [];
    bucket.push(review);
    reviewsByEvaluator.set(review.evaluator_id, bucket);
  }
  const byEvaluator = new Map(profiles.map((profile) => [profile.user_id, profile]));
  return (people || []).map((person) => {
    const state = temporaryAccountState(person);
    const workload = summarizeEvaluatorReviews(reviewsByEvaluator.get(person.id) || []);
    return formatEvaluatorRosterItem({
      person,
      profile: byEvaluator.get(person.id),
      workload,
      state,
      includeTempCredentials,
    });
  });
};

const listMyReviewIds = async (db, userId) =>
  (await run(db.from('technical_reviews').select('id, detailed_proposal_id').eq('evaluator_id', userId), 'your reviews')) || [];

const MY_CONCEPTS_SELECT = 'id, title, screening:preliminary_screenings!inner(decision, reviewed_at), aihr:aihr_results(verdict), en_banc:en_banc_decisions(outcome), detail:detailed_proposals(id, detailed_file_url, status, funding_classification, reviews:technical_reviews(id)), letters:official_letters(id, template_code, recipient_id, superseded_at)';

/** The en banc notice letter addressed to the proponent (any recipient when `proponentId` is not given), or null. */
const noticeLetterIdFor = (concept, proponentId) => many(concept.letters)
  .find((letter) => letter.template_code === EN_BANC_NOTICE_CODE && !letter.superseded_at && (!proponentId || letter.recipient_id === proponentId))?.id || null;

/** Splits PASS-screened concepts into those that may submit a detailed proposal now and those still waiting on the AIHR / en banc. */
const splitConcepts = (concepts, proponentId = null) => {
  const eligibleConcepts = [];
  const pendingConcepts = [];
  for (const concept of concepts) {
    const detail = one(concept.detail);
    const facts = {
      screeningDecision: one(concept.screening)?.decision || null, verdict: one(concept.aihr)?.verdict || null, outcome: one(concept.en_banc)?.outcome || null,
      fundingClassification: detail?.funding_classification || null,
      detailedSubmitted: Boolean(detail) && !rules.isPlaceholderUrl(detail.detailed_file_url, process.env.SUPABASE_URL),
      // Same rule as aihrQueries.factsOf: once a panel exists or the status moved on, the concept is in technical review.
      technicalStarted: Boolean(detail && (many(detail.reviews).length || (detail.status && detail.status !== 'PENDING_ASSIGNMENT'))),
    };
    const stage = aihrRules.stageFor(facts);
    const summary = { id: concept.id, title: concept.title, screenedAt: one(concept.screening)?.reviewed_at || null };
    if (!facts.detailedSubmitted && aihrRules.isClearedForDetailedSubmission(facts)) eligibleConcepts.push({ ...summary, noticeLetterId: noticeLetterIdFor(concept, proponentId) });
    else if (stage && stage !== aihrRules.STAGES.CLEARED) pendingConcepts.push({ ...summary, stage });
  }
  return { eligibleConcepts, pendingConcepts };
};

const listMyConcepts = async (db, userId) => splitConcepts((await run(db.from('concept_proposals').select(MY_CONCEPTS_SELECT)
  .eq('proponent_id', userId).eq('screening.decision', 'PASS').order('submitted_at', { ascending: false }), 'your concept proposals')) || [], userId);

// ---- formatters -----------------------------------------------------------

const byCreated = (a, b) => (Date.parse(a.created_at) - Date.parse(b.created_at)) || String(a.id).localeCompare(String(b.id));

const sortedReviews = (row) => many(row.reviews).slice().sort(byCreated).map((review, index) => ({ ...review, blindLabel: rules.blindLabelFor(index) }));

const checklistOf = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});

// `source` is visible to every role (the evaluator's own view, RPDU); the pasted e-mail, when it arrived and who recorded it are RPDU-only.
const submissionsOf = (review, forRpdu = false) => many(review.submissions).slice().sort((a, b) => a.round - b.round).map((s) => ({
  round: s.round, checklist: checklistOf(s.checklist), remarks: s.remarks, recommendation: s.recommendation,
  assessmentFileUrl: s.assessment_file_url, actionSheetUrl: s.action_sheet_url, submittedAt: s.submitted_at,
  source: s.source === 'EMAIL' ? 'EMAIL' : 'PORTAL',
  ...(forRpdu ? { emailMessage: s.email_message || null, emailReceivedAt: s.email_received_at || null, recordedBy: s.recorded_by ? (fullName(one(s.recorder)) || null) : null } : {}),
}));

// The checker's name and note are RPDU-only; evaluators and proponents see only that (and when) a revision was cross-checked.
const checkOf = (r, withName) => (r.checked_at ? { checkedBy: withName ? (fullName(one(r.checker)) || null) : null, checkedAt: r.checked_at, note: withName ? (r.check_note || '') : '' } : null);

const revisionsOf = (row, withName = false) => many(row.revisions).slice().sort((a, b) => a.revision_number - b.revision_number).map((r) => ({
  id: r.id, revisionNumber: r.revision_number, revisedFileUrl: r.revised_file_url, actionSheetFileUrl: r.action_sheet_file_url || null,
  revisionHistoryFileUrl: r.revision_history_file_url, notes: r.proponent_notes || '', submittedAt: r.submitted_at, check: checkOf(r, withName),
}));

const invitationIssuedFor = (row, reviewId) => many((one(row.concept) || one(row.external))?.letters).some((letter) => letter.template_code === rules.INVITATION_TEMPLATE_CODE && Array.isArray(letter.reviewIds) && letter.reviewIds.includes(reviewId));

const invitationLetterIdFor = (row, reviewId) => many((one(row.concept) || one(row.external))?.letters)
  .find((letter) => letter.template_code === rules.INVITATION_TEMPLATE_CODE && Array.isArray(letter.reviewIds) && letter.reviewIds.includes(reviewId))?.id || null;

// Declines and the editor of an action sheet are RPDU-only; the proponent gets the generated file; evaluators get neither.
const declinesOf = (row) => many(row.declines).slice().sort((a, b) => Date.parse(a.declined_at) - Date.parse(b.declined_at))
  .map((d) => ({ id: d.id, evaluatorId: d.evaluator_id, evaluatorName: fullName(one(d.evaluator)) || 'Evaluator', reason: d.reason, note: d.note || '', declinedAt: d.declined_at }));

const actionSheetsOf = (row, withEditor) => many(row.action_sheets).slice().sort((a, b) => a.round - b.round).map((s) => (withEditor
  ? { round: s.round, points: s.points || {}, otherComments: s.other_comments || '', fileUrl: s.file_url, preparedBy: fullName(one(s.preparer)) || 'RPDU', preparedAt: s.prepared_at, updatedAt: s.updated_at }
  : { round: s.round, fileUrl: s.file_url, preparedAt: s.updated_at || s.prepared_at }));

// A proposal has exactly one proponent, so the author's role is stable even if the users row changes; the embed is used only for the name.
const clarificationRole = (row, c) => (c.author_id === row.proponent_id ? 'PROPONENT' : 'RPDU');

const clarificationsOf = (row, withName) => many(row.clarifications).slice()
  .sort((a, b) => (Date.parse(a.created_at) - Date.parse(b.created_at)) || String(a.id).localeCompare(String(b.id)))
  .map((c) => ({ id: c.id, round: c.round, authorRole: clarificationRole(row, c), ...(withName ? { authorName: fullName(one(c.author)) || 'RPDU' } : {}), body: c.body, createdAt: c.created_at }));

// A round's recommendations are derived from the seats' submissions in blind-label order, never stored on the summary row.
// Every seat is listed; a seat that has not submitted for the round carries recommendation null.
const recommendationsFor = (row, round) => sortedReviews(row).map((review) => ({
  blindLabel: review.blindLabel,
  recommendation: many(review.submissions).find((s) => Number(s.round) === Number(round))?.recommendation || null,
}));

const summaryRowsOf = (row) => many(row.summaries).slice().sort((a, b) => a.round - b.round);

// RPDU sees drafts and who published; the proponent sees published summaries only, never the publisher; evaluators see none.
// The round's e-mailed evaluations in blind-label order (the evaluator's identity is never part of this).
const emailEvaluationsFor = (row, round) => sortedReviews(row).flatMap((review) => many(review.submissions)
  .filter((s) => Number(s.round) === Number(round) && s.source === 'EMAIL')
  .map((s) => ({ blindLabel: review.blindLabel, message: s.email_message || '', receivedAt: s.email_received_at || null, fileUrl: s.assessment_file_url, submissionId: s.id })));

// What the proponent may read of the e-mailed evaluations: only what the Head chose to include, and only once published.
const disclosureOf = (row, s) => {
  if (!s.published_at) return {};
  const emailed = emailEvaluationsFor(row, s.round);
  return {
    evaluatorMessages: s.include_evaluator_messages ? emailed.filter((e) => e.message).map((e) => ({ blindLabel: e.blindLabel, message: e.message, receivedAt: e.receivedAt })) : [],
    reviewAttachments: s.include_review_attachments ? emailed.map((e) => ({ blindLabel: e.blindLabel, fileUrl: e.fileUrl })) : [],
  };
};

const summariesOf = (row, forRpdu) => summaryRowsOf(row).filter((s) => forRpdu || s.published_at).map((s) => ({
  round: s.round, outcome: s.outcome || null, recommendations: recommendationsFor(row, s.round), points: s.points || {}, remarks: s.remarks || '',
  coverNote: s.cover_note || '', fileUrl: s.file_url || null, publishedAt: s.published_at || null,
  ...(forRpdu ? {
    publishedBy: fullName(one(s.publisher)) || null, updatedAt: s.updated_at || null, isPublished: Boolean(s.published_at),
    includeEvaluatorMessages: Boolean(s.include_evaluator_messages), includeReviewAttachments: Boolean(s.include_review_attachments),
    hasEmailEvaluations: emailEvaluationsFor(row, s.round).length > 0,
    emailStatus: s.email_status || null, emailedAt: s.emailed_at || null, emailError: s.email_error || null,
  } : disclosureOf(row, s)),
}));

const openRoundFacts = (row) => ({ status: row.status, round: row.current_round, currentRound: row.current_round });

const historyOf = (row) => many(row.history).slice().sort((a, b) => Date.parse(a.changed_at) - Date.parse(b.changed_at));

// The attestation that covers the manuscript the panel reads now: the latest one across the original submission and every revision.
const latestAttestationOf = (row) => [row.anonymity_attested_at, ...many(row.revisions).map((r) => r.anonymity_attested_at)]
  .filter((at) => at && Number.isFinite(Date.parse(at))).sort((a, b) => Date.parse(a) - Date.parse(b)).pop() || null;

// RPDU sees who checked; the proponent sees only their own attestation; evaluators (toBlindReview) see nothing of it.
const anonymityOf = (row, withCheck) => (withCheck
  ? { attestedAt: latestAttestationOf(row), checkedAt: row.anonymity_checked_at || null, checkedBy: row.anonymity_checked_at ? (fullName(one(row.anonymity_checker)) || null) : null }
  : { attestedAt: latestAttestationOf(row) });

const manuscriptUrlOf = (row) => (rules.isPlaceholderUrl(row.detailed_file_url, process.env.SUPABASE_URL) ? null : row.detailed_file_url);

const technicalReviewReady = (row) => {
  if (row.external_funding_request_id) return Boolean(one(row.external)?.cleared_at);
  const concept = one(row.concept);
  return aihrRules.isClearedForTechnicalReview({ screeningDecision: one(concept?.screening)?.decision, verdict: one(concept?.aihr)?.verdict, outcome: one(concept?.en_banc)?.outcome, fundingClassification: row.funding_classification });
};

const base = (row) => ({
  technicalReviewReady: technicalReviewReady(row),
  preReviewStage: row.status === 'PENDING_ASSIGNMENT' && !technicalReviewReady(row) ? aihrRules.stageFor({
    screeningDecision: one(one(row.concept)?.screening)?.decision,
    verdict: one(one(row.concept)?.aihr)?.verdict,
    outcome: one(one(row.concept)?.en_banc)?.outcome,
    fundingClassification: row.funding_classification,
    detailedSubmitted: Boolean(manuscriptUrlOf(row)),
  }) : null,
  id: row.id, code: rules.blindCodeFor(row), title: one(row.concept)?.title || one(row.external)?.title || 'Untitled proposal',
  status: row.status, currentRound: row.current_round, submittedAt: row.submitted_at, manuscriptUrl: manuscriptUrlOf(row),
});

// The waived sentinel marks a seat accepted before the NDA gate: it counts as VERIFIED but has no file, and the raw string never leaves the server.
// Evaluators see the RPDU note only on a rejection and never who checked; RPDU sees the checker, the outcome and whether it can check now.
const ndaOf = (review, row, { forEvaluator }) => {
  const deliveryMode = review.delivery_mode === 'EMAIL_ONLY' ? 'EMAIL_ONLY' : 'PORTAL';
  const fileUrl = review.nda_file_url === rules.NDA_WAIVED_SENTINEL ? null : (review.nda_file_url || null);
  const state = rules.ndaStateFor({ deliveryMode, acceptedAt: review.accepted_at, ndaFileUrl: review.nda_file_url, ndaCheckOutcome: review.nda_check_outcome });
  const shared = {
    state,
    fileUrl,
    uploadedAt: review.nda_uploaded_at || null,
    checkedAt: review.nda_checked_at || null,
    reportedEmailedAt: review.nda_reported_emailed_at || null,
    source: review.nda_source === 'EMAIL' ? 'EMAIL' : 'PORTAL',
  };
  if (forEvaluator) {
    return {
      ...shared,
      note: state === rules.NDA_STATE.REJECTED ? (review.nda_check_note || '') : '',
      canUpload: rules.canUploadNda({ proposalStatus: row.status, acceptedAt: review.accepted_at, ndaState: state }).ok,
      canReportEmailed: rules.canReportNdaEmailed({ proposalStatus: row.status, acceptedAt: review.accepted_at, ndaState: state }).ok,
    };
  }
  return {
    ...shared,
    checkedBy: fullName(one(review.nda_checker)) || null,
    recordedBy: fullName(one(review.nda_recorder)) || null,
    outcome: review.nda_check_outcome || null,
    note: review.nda_check_note || '',
    canCheck: rules.canCheckNda({ proposalStatus: row.status, ndaState: state }).ok,
    canRecordEmailed: rules.canRecordEmailedNda({ proposalStatus: row.status, ndaState: state }).ok,
  };
};

// An evaluator whose seat cannot view the manuscript gets every revision with its three files nulled.
const withheld = (r) => ({ ...r, revisedFileUrl: null, actionSheetFileUrl: null, revisionHistoryFileUrl: null });

// The project period (set by RPDU after the technical review). RPDU also sees who set it; evaluators never see it.
const projectPeriodOf = (row, withSetter) => {
  if (!rules.hasProjectPeriod(row)) return null;
  const period = { startDate: row.implementation_start, durationMonths: row.duration_months ?? null, endDate: row.implementation_end || null };
  return withSetter ? { ...period, setBy: fullName(one(row.duration_setter)) || null, setAt: row.duration_set_at || null } : period;
};
const contractNotarizedOf = (row) => Boolean(one(row.contract)?.is_notarized);

const toRpduProposal = (row) => {
  const panel = sortedReviews(row).map((review) => {
    const submissions = submissionsOf(review, true);
    const deliveryMode = review.delivery_mode === 'EMAIL_ONLY' ? 'EMAIL_ONLY' : 'PORTAL';
    const nda = ndaOf(review, row, { forEvaluator: false });
    const evaluator = one(review.evaluator);
    const evaluatorAccountStatus = deliveryMode === 'PORTAL' && evaluator ? temporaryAccountState(evaluator).status : null;
    const evaluatorDeactivated = deliveryMode === 'PORTAL' && evaluator ? isTemporaryEvaluatorClosed(evaluator) : false;
    return {
      deliveryMode,
      canRecordEmail: rules.canRecordEmailReview({ proposalStatus: row.status, hasSubmissionThisRound: submissions.some((s) => s.round === row.current_round), ndaState: nda.state }).ok,
      id: review.id,
      evaluatorId: review.evaluator_id || null,
      evaluatorName: deliveryMode === 'EMAIL_ONLY' ? (review.external_evaluator_name || 'Email-only evaluator') : (fullName(evaluator) || 'Evaluator'),
      evaluatorEmail: deliveryMode === 'EMAIL_ONLY' ? (review.external_evaluator_email || null) : (evaluator?.email || null),
      evaluatorAccountStatus,
      evaluatorDeactivated,
      department: deliveryMode === 'EMAIL_ONLY' ? (review.external_evaluator_affiliation || '') : departmentOf(evaluator),
      blindLabel: review.blindLabel, status: review.status, assessmentFileUrl: review.assessment_file_url, actionSheetUrl: review.action_sheet_url,
      assignedAt: review.created_at, acceptedAt: review.accepted_at || null, canRemove: rules.canUnassign({ proposalStatus: row.status, submissionCount: submissions.length, invitationIssued: invitationIssuedFor(row, review.id) }).ok, submissions,
      nda,
    };
  });
  const revisions = revisionsOf(row, true);
  const clearance = one(row.clearance);
  const canBuildActionSheet = rules.canBuildActionSheet(openRoundFacts(row)).ok;
  const actionSheetSeed = canBuildActionSheet ? {
    round: row.current_round,
    ...rules.buildActionSheetSeed(panel.flatMap((seat) => seat.submissions.filter((s) => s.round === row.current_round)
      .map((s) => ({ blindLabel: seat.blindLabel, checklist: s.checklist, remarks: s.remarks })))),
  } : null;
  const clarifications = clarificationsOf(row, true);
  const currentSummary = summaryRowsOf(row).find((s) => Number(s.round) === Number(row.current_round)) || null;
  const summaryFacts = { status: row.status, round: row.current_round, currentRound: row.current_round, published: Boolean(currentSummary?.published_at) };
  const currentRecommendations = recommendationsFor(row, row.current_round).map((r) => r.recommendation).filter(Boolean);
  const canSaveSummary = rules.canSaveSummary(summaryFacts).ok;
  const summarySeed = canSaveSummary && !currentSummary ? {
    round: row.current_round,
    ...rules.buildSummarySeed(panel.flatMap((seat) => seat.submissions.filter((s) => s.round === row.current_round)
      .map((s) => ({ blindLabel: seat.blindLabel, checklist: s.checklist, remarks: s.remarks })))),
  } : null;
  return {
    ...base(row),
    fundingClassification: row.funding_classification || null,
    canSetFundingClassification: canSetFundingClassification(row),
    externalFundingRequestId: row.external_funding_request_id || null,
    manuscriptVersions: manuscriptVersions(row),
    conceptProposalId: row.concept_proposal_id,
    researchAgendas: researchAgendaList(one(row.concept)),
    updatedAt: row.updated_at,
    proponent: { id: row.proponent_id, name: fullName(one(row.proponent)) || 'Unknown proponent', department: departmentOf(one(row.proponent)) },
    panel,
    anonymity: anonymityOf(row, true),
    projectPeriod: projectPeriodOf(row, true),
    contractNotarized: contractNotarizedOf(row),
    canSetProjectPeriod: Boolean(row.concept_proposal_id) && rules.canSetProjectPeriod({ status: row.status, hasPeriod: rules.hasProjectPeriod(row), contractNotarized: contractNotarizedOf(row) }).ok,
    approvedBudget: rules.hasApprovedBudget(row) ? Number(one(row.concept).proposed_budget) : null,
    revisions,
    clearance: clearance ? { issuedAt: clearance.issued_at, ...(clearance.clearance_file_url ? { fileUrl: clearance.clearance_file_url } : {}) } : null,
    gateway: rules.canForwardToReo({ status: row.status, currentRound: row.current_round, reviews: panel, revisions: revisions.map((r) => ({ checkedAt: r.check?.checkedAt || null })), hasClearance: Boolean(clearance) }),
    history: historyOf(row).map((h) => ({ status: h.status, round: h.round, note: h.note || '', changedAt: h.changed_at, changedBy: fullName(one(h.actor)) || 'System' })),
    declines: declinesOf(row),
    actionSheets: actionSheetsOf(row, true),
    actionSheetSeed,
    canBuildActionSheet,
    clarifications,
    canClarify: rules.canPostClarification(openRoundFacts(row)).ok,
    awaitingReply: rules.countAwaitingReply(clarifications, row.current_round),
    summaries: summariesOf(row, true),
    summarySeed,
    canSaveSummary,
    canPublishSummary: rules.canPublishSummary({ ...summaryFacts, recommendations: currentRecommendations }).ok,
    computedOutcome: row.status === rules.STATUS.AWAITING_SUMMARY ? rules.resolveRoundOutcome(currentRecommendations) : null,
    // The routes override this by role; the state-only canPublishSummary above says whether the round allows publishing at all.
    canApproveOutcome: false,
  };
};

const toBlindReview = (row, reviewId) => {
  const review = sortedReviews(row).find((item) => item.id === reviewId);
  if (!review) return null;
  const submissions = submissionsOf(review);
  const hasSubmissionThisRound = submissions.some((s) => s.round === row.current_round);
  const nda = ndaOf(review, row, { forEvaluator: true });
  const unlocked = rules.canViewManuscript({ acceptedAt: review.accepted_at, ndaState: nda.state });
  return {
    id: review.id, code: rules.blindCodeFor(row), title: one(row.concept)?.title || one(row.external)?.title || 'Untitled proposal', blindLabel: review.blindLabel,
    fundingClassification: row.funding_classification || null,
    assessmentTemplateLabel: assessmentFormFor(row.funding_classification)?.label || null,
    proposalStatus: row.status, currentRound: row.current_round,
    canSubmit: rules.canSubmitReview({ proposalStatus: row.status, hasSubmissionThisRound, accepted: Boolean(review.accepted_at), ndaVerified: nda.state === rules.NDA_STATE.VERIFIED }).ok,
    invitation: {
      acceptedAt: review.accepted_at || null,
      canRespond: rules.canRespondToInvitation({ proposalStatus: row.status, acceptedAt: review.accepted_at, submissionCount: submissions.length }).ok,
      letterId: invitationLetterIdFor(row, reviewId),
    },
    nda,
    manuscriptUrl: unlocked ? manuscriptUrlOf(row) : null, revisions: unlocked ? revisionsOf(row) : revisionsOf(row).map(withheld), submissions,
    history: historyOf(row).map((h) => ({ status: h.status, round: h.round, changedAt: h.changed_at })),
  };
};

const actorRoleFor = (entry, proponentId) => {
  if (entry.changed_by && entry.changed_by === proponentId) return 'You';
  const role = one(entry.actor)?.role;
  if (role === 'RPDU' || role === 'ADMIN') return 'RPDU';
  if (role === 'EVALUATOR') return 'Evaluator';
  return 'System';
};

const manuscriptVersions = (row) => many(row.versions).sort((a, b) => a.version_number - b.version_number).map((v) => ({ id: v.id, version: v.version_number, stage: v.stage, fileUrl: v.file_url, submittedAt: v.submitted_at, current: v.file_url === row.detailed_file_url }));
const canUpdateAfterAihr = (row) => Boolean(row.concept_proposal_id && technicalReviewReady(row) && manuscriptUrlOf(row) && !row.technical_started_at && row.status === 'PENDING_ASSIGNMENT' && row.current_round === 1 && !many(row.reviews).length && !many(row.revisions).length && !many(row.history).some((h) => h.status !== 'PENDING_ASSIGNMENT'));

const toProponentProposal = (row) => {
  const reviews = sortedReviews(row);
  const rounds = [...new Set(reviews.flatMap((review) => many(review.submissions).map((s) => s.round)))].sort((a, b) => a - b)
    .filter((round) => rules.isRoundClosed(row.status, round, row.current_round))
    // A round with a published Evaluation Summary is released through the summary; raw feedback remains only for legacy rounds.
    .filter((round) => !summaryRowsOf(row).some((s) => Number(s.round) === round && s.published_at));
  // E-mailed evaluations reach the proponent only through a published summary's disclosure choices, never as raw feedback.
  const portalOnly = (review) => submissionsOf(review).filter((s) => s.source !== 'EMAIL');
  return {
    ...base(row),
    manuscriptVersions: manuscriptVersions(row),
    canUpdateAfterAihr: canUpdateAfterAihr(row),
    aihrResult: one(one(row.concept)?.aihr) ? { verdict: one(one(row.concept)?.aihr).verdict, presentedOn: one(one(row.concept)?.aihr).presented_on, remarks: one(one(row.concept)?.aihr).remarks, scoresheetFileUrl: one(one(row.concept)?.aihr).scoresheet_file_url, loggedAt: one(one(row.concept)?.aihr).logged_at } : null,
    aihrOutcome: one(one(row.concept)?.aihr)?.verdict || null,
    canUploadRevision: rules.canUploadRevision(row.status).ok,
    anonymity: anonymityOf(row, false),
    projectPeriod: projectPeriodOf(row, false),
    revisions: revisionsOf(row),
    feedback: rounds.map((round) => ({
      round,
      evaluations: reviews.flatMap((review) => portalOnly(review).filter((s) => s.round === round).map((s) => ({
        blindLabel: review.blindLabel, recommendation: s.recommendation, checklist: s.checklist,
        remarks: s.remarks, actionSheetUrl: s.actionSheetUrl, submittedAt: s.submittedAt,
      }))),
    })),
    history: historyOf(row).map((h) => ({ status: h.status, round: h.round, note: h.note || '', changedAt: h.changed_at, actorRole: actorRoleFor(h, row.proponent_id) })),
    actionSheets: actionSheetsOf(row, false),
    summaries: summariesOf(row, false),
    clarifications: clarificationsOf(row, false),
    canClarify: rules.canPostClarification(openRoundFacts(row)).ok,
  };
};

module.exports = {
  canUpdateAfterAihr,
  GRAPH_SELECT, fullName, technicalReviewReady, loadProposalGraph, listProposalGraphs, listEvaluators, listMyReviewIds, splitConcepts, listMyConcepts,
  sortedReviews, recommendationsFor, emailEvaluationsFor, invitationIssuedFor, invitationLetterIdFor, toRpduProposal, toBlindReview, toProponentProposal,
};
