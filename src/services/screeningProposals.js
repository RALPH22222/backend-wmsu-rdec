const { localDate, localTime } = require('../utils/callWindow');
const { isPlaceholderUrl } = require('./pipelineRules');
const { researchAgendaList } = require('./researchAgendas');
const { filterScreeningProposals } = require('./proposalFilters');

const one = (value) => Array.isArray(value) ? value[0] : value;
const name = (person) => person ? [person.first_name, person.middle_name, person.last_name, person.suffix].filter(Boolean).join(' ') : '';
const attachment = (url, category, fallback) => {
  if (!url) return null;
  let filename = fallback;
  try { filename = decodeURIComponent(new URL(url, 'http://localhost').pathname.split('/').pop()) || fallback; } catch { }
  const type = filename.match(/\.([a-z0-9]+)$/i)?.[1].toUpperCase() || 'File';
  return { name: filename, size: '', type, dataUrl: url, category };
};

const formatScreeningProposal = (proposal) => {
  const person = one(proposal.proponent);
  const screening = one(proposal.screening);
  const detail = one(proposal.detail);
  const department = one(person?.departments)?.name || 'Not provided';
  const submitted = proposal.submitted_at;
  return {
    id: proposal.id,
    screeningLockedReason: detail && !isPlaceholderUrl(detail.detailed_file_url, process.env.SUPABASE_URL) ? 'A detailed manuscript has been received.' : one(proposal.attendance) ? 'AIHR attendance has been recorded.' : one(proposal.aihr) ? 'An AIHR outcome has been recorded.' : one(proposal.en_banc) ? 'An en banc decision has been recorded.' : detail && (detail.technical_started_at || detail.status !== 'PENDING_ASSIGNMENT' || detail.reviews?.length || detail.revisions?.length || detail.history?.some((h) => h.status !== 'PENDING_ASSIGNMENT')) ? 'Technical-review activity exists.' : null,
    proponentId: proposal.proponent_id,
    code: `CP-${submitted ? localDate(submitted).slice(0, 4) : 'WMSU'}-${proposal.id.slice(0, 8).toUpperCase()}`,
    title: proposal.title,
    callId: proposal.call_id,
    callTitle: one(proposal.call)?.title || 'Call for Proposals',
    leadInvestigator: name(person) || 'Unknown proponent',
    leadInvestigatorEmail: person?.email || '',
    college: person?.college_department || department,
    department,
    submittedAt: submitted ? localDate(submitted) : '',
    submittedTime: submitted ? localTime(submitted) : '',
    submittedTimestamp: submitted || null,
    screeningStatus: screening?.decision === 'PASS' ? 'passed' : screening?.decision === 'FAIL' ? 'failed' : 'pending',
    budgetRequested: Number(proposal.proposed_budget || 0),
    researchAgendas: researchAgendaList(proposal),
    thematicArea: researchAgendaList(proposal).join('; ') || 'Not provided',
    durationMonths: 0,
    executiveSummary: '',
    objectives: [],
    expectedOutputs: {},
    methodologySummary: '',
    criteriaChecklist: {
      eligibleProponent: person?.is_eligible_to_submit === true,
      withinBudgetCap: false,
      alignedPriority: false,
      requiredFormsAttached: Boolean(proposal.concept_paper_file_url && proposal.endorsement_file_url),
    },
    attachments: [
      attachment(proposal.concept_paper_file_url, 'concept_proposal', 'Concept Proposal'),
      { ...attachment(proposal.endorsement_file_url, 'endorsement_pdf', 'Endorsement Form'), label: 'Endorsement form' },
      attachment(proposal.college_memo_file_url, 'college_memo', 'College endorsement memo'),
    ].filter(Boolean),
    screeningRemarks: screening?.rejection_reason || '',
    reviewDetails: screening?.review_details || null,
    detailedProposal: detail && !isPlaceholderUrl(detail.detailed_file_url, process.env.SUPABASE_URL) ? { fileUrl: detail.detailed_file_url, submittedAt: detail.submitted_at } : null,
    failureReasons: screening?.decision === 'FAIL' && screening.rejection_reason ? [screening.rejection_reason] : [],
    screenedBy: name(one(screening?.reviewer)) || undefined,
    screenedById: screening?.reviewed_by || undefined,
    screenedAt: screening?.reviewed_at ? localDate(screening.reviewed_at) : undefined,
    screenedTimestamp: screening?.reviewed_at || null,
  };
};

const selection = `
  id,call_id,proponent_id,title,research_agenda,research_agendas,custom_research_agenda,proposed_budget,
  submitted_at,concept_paper_file_url,endorsement_file_url,college_memo_file_url,
  detail:detailed_proposals(detailed_file_url,submitted_at,status,technical_started_at,reviews:technical_reviews(id),revisions:proposal_revisions(id),history:detailed_proposal_status_history(status)),
  attendance:aihr_presentations(concept_proposal_id), aihr:aihr_results(id), en_banc:en_banc_decisions(id),
  call:call_for_proposals(title),
  proponent:users!concept_proposals_proponent_id_fkey(
    first_name,middle_name,last_name,suffix,email,college_department,is_eligible_to_submit,
    departments:department_id(name)
  ),
  screening:preliminary_screenings(
    decision,rejection_reason,reviewed_at,reviewed_by,review_details,
    reviewer:users!preliminary_screenings_reviewed_by_fkey(first_name,middle_name,last_name,suffix)
  )
`;

const fetchScreeningProposals = async (db, id, filters) => {
  if (id) {
    const { data, error } = await db.from('concept_proposals').select(selection).eq('id', id).maybeSingle();
    if (error) throw error;
    return data ? formatScreeningProposal(data) : null;
  }
  const proposals = [];
  for (let offset = 0; ; offset += 200) {
    const { data, error } = await db.from('concept_proposals').select(selection)
      .order('submitted_at', { ascending: false, nullsFirst: false }).order('id', { ascending: false }).range(offset, offset + 199);
    if (error) throw error;
    proposals.push(...(data || []).map(formatScreeningProposal));
    if (!data || data.length < 200) return filterScreeningProposals(proposals, filters);
  }
};

module.exports = { fetchScreeningProposals, formatScreeningProposal };
