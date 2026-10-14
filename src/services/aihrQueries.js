const rules = require('./aihrRules');
const pipelineRules = require('./pipelineRules');
const { fullName } = require('./pipelineQueries');

const fail = (status, message) => Object.assign(new Error(message), { status });
const one = (value) => (Array.isArray(value) ? value[0] : value) || null;
const departmentOf = (person) => one(person?.departments)?.name || person?.college_department || null;

// Only concepts with a PASS screening have an AIHR stage; the inner join plus the filter below enforce that.
const CONCEPT_SELECT = `
  id, title, research_agenda, custom_research_agenda, proposed_budget, submitted_at,
  proponent:users!concept_proposals_proponent_id_fkey(id, first_name, middle_name, last_name, suffix, college_department, departments:department_id(name)),
  screening:preliminary_screenings!inner(decision, reviewed_at),
  aihr:aihr_results(id, verdict, score, presented_on, remarks, scoresheet_file_url, logged_by, logged_at, updated_at,
    logger:users!aihr_results_logged_by_fkey(first_name, middle_name, last_name, suffix)),
  en_banc:en_banc_decisions(id, outcome, note, deliberated_on, decided_by, decided_at,
    decider:users!en_banc_decisions_decided_by_fkey(first_name, middle_name, last_name, suffix)),
  detail:detailed_proposals(id, status, detailed_file_url, submitted_at, reviews:technical_reviews(id))
`;

const run = async (query, what) => {
  const { data, error } = await query;
  if (error) throw fail(503, `Unable to read ${what}: ${error.message}`);
  return data;
};

const byScreenedDesc = (a, b) => (Date.parse(one(b.screening)?.reviewed_at || 0) - Date.parse(one(a.screening)?.reviewed_at || 0)) || String(a.id).localeCompare(String(b.id));

const listAihrConcepts = async (db) =>
  ((await run(db.from('concept_proposals').select(CONCEPT_SELECT).eq('screening.decision', 'PASS'), 'AIHR concepts')) || []).sort(byScreenedDesc);

const loadAihrConcept = async (db, id) =>
  (await run(db.from('concept_proposals').select(CONCEPT_SELECT).eq('id', id).eq('screening.decision', 'PASS').maybeSingle(), 'the concept proposal')) || null;

/** The facts the rules need, read off a CONCEPT_SELECT row. */
const factsOf = (row) => {
  const detail = one(row.detail);
  const aihr = one(row.aihr);
  const enBanc = one(row.en_banc);
  return {
    screeningDecision: one(row.screening)?.decision || null,
    verdict: aihr?.verdict || null,
    outcome: enBanc?.outcome || null,
    detailedSubmitted: Boolean(detail) && !pipelineRules.isPlaceholderUrl(detail.detailed_file_url, process.env.SUPABASE_URL),
    hasDecision: Boolean(enBanc),
    technicalStarted: Boolean(detail && ((detail.reviews || []).length || detail.status !== 'PENDING_ASSIGNMENT')),
  };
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
    researchAgenda: row.research_agenda === 'OTHER' && row.custom_research_agenda ? row.custom_research_agenda : row.research_agenda,
    proposedBudget: Number(row.proposed_budget) || 0,
    proponent: { id: proponent?.id || null, name: fullName(proponent) || 'Unknown proponent', department: departmentOf(proponent) },
    screenedAt: one(row.screening)?.reviewed_at || null,
    stage: rules.stageFor(facts),
    aihr: aihr ? {
      verdict: aihr.verdict, score: aihr.score == null ? null : Number(aihr.score), presentedOn: aihr.presented_on, remarks: aihr.remarks || '',
      scoresheetFileUrl: aihr.scoresheet_file_url, loggedBy: fullName(one(aihr.logger)) || 'RPDU', loggedAt: aihr.logged_at, updatedAt: aihr.updated_at,
    } : null,
    enBanc: enBanc ? {
      outcome: enBanc.outcome, note: enBanc.note || '', deliberatedOn: enBanc.deliberated_on, decidedBy: fullName(one(enBanc.decider)) || 'RPDU', decidedAt: enBanc.decided_at,
    } : null,
    detailedProposal: facts.detailedSubmitted ? { id: detail.id, status: detail.status, submittedAt: detail.submitted_at, fileUrl: detail.detailed_file_url } : null,
    canLogVerdict: rules.canLogVerdict(facts).ok,
    canDeliberate: rules.canDeliberate(facts).ok,
  };
};

module.exports = { CONCEPT_SELECT, listAihrConcepts, loadAihrConcept, factsOf, toAihrConcept };
