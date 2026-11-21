const { getCallWindow } = require('./callWindow');
const { isTemporaryEvaluatorClosed, evaluatorClosedMessage } = require('../services/temporaryEvaluators');

// call_id is the existing database foreign key for the Call for Proposal window.
const getPortalAccess = async (client, userId) => {
  const { data: profile, error: profileError } = await client.from('users')
    .select('role, is_eligible_to_submit, is_temporary_evaluator, evaluator_closes_at, evaluator_reopened_at').eq('id', userId).maybeSingle();
  if (profileError) throw profileError;
  if (!profile) return { allowed: false, role: null, accessibleCallIds: [], submissionCallId: null };
  if (profile.role === 'EVALUATOR' && isTemporaryEvaluatorClosed(profile)) {
    return { allowed: false, role: 'EVALUATOR', reason: evaluatorClosedMessage(profile), accessibleCallIds: [], submissionCallId: null };
  }
  if (['ADMIN', 'RPDU', 'EVALUATOR'].includes(profile.role)) {
    return { allowed: true, role: profile.role, accessibleCallIds: [], submissionCallId: null };
  }
  if (profile.role !== 'PROPONENT') {
    return { allowed: false, role: profile.role, accessibleCallIds: [], submissionCallId: null };
  }

  const [callsResult, proposalsResult, externalResult] = await Promise.all([
    client.from('call_for_proposals').select('id, status, start_date, end_date').in('status', ['OPEN', 'CLOSED']),
    client.from('concept_proposals').select('call_id').eq('proponent_id', userId),
    client.from('external_funding_requests').select('id').eq('proponent_id', userId).limit(1),
  ]);
  if (callsResult.error) throw callsResult.error;
  if (externalResult.error) throw externalResult.error;
  if (proposalsResult.error) throw proposalsResult.error;
  const submittedCallIds = new Set((proposalsResult.data || []).map((proposal) => proposal.call_id));
  const calls = callsResult.data || [];
  const now = Date.now();
  const submissionCallId = profile.is_eligible_to_submit === true
    ? calls.find((call) => getCallWindow(call, now).status === 'OPEN')?.id || null
    : null;
  const accessibleCallIds = [...new Set([...submittedCallIds, ...(submissionCallId ? [submissionCallId] : [])])];
  return {
    allowed: accessibleCallIds.length > 0 || Boolean(externalResult.data?.length), role: profile.role, accessibleCallIds, submissionCallId,
  };
};

module.exports = { getPortalAccess };
