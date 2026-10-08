// Shared by the queue and issuance; RPDU Head approval is confirmed separately.
const clearanceProblem = (detail, reviews, revision) => {
  if (!detail?.detailed_file_url) return 'A detailed proposal is required.';
  if (reviews.length !== 3 || new Set(reviews.map((review) => review.evaluator_id)).size !== 3
    || reviews.some((review) => !['APPROVED', 'REVISION_REQUESTED'].includes(review.status) || !review.assessment_file_url?.trim() || !review.action_sheet_url?.trim())) {
    return 'All three distinct evaluators must submit their assessments and action sheets.';
  }
  if (!revision?.revised_file_url?.trim() || !revision.revision_history_file_url?.trim()) {
    return 'The latest revised proposal and revision history are required.';
  }
  return null;
};

module.exports = { clearanceProblem };
