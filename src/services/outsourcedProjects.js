const { fullName } = require('./pipelineQueries');
const { researchAgendaList } = require('./researchAgendas');

const fail = (status, message) => Object.assign(new Error(message), { status });
const one = (value) => (Array.isArray(value) ? value[0] : value) || null;
const many = (value) => Array.isArray(value) ? value : value ? [value] : [];

const SELECT = `
  id, concept_proposal_id, status, funding_classification, submitted_at, updated_at, detailed_file_url,
  manuscript_versions:proposal_manuscript_versions(id, version_number, stage, file_url, submitted_at),
  proponent:users!detailed_proposals_proponent_id_fkey(id, first_name, middle_name, last_name, suffix, email, departments:department_id(name)),
  concept:concept_proposals!detailed_proposals_concept_proposal_id_fkey(
    id, title, research_agenda, research_agendas, custom_research_agenda, proposed_budget, submitted_at,
    endorsement_file_url, concept_paper_file_url, college_memo_file_url, college_memo_file_name,
    aihr:aihr_results(verdict, presented_on, remarks, scoresheet_file_url, logged_at)
  )
`;

const document = (kind, label, fileUrl, name = null, submittedAt = null) => fileUrl ? { kind, label, name, fileUrl, submittedAt } : null;

const shape = (row) => {
  const concept = one(row.concept);
  const proponent = one(row.proponent);
  const aihr = one(concept?.aihr);
  const versions = many(row.manuscript_versions).slice().sort((a, b) => a.version_number - b.version_number);
  const documents = [
    document('COLLEGE_ENDORSEMENT', 'College endorsement', concept?.endorsement_file_url),
    document('CONCEPT_PAPER', 'Concept paper', concept?.concept_paper_file_url),
    document('COLLEGE_MEMO', 'College memorandum', concept?.college_memo_file_url, concept?.college_memo_file_name),
    ...versions.map((version) => document('MANUSCRIPT_VERSION', `Detailed proposal version ${version.version_number}`, version.file_url, null, version.submitted_at)),
    document('CURRENT_MANUSCRIPT', 'Current detailed proposal', row.detailed_file_url, null, row.submitted_at),
    document('AIHR_RESULT', 'AIHR result summary', aihr?.scoresheet_file_url, null, aihr?.logged_at),
  ].filter(Boolean);
  return {
    id: row.id,
    conceptProposalId: row.concept_proposal_id,
    title: concept?.title || 'Untitled proposal',
    researchAgenda: researchAgendaList(concept).join('; '),
    proposedBudget: Number(concept?.proposed_budget) || 0,
    outsourcedAt: row.updated_at,
    proponent: {
      id: proponent?.id || null,
      name: fullName(proponent) || 'Unknown proponent',
      email: proponent?.email || '',
      department: one(proponent?.departments)?.name || '',
    },
    aihr: aihr ? { verdict: aihr.verdict, presentedOn: aihr.presented_on, remarks: aihr.remarks || '' } : null,
    documents,
  };
};

async function listOutsourcedProjects(db) {
  const { data, error } = await db.from('detailed_proposals').select(SELECT)
    .eq('funding_classification', 'OUTSOURCE').eq('status', 'OUTSOURCED')
    .order('updated_at', { ascending: false, nullsFirst: false }).order('id', { ascending: false });
  if (error) throw fail(503, `Unable to load outsourced projects: ${error.message}`);
  return (data || []).map(shape);
}

async function getOutsourcedProject(db, id) {
  const { data, error } = await db.from('detailed_proposals').select(SELECT)
    .eq('id', id).eq('funding_classification', 'OUTSOURCE').eq('status', 'OUTSOURCED').maybeSingle();
  if (error) throw fail(503, `Unable to load the outsourced project: ${error.message}`);
  if (!data) throw fail(404, 'Outsourced project not found.');
  return shape(data);
}

module.exports = { listOutsourcedProjects, getOutsourcedProject };
