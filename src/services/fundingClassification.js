const rules = require('./pipelineRules');

const ASSESSMENT_FORMS = Object.freeze({
  INSTITUTIONAL: { key: 'proposal-assessment-institutional.docx', label: '7 Proposal Assessment Form_Institutional.docx' },
  OUTSOURCE: { key: 'proposal-assessment-outsource.docx', label: '8 Proposal Assessment Form_Outsource.docx' },
});
const fail = (status, message) => Object.assign(new Error(message), { status });
const assessmentFormFor = (classification) => typeof classification === 'string' && Object.hasOwn(ASSESSMENT_FORMS, classification) ? ASSESSMENT_FORMS[classification] : null;

const canSetFundingClassification = (row) => !rules.isClosed(row.status) && (row.concept_proposal_id
  ? !row.funding_classification
  : (!row.funding_classification || !(row.reviews || []).length));

const saveFundingClassification = async (db, proposalId, classification) => {
  const queries = require('./pipelineQueries');
  if (!assessmentFormFor(classification)) throw fail(400, 'Choose INSTITUTIONAL or OUTSOURCE funding classification.');
  const row = await queries.loadProposalGraph(db, proposalId);
  if (!row) throw fail(404, 'Detailed proposal not found.');
  if (rules.isClosed(row.status)) throw fail(409, 'Funding classification is locked once technical review is closed.');
  if (row.funding_classification === classification) return queries.toRpduProposal(row);
  if (row.concept_proposal_id && row.funding_classification) throw fail(409, 'Funding classification is locked after the AIHR routing decision.');
  if (!canSetFundingClassification(row)) throw fail(409, 'Funding classification cannot change after evaluators are assigned.');
  let update = db.from('detailed_proposals').update({ funding_classification: classification, updated_at: new Date().toISOString() })
    .eq('id', row.id).eq('status', row.status);
  update = row.funding_classification == null ? update.is('funding_classification', null) : update.eq('funding_classification', row.funding_classification);
  const { data, error } = await update.select('id');
  if (error) {
    if (error.code === '23514' || error.code === '40001') throw fail(409, 'The proposal or its assignments changed. Refresh before setting funding classification.');
    throw fail(503, 'Unable to save funding classification. Try again later.');
  }
  if (!data?.length) throw fail(409, 'The proposal changed. Refresh before setting funding classification.');
  return queries.toRpduProposal(await queries.loadProposalGraph(db, row.id));
};

module.exports = { assessmentFormFor, canSetFundingClassification, saveFundingClassification };
