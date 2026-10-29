const { test } = require('node:test');
const assert = require('node:assert/strict');

test('an external applicant can follow a received packet after calls close without inventing a call', async () => {
  const { getPortalAccess } = require('../src/utils/portalAccess');
  const rows = { users: { role: 'PROPONENT', is_eligible_to_submit: false }, call_for_proposals: [], concept_proposals: [], external_funding_requests: [{ id: 'received-packet' }] };
  const db = { from(table) {
    const result = () => ({ data: rows[table] });
    const q = { select: () => q, eq: () => q, in: () => q, limit: () => q, maybeSingle: async () => result(), then: (resolve) => Promise.resolve(result()).then(resolve) }; return q;
  } };
  assert.deepEqual(await getPortalAccess(db, 'owner'), { allowed: true, role: 'PROPONENT', accessibleCallIds: [], submissionCallId: null });
  rows.external_funding_requests = [];
  assert.equal((await getPortalAccess(db, 'owner')).allowed, false);
});

test('external technical invitation reuses one letter for concurrent retries and requires a cleared assigned packet', async (t) => {
  const queries = require('../src/services/pipelineQueries');
  const reviewId = '00000000-0000-4000-8000-000000000001';
  const row = { id: 'proposal', external_funding_request_id: 'packet', status: 'PENDING_ASSIGNMENT', external: { cleared_at: '2026-10-29T00:00:00Z', title: 'Recorded external proposal', letters: [] }, reviews: [{ id: reviewId, evaluator_id: 'evaluator', evaluator: { first_name: 'Evaluator' } }] };
  t.mock.method(queries, 'loadProposalGraph', async () => row);
  const { issueExternalInvitation } = require('../src/services/externalReviewInvitation');
  let inserted = 0;
  const db = { from(table) {
    assert.equal(table, 'official_letters'); let payload;
    const q = { insert: (value) => { payload = value; return q; }, select: () => q, single: async () => {
      await new Promise((resolve) => setImmediate(resolve));
      if (inserted) return { error: { code: '23505' } };
      inserted++;
      assert.equal(payload.id, reviewId); assert.equal(payload.external_funding_request_id, 'packet');
      assert.equal(payload.concept_proposal_id, undefined);
      assert.doesNotMatch(payload.rendered_html, /John Alvarez|Roberto M. Bernardo/);
      row.external.letters.push({ id: reviewId, template_code: payload.template_code, reviewIds: [reviewId] });
      return { data: { id: reviewId } };
    } }; return q;
  } };
  const input = { proposalId: row.id, reviewId, actorId: 'staff' };
  const results = await Promise.all([issueExternalInvitation(db, input), issueExternalInvitation(db, input)]);
  assert.deepEqual(results, [{ letterId: reviewId }, { letterId: reviewId }]); assert.equal(inserted, 1);
  row.external.cleared_at = null;
  await assert.rejects(issueExternalInvitation(db, input), { status: 404 });
});
