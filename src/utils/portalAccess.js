const { getCallWindow } = require('./callWindow');

const SUBMISSION_LOCK_MESSAGE = 'New concept proposal submissions are locked because your account has a failed preliminary screening record. You can still view your submissions and screening feedback.';

const hasFailedScreening = async (client, userId) => {
  const { data, error } = await client.from('concept_proposals')
    .select('id, screening:preliminary_screenings!inner(decision)')
    .eq('proponent_id', userId).eq('screening.decision', 'FAIL').limit(1);
  if (error) throw error;
  return Boolean(data?.length);
};

// call_id is the existing database foreign key for the Call for Proposal window.
const getPortalAccess = async (client, userId) => {
  const { data: profile, error: profileError } = await client.from('users')
    .select('role, is_eligible_to_submit').eq('id', userId).maybeSingle();
  if (profileError) throw profileError;
  if (!profile) return { allowed: false, role: null, accessibleCallIds: [], submissionCallId: null };
  if (['ADMIN', 'RPDU', 'EVALUATOR'].includes(profile.role)) {
    return { allowed: true, role: profile.role, accessibleCallIds: [], submissionCallId: null };
  }
  if (profile.role !== 'PROPONENT') {
    return { allowed: false, role: profile.role, accessibleCallIds: [], submissionCallId: null };
  }

  const [callsResult, proposalsResult, submissionLocked] = await Promise.all([
    client.from('call_for_proposals').select('id, status, start_date, end_date').in('status', ['OPEN', 'CLOSED']),
    client.from('concept_proposals').select('call_id').eq('proponent_id', userId),
    hasFailedScreening(client, userId),
  ]);
  if (callsResult.error) throw callsResult.error;
  if (proposalsResult.error) throw proposalsResult.error;
  const submittedCallIds = new Set((proposalsResult.data || []).map((proposal) => proposal.call_id));
  const calls = callsResult.data || [];
  const now = Date.now();
  const submissionCallId = profile.is_eligible_to_submit === true && !submissionLocked
    ? calls.find((call) => getCallWindow(call, now).status === 'OPEN')?.id || null
    : null;
  const accessibleCallIds = calls.filter((call) => call.id === submissionCallId || submittedCallIds.has(call.id))
    .map((call) => call.id);
  return {
    allowed: accessibleCallIds.length > 0, role: profile.role, accessibleCallIds, submissionCallId,
    submissionLocked, submissionLockReason: submissionLocked ? SUBMISSION_LOCK_MESSAGE : null,
  };
};

module.exports = { getPortalAccess, hasFailedScreening, SUBMISSION_LOCK_MESSAGE };
