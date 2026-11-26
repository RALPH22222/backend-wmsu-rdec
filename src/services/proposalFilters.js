const { localDate } = require('../utils/callWindow');
const { researchAgendaList } = require('./researchAgendas');

const one = (value) => (Array.isArray(value) ? value[0] : value) || null;
const text = (value) => (Array.isArray(value) ? text(value[0]) : typeof value === 'string' ? value.trim() : '');
const facet = (value) => {
  const normalized = text(value);
  return normalized.toLowerCase() === 'all' ? '' : normalized;
};
const norm = (value) => String(value || '').trim().toLowerCase();
const hasAgenda = (agendas, target) => (Array.isArray(agendas) ? agendas : []).some((item) => norm(item) === target);
const matchesQuery = (values, needle) => values.some((value) => norm(value).includes(needle));

const parseProposalFilters = (query = {}) => ({
  q: text(query?.q ?? query?.search),
  status: facet(query?.status),
  agenda: facet(query?.agenda),
  college: facet(query?.college),
  callId: facet(query?.call_id ?? query?.callId ?? query?.call_for_proposal_id),
});

const conceptCodeOf = (row) => {
  const submitted = row?.submitted_at;
  const year = submitted && Number.isFinite(Date.parse(submitted)) ? localDate(submitted).slice(0, 4) : 'WMSU';
  return `CP-${year}-${String(row?.id || '').slice(0, 8).toUpperCase()}`;
};

const conceptScreeningStatusOf = (row) => {
  const decision = String(one(row?.preliminary_screenings)?.decision || '').toUpperCase();
  if (decision === 'PASS') return 'passed';
  if (decision === 'FAIL') return 'failed';
  return 'pending';
};

const filterScreeningProposals = (proposals, filters) => {
  const list = Array.isArray(proposals) ? proposals : [];
  const f = parseProposalFilters(filters);
  const q = norm(f.q);
  const status = norm(f.status);
  const agenda = norm(f.agenda);
  const college = norm(f.college);
  const callId = f.callId;
  if (!q && !status && !agenda && !college && !callId) return list;

  return list.filter((proposal) => {
    if (callId && String(proposal?.callId || '') !== callId) return false;
    if (status && norm(proposal?.screeningStatus) !== status) return false;
    if (agenda && !hasAgenda(proposal?.researchAgendas, agenda)) return false;
    if (college && norm(proposal?.college) !== college && norm(proposal?.department) !== college) return false;
    if (q && !matchesQuery([
      proposal?.title,
      proposal?.code,
      proposal?.leadInvestigator,
      proposal?.college,
      proposal?.department,
      proposal?.callTitle,
      ...(Array.isArray(proposal?.researchAgendas) ? proposal.researchAgendas : []),
    ], q)) return false;
    return true;
  });
};

const filterProponentConceptProposals = (rows, filters) => {
  const list = Array.isArray(rows) ? rows : [];
  const f = parseProposalFilters(filters);
  const q = norm(f.q);
  const status = norm(f.status);
  const agenda = norm(f.agenda);
  const callId = f.callId;
  if (!q && !status && !agenda && !callId) return list;

  return list.filter((row) => {
    if (callId && String(row?.call_id || '') !== callId) return false;
    if (status && conceptScreeningStatusOf(row) !== status) return false;
    const agendas = researchAgendaList(row);
    if (agenda && !hasAgenda(agendas, agenda)) return false;
    if (q && !matchesQuery([
      row?.title,
      conceptCodeOf(row),
      one(row?.call)?.title,
      ...agendas,
    ], q)) return false;
    return true;
  });
};

const filterPipelineProposals = (proposals, filters) => {
  const list = Array.isArray(proposals) ? proposals : [];
  const f = parseProposalFilters(filters);
  const q = norm(f.q);
  const status = norm(f.status);
  const agenda = norm(f.agenda);
  if (!q && !status && !agenda) return list;

  return list.filter((proposal) => {
    if (status) {
      if (norm(proposal?.status) !== status) return false;
      if (status === 'pending_assignment' && proposal?.technicalReviewReady !== true) return false;
    }
    if (agenda && !hasAgenda(proposal?.researchAgendas, agenda)) return false;
    if (q && !matchesQuery([
      proposal?.title,
      proposal?.code,
      proposal?.proponent?.name,
      proposal?.proponent?.department,
      ...(Array.isArray(proposal?.researchAgendas) ? proposal.researchAgendas : []),
    ], q)) return false;
    return true;
  });
};

module.exports = {
  parseProposalFilters,
  filterScreeningProposals,
  filterProponentConceptProposals,
  filterPipelineProposals,
};
