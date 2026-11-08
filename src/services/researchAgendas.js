const parseResearchAgendas = (value, legacyValue) => {
  let agendas = value === undefined ? [legacyValue] : value;
  if (typeof agendas === 'string') {
    try { agendas = JSON.parse(agendas); }
    catch { throw new Error('Research agendas must be a list of agenda names.'); }
  }
  if (!Array.isArray(agendas) || !agendas.length || agendas.some((agenda) =>
    typeof agenda !== 'string' || !agenda.trim() || agenda.trim().length > 255)) {
    throw new Error('Select at least one research agenda. Each agenda must be a name of up to 255 characters.');
  }
  return [...new Set(agendas.map((agenda) => agenda.trim()))];
};

const researchAgendaList = (proposal) => {
  if (proposal?.research_agendas?.length) return proposal.research_agendas;
  const legacy = proposal?.custom_research_agenda || proposal?.research_agenda;
  return legacy ? [legacy] : [];
};

module.exports = { parseResearchAgendas, researchAgendaList };
