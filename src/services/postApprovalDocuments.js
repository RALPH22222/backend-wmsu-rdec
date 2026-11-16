// Queries and actions for the proponent's post-approval documents (table post_approval_documents). Rules live in postApprovalRules.js.
const rules = require('./postApprovalRules');
const queries = require('./pipelineQueries');
const { storeProposalFile, removeStoredFiles } = require('./pipelineStorage');

const fail = (status, message) => Object.assign(new Error(message), { status });
const COLUMNS = 'id, detailed_proposal_id, kind, version, file_url, uploaded_at, status, checked_at, check_note';

const loadOwned = async (db, proposalId, userId) => {
  const proposal = await queries.loadProposalGraph(db, proposalId);
  if (!proposal || proposal.proponent_id !== userId) throw fail(404, 'Detailed proposal not found.');
  return proposal;
};

const listRows = async (db, proposalId) => {
  const { data, error } = await db.from('post_approval_documents').select(COLUMNS).eq('detailed_proposal_id', proposalId).order('version', { ascending: false });
  if (error) throw fail(503, `Unable to read the post-approval documents: ${error.message}`);
  return data || [];
};

/** The GET payload. Throws 404 when the proposal is not the caller's. */
const getForProponent = async (db, { proposalId, userId }) => {
  const proposal = await loadOwned(db, proposalId, userId);
  return rules.toProponentDocuments({ proposalStatus: proposal.status, rows: await listRows(db, proposal.id) });
};

/** Stores each attached file as a new version. The gates run for every kind before anything is stored; a concurrent upload surfaces as 409. */
const upload = async (db, { proposalId, userId, files }) => {
  const proposal = await loadOwned(db, proposalId, userId);
  const kinds = rules.kindsInRequest(files);
  if (kinds.length === 0) throw fail(400, 'Attach the Action Sheet, the Work Plan, or both.');
  const existing = await listRows(db, proposal.id);
  for (const kind of kinds) {
    const gate = rules.canUploadKind({ proposalStatus: proposal.status, current: rules.currentOf(existing, kind) });
    if (!gate.ok) throw fail(409, gate.reason);
  }
  const stored = [];
  try {
    for (const kind of kinds) {
      const version = rules.nextVersion(existing, kind);
      const slug = kind.toLowerCase().replace('_', '-');
      const item = { fileUrl: await storeProposalFile(db, proposal.id, `post-approval-${slug}-v${version}`, files[rules.FIELD_FOR_KIND[kind]][0]), saved: false };
      stored.push(item);
      const { error } = await db.from('post_approval_documents').insert({ detailed_proposal_id: proposal.id, kind, version, file_url: item.fileUrl, uploaded_by: userId });
      if (error) {
        if (error.code === '23505') throw fail(409, 'Another upload just happened for this document. Refresh and retry.');
        throw fail(503, `Unable to save the ${rules.LABEL[kind]}: ${error.message}`);
      }
      item.saved = true;
      const { error: historyError } = await db.from('detailed_proposal_status_history').insert({
        detailed_proposal_id: proposal.id, status: proposal.status, round: proposal.current_round,
        note: `Post-approval ${rules.LABEL[kind]} uploaded (version ${version})`, changed_by: userId,
      });
      if (historyError) console.error('Post-approval history note failed:', historyError.message);
    }
  } catch (error) {
    await removeStoredFiles(db, stored.filter((item) => !item.saved).map((item) => item.fileUrl));
    throw error;
  }
  return getForProponent(db, { proposalId: proposal.id, userId });
};

module.exports = { getForProponent, upload, loadOwned };
