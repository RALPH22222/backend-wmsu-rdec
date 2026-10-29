const { loadProposalGraph, invitationLetterIdFor, fullName } = require('./pipelineQueries');
const { CODES, renderLetter } = require('./letterTemplates');
const { manilaDate } = require('./actionSheetDocx');
const fail = (status, message) => Object.assign(new Error(message), { status });

async function issueExternalInvitation(db, { proposalId, reviewId, actorId }) {
  const row = await loadProposalGraph(db, proposalId);
  const external = Array.isArray(row?.external) ? row.external[0] : row?.external;
  const review = row?.reviews?.find((item) => item.id === reviewId);
  if (!external?.cleared_at || !review) throw fail(404, 'Assigned external proposal not found.');
  const existing = invitationLetterIdFor(row, reviewId);
  if (existing) return { letterId: existing };
  if (!['PENDING_ASSIGNMENT', 'UNDER_REVIEW'].includes(row.status)) throw fail(409, 'Invitation issuance is closed for this proposal.');
  const recipient = Array.isArray(review.evaluator) ? review.evaluator[0] : review.evaluator;
  const letterDate = manilaDate();
  const { data, error } = await db.from('official_letters').insert({
    // One portal invitation per real review seat, including concurrent retries.
    id: reviewId,
    external_funding_request_id: row.external_funding_request_id,
    recipient_id: review.evaluator_id, template_code: CODES.invitation, letter_date: letterDate, issued_by: actorId,
    template_variables: { title: external.title, recipientName: fullName(recipient), reviewIds: [reviewId] },
    rendered_html: renderLetter({ templateCode: CODES.invitation, title: external.title, recipient, letterDate, omitUnrecordedSignatories: true }),
  }).select('id').single();
  if (error?.code === '23505') {
    const current = await loadProposalGraph(db, proposalId);
    const letterId = invitationLetterIdFor(current, reviewId);
    if (letterId) return { letterId };
  }
  if (error) throw fail(503, 'The invitation could not be issued. Retry.');
  return { letterId: data.id };
}
module.exports = { issueExternalInvitation };
