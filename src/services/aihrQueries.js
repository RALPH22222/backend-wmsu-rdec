const rules = require('./aihrRules');
const pipelineRules = require('./pipelineRules');
const { fullName } = require('./pipelineQueries');
const { CODES } = require('./letterTemplates');
const { researchAgendaList } = require('./researchAgendas');
const { invitationResponse } = require('./aihrResponses');

const fail = (status, message) => Object.assign(new Error(message), { status });
const one = (value) => (Array.isArray(value) ? value[0] : value) || null;
const departmentOf = (person) => one(person?.departments)?.name || person?.college_department || null;

// Only concepts with a PASS screening have an AIHR stage; the inner join plus the filter below enforce that.
// The letters embed is filtered to the en banc notice by the callers (an embed filter, so the parent row is not inner-joined).
const CONCEPT_SELECT = `
  id, title, call_id, call:call_for_proposals(title), research_agenda, research_agendas, custom_research_agenda, proposed_budget, submitted_at,
  proponent:users!concept_proposals_proponent_id_fkey(id, email, first_name, middle_name, last_name, suffix, college_department, departments:department_id(name)),
  screening:preliminary_screenings!inner(decision, reviewed_at),
  invitation:aihr_invitations(*, proxy_requests:aihr_proxy_requests(*)),
  attendance:aihr_presentations(concept_proposal_id, presented_on, participants, updated_at),
  aihr:aihr_results(id, verdict, score, presented_on, remarks, scoresheet_file_url, logged_by, logged_at, updated_at,
    logger:users!aihr_results_logged_by_fkey(first_name, middle_name, last_name, suffix)),
  en_banc:en_banc_decisions(id, outcome, note, deliberated_on, decided_by, decided_at,
    decider:users!en_banc_decisions_decided_by_fkey(first_name, middle_name, last_name, suffix)),
  detail:detailed_proposals(id, technical_started_at, status, current_round, funding_classification, detailed_file_url, submitted_at, reviews:technical_reviews(id)),
  letters:official_letters(id, template_code, recipient_id, issued_at, superseded_at, dispatch:template_variables->dispatch)
`;

const run = async (query, what) => {
  const { data, error } = await query;
  if (error) throw fail(503, `Unable to read ${what}: ${error.message}`);
  return data;
};

const timestampOf = (value) => {
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) ? parsed : 0;
};

const byLatestDesc = (a, b) =>
  (timestampOf(b.submitted_at) - timestampOf(a.submitted_at))
  || (timestampOf(one(b.screening)?.reviewed_at) - timestampOf(one(a.screening)?.reviewed_at))
  || String(b.id).localeCompare(String(a.id));

const listAihrConcepts = async (db) => {
  const rows = [];
  // Bulk selection must not silently stop at the Data API's default row limit.
  for (let offset = 0; ; offset += 500) {
    const page = (await run(db.from('concept_proposals').select(CONCEPT_SELECT).eq('screening.decision', 'PASS')
      .in('letters.template_code', [CODES.enBanc, CODES.aihrPass]).order('id').range(offset, offset + 499), 'AIHR concepts')) || [];
    rows.push(...page);
    if (page.length < 500) return rows.sort(byLatestDesc);
  }
};

const loadAihrConcept = async (db, id) =>
  (await run(db.from('concept_proposals').select(CONCEPT_SELECT).eq('id', id).eq('screening.decision', 'PASS').in('letters.template_code', [CODES.enBanc, CODES.aihrPass]).maybeSingle(), 'the concept proposal')) || null;

async function assertCallReady(db, callId) {
  if (!callId) throw fail(409, 'The proposal needs a call before invitations can be prepared.');
  let count = 0;
  for (let offset = 0; ; offset += 500) {
    const rows = await run(db.from('concept_proposals').select('id, screening:preliminary_screenings!inner(decision), detail:detailed_proposals(detailed_file_url)')
      .eq('call_id', callId).eq('screening.decision', 'PASS').order('id').range(offset, offset + 499), 'detailed submission readiness');
    count += rows?.length || 0;
    if ((rows || []).some((row) => pipelineRules.isPlaceholderUrl(one(row.detail)?.detailed_file_url, process.env.SUPABASE_URL))) {
      throw fail(409, 'Every preliminary-screening passer in this call must submit a detailed proposal before AIHR invitations can be prepared or sent.');
    }
    if (!rows || rows.length < 500) break;
  }
  if (!count) throw fail(409, 'This call has no preliminary-screening passers to invite.');
}

function toAihrConcepts(rows) {
  const totals = new Map();
  for (const row of rows) {
    const group = totals.get(row.call_id) || { passed: 0, submitted: 0 };
    group.passed++;
    group.submitted += Number(factsOf(row).detailedSubmitted);
    totals.set(row.call_id, group);
  }
  return rows.map((row) => ({ ...toAihrConcept(row), callReadiness: { ...totals.get(row.call_id), ready: totals.get(row.call_id).passed === totals.get(row.call_id).submitted } }));
}

/** The facts the rules need, read off a CONCEPT_SELECT row. */
const factsOf = (row) => {
  const detail = one(row.detail);
  const aihr = one(row.aihr);
  const enBanc = one(row.en_banc);
  return {
    invitation: one(row.invitation),
    screeningDecision: one(row.screening)?.decision || null,
    verdict: aihr?.verdict || null,
    outcome: enBanc?.outcome || null,
    fundingClassification: detail?.funding_classification || null,
    detailedSubmitted: Boolean(detail) && !pipelineRules.isPlaceholderUrl(detail.detailed_file_url, process.env.SUPABASE_URL),
    hasDecision: Boolean(enBanc),
    technicalStarted: Boolean(detail && (detail.technical_started_at || (detail.reviews || []).length || detail.status !== 'PENDING_ASSIGNMENT')),
  };
};

/** The flow 5.1 notice addressed to the proponent (latest if several), or null. */
const noticeOf = (row, proponentId) => {
  const letter = (row.letters || [])
    .filter((item) => [CODES.enBanc, CODES.aihrPass].includes(item.template_code) && !item.superseded_at && proponentId && item.recipient_id === proponentId)
    .sort((a, b) => Date.parse(b.issued_at || 0) - Date.parse(a.issued_at || 0))[0];
  return letter ? { letterId: letter.id, issuedAt: letter.issued_at, emailStatus: letter.dispatch?.emailStatus || 'not_sent' } : null;
};

const toAihrConcept = (row) => {
  const facts = factsOf(row);
  const aihr = one(row.aihr);
  const enBanc = one(row.en_banc);
  const detail = one(row.detail);
  const proponent = one(row.proponent);
  return {
    id: row.id,
    title: row.title,
    callId: row.call_id,
    callTitle: one(row.call)?.title || 'Call for Proposals',
    researchAgenda: researchAgendaList(row).join('; '),
    proposedBudget: Number(row.proposed_budget) || 0,
    proponent: { id: proponent?.id || null, name: fullName(proponent) || 'Unknown proponent', email: proponent?.email || null, department: departmentOf(proponent) },
    submittedAt: row.submitted_at || null,
    screenedAt: one(row.screening)?.reviewed_at || null,
    stage: rules.stageFor(facts),
    qualificationNotice: noticeOf(row, proponent?.id),
    attendance: (() => { const att = one(row.attendance); const p = Array.isArray(att?.participants) ? att.participants[0] : null; return att ? { presentedOn: att.presented_on, status: p?.status || 'PENDING', attendeeName: p?.name || null, updatedAt: att.updated_at } : null; })(),
    invitation: facts.invitation ? {
      ...facts.invitation,
      proxy_requests: (facts.invitation.proxy_requests || []).filter((p) => (p.invitation_round || 1) === (facts.invitation.round_number || 1)),
      proxy_history: (facts.invitation.proxy_requests || []).filter((p) => (p.invitation_round || 1) !== (facts.invitation.round_number || 1)),
    } : null,
    invitationResponse: invitationResponse(facts.invitation),
    verdictBlockedReason: rules.canLogVerdict(facts).reason || null,
    canManageInvitation: rules.canManageInvitation(facts).ok,
    canInviteProponent: rules.canInviteProponent(facts).ok && Boolean(proponent?.email),
    aihr: aihr ? {
      verdict: aihr.verdict, score: aihr.score == null ? null : Number(aihr.score), presentedOn: aihr.presented_on, remarks: aihr.remarks || '',
      scoresheetFileUrl: aihr.scoresheet_file_url, loggedBy: fullName(one(aihr.logger)) || 'RPDU', loggedAt: aihr.logged_at, updatedAt: aihr.updated_at,
    } : null,
    enBanc: enBanc ? {
      outcome: enBanc.outcome, note: enBanc.note || '', deliberatedOn: enBanc.deliberated_on, decidedBy: fullName(one(enBanc.decider)) || 'RPDU', decidedAt: enBanc.decided_at,
      notice: noticeOf(row, proponent?.id),
    } : null,
    detailedProposal: facts.detailedSubmitted ? { id: detail.id, status: detail.status, submittedAt: detail.submitted_at, fileUrl: detail.detailed_file_url } : null,
    fundingClassification: facts.fundingClassification,
    canLogVerdict: rules.canLogVerdict(facts).ok,
    canDeliberate: rules.canDeliberate(facts).ok,
  };
};

module.exports = { CONCEPT_SELECT, listAihrConcepts, loadAihrConcept, factsOf, toAihrConcept, toAihrConcepts, assertCallReady };
