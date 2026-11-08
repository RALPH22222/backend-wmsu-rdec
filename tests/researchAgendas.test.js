const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseResearchAgendas, researchAgendaList } = require('../src/services/researchAgendas');
const { formatScreeningProposal } = require('../src/services/screeningProposals');
const { toAihrConcept } = require('../src/services/aihrQueries');

test('agenda lists normalize whitespace and duplicates and preserve legacy descriptive names', () => {
  assert.deepEqual(parseResearchAgendas([' Health ', 'Education', 'Health']), ['Health', 'Education']);
  assert.deepEqual(parseResearchAgendas(undefined, 'Health studies'), ['Health studies']);
  assert.deepEqual(researchAgendaList({ research_agenda: 'HEALTH', custom_research_agenda: 'Health studies' }), ['Health studies']);
});

test('screening and AIHR display every saved agenda, with legacy fallback', () => {
  const base = { id: 'proposal', title: 'Study', research_agenda: 'HEALTH', custom_research_agenda: 'Health studies', research_agendas: ['Health studies', 'Education'] };
  const screening = formatScreeningProposal(base);
  assert.deepEqual(screening.researchAgendas, base.research_agendas);
  assert.equal(screening.thematicArea, 'Health studies; Education');
  assert.equal(toAihrConcept(base).researchAgenda, screening.thematicArea);
  assert.equal(formatScreeningProposal({ ...base, research_agendas: null }).thematicArea, 'Health studies');
});
