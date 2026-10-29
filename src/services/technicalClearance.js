// Shared by the Letter Desk (certificate preview and issue) and the proposal tracker;
// RPDU Head approval is confirmed separately.
//
// Mirrors the Technical Review Gateway rule (pipelineRules.canForwardToReo): the
// Certificate of Technical Review is issued only once all three seats recommend
// Approval. `revision` is the latest proposal_revisions row, or null when the
// proposal was approved in round 1 without any revision.
const hasFile = (value) => Boolean(value?.trim());

const clearanceProblem = (detail, reviews, revision) => {
  if (!detail?.detailed_file_url) return 'A detailed proposal is required.';
  const seats = Array.isArray(reviews) ? reviews : [];
  if (seats.length !== 3 || new Set(seats.map((review) => review.evaluator_id)).size !== 3) {
    return 'All three distinct evaluators must submit their assessments and action sheets.';
  }
  if (seats.some((review) => !hasFile(review.assessment_file_url) || !hasFile(review.action_sheet_url))) {
    return 'All three distinct evaluators must submit their assessments and action sheets.';
  }
  if (seats.some((review) => review.status !== 'APPROVED')) {
    return 'All three evaluators must recommend Approval before the certificate can be issued.';
  }
  if (revision && (!hasFile(revision.revised_file_url) || !hasFile(revision.revision_history_file_url))) {
    return 'The latest revised proposal and revision history are required.';
  }
  return null;
};

module.exports = { clearanceProblem };
