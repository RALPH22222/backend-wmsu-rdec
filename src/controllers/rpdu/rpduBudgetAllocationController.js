const supabase = require('../../config/supabase');
const { resolveCeiling, canReopenBudget, projectDurationLabel } = require('../../services/budgetRules');
const { blindCodeFor } = require('../../services/pipelineRules');
const { fullName } = require('../../services/pipelineQueries');

const SIGNED_URL_TTL_SECONDS = 60 * 60 * 24 * 365 * 5; // 5 years

/**
 * Convert any legacy /storage/v1/object/public/proposals/... URL into a valid signed URL
 * because the 'proposals' bucket in Supabase is private (public: false).
 */
const ensureSignedBudgetPdfUrl = async (db, rawUrl, allocationId = null) => {
  if (!rawUrl || typeof rawUrl !== 'string' || rawUrl.includes('placeholder.wmsu.edu.ph')) {
    return rawUrl || null;
  }
  const publicPrefix = '/storage/v1/object/public/proposals/';
  const idx = rawUrl.indexOf(publicPrefix);
  if (idx === -1) {
    return rawUrl;
  }
  const objectPath = decodeURIComponent(rawUrl.slice(idx + publicPrefix.length).split('?')[0]);
  try {
    const { data, error } = await db.storage
      .from('proposals')
      .createSignedUrl(objectPath, SIGNED_URL_TTL_SECONDS);
    if (!error && data?.signedUrl) {
      if (allocationId) {
        await db
          .from('budget_allocations')
          .update({ budget_pdf_url: data.signedUrl })
          .eq('id', allocationId);
      }
      return data.signedUrl;
    }
  } catch (err) {
    console.warn('Could not sign legacy public budget PDF URL:', err.message);
  }
  return rawUrl;
};

/**
 * GET /api/rpdu/budget-allocations
 * List all submitted budget allocations with proponent and proposal details
 */
const fetchEnrichedAllocations = async (db, targetAllocationId = null) => {
  let query = db.from('budget_allocations').select('*');
  if (targetAllocationId) {
    query = query.eq('id', targetAllocationId);
  } else {
    query = query.order('created_at', { ascending: false });
  }

  const { data: allocations, error: allocErr } = await query;
  if (allocErr) {
    throw allocErr;
  }

  if (!allocations || allocations.length === 0) {
    return [];
  }

    const detailedIds = [...new Set(allocations.map((a) => a.detailed_proposal_id).filter(Boolean))];

    // 2. Fetch detailed proposals and joined concept proposals
    let detailedMap = {};
    let proponentIds = [];

    if (detailedIds.length > 0) {
      const { data: dps } = await db
        .from('detailed_proposals')
        .select('*, concept_proposals(*)')
        .in('id', detailedIds);

      if (dps) {
        for (const dp of dps) {
          detailedMap[dp.id] = dp;
          if (dp.proponent_id) proponentIds.push(dp.proponent_id);
          if (dp.concept_proposals?.proponent_id) proponentIds.push(dp.concept_proposals.proponent_id);
        }
      }
    }

    // 3. Fetch proponent profiles
    proponentIds = [...new Set(proponentIds.filter(Boolean))];
    let usersMap = {};

    if (proponentIds.length > 0) {
      const { data: users } = await db
        .from('users')
        .select('id, first_name, last_name, email, departments(name)')
        .in('id', proponentIds);

      if (users) {
        for (const u of users) {
          usersMap[u.id] = u;
        }
      }
    }

    // 4. Fetch line items for all allocations
    const allocationIds = allocations.map((a) => a.id);
    const { data: allLineItems = [] } = await db
      .from('budget_line_items')
      .select('*')
      .in('budget_allocation_id', allocationIds);

    const lineItemsByAlloc = {};
    for (const item of allLineItems) {
      if (!lineItemsByAlloc[item.budget_allocation_id]) {
        lineItemsByAlloc[item.budget_allocation_id] = [];
      }
      lineItemsByAlloc[item.budget_allocation_id].push(item);
    }

    // 4b. Fetch AIHR and En Banc deliberation records for linked concept proposals (Step 4.4 & Step 5.0 -> Step 8.2 Sync)
    const conceptIds = [
      ...new Set(
        Object.values(detailedMap)
          .map((dp) => dp?.concept_proposal_id || dp?.concept_proposals?.id)
          .filter(Boolean)
      ),
    ];
    const aihrByConcept = {};
    const enBancByConcept = {};

    if (conceptIds.length > 0) {
      const [{ data: aihrRows = [] }, { data: enBancRows = [] }] = await Promise.all([
        db.from('aihr_results').select('*').in('concept_proposal_id', conceptIds),
        db.from('en_banc_decisions').select('*').in('concept_proposal_id', conceptIds),
      ]);
      for (const row of aihrRows || []) {
        aihrByConcept[row.concept_proposal_id] = row;
      }
      for (const row of enBancRows || []) {
        enBancByConcept[row.concept_proposal_id] = row;
      }
    }

    // 5. Build enriched response array
    const enriched = await Promise.all(allocations.map(async (alloc) => {
      const dp = detailedMap[alloc.detailed_proposal_id] || null;
      const cp = dp?.concept_proposals || null;
      const propId = dp?.proponent_id || cp?.proponent_id;
      const user = propId ? usersMap[propId] : null;
      const aihr = cp?.id ? aihrByConcept[cp.id] || null : null;
      const enBanc = cp?.id ? enBancByConcept[cp.id] || null : null;

      const items = lineItemsByAlloc[alloc.id] || [];
      let metadata = null;
      let review = null;
      const reconstructedLibItems = [];

      for (const item of items) {
        try {
          const parsed = JSON.parse(item.description);
          if (parsed.type === 'METADATA') {
            metadata = {
              projectDuration: parsed.projectDuration || '1 Year',
              studyLeader: parsed.studyLeader || '',
              coResearchers: Array.isArray(parsed.coResearchers) ? parsed.coResearchers : [],
              projectStaff: Array.isArray(parsed.projectStaff)
                ? parsed.projectStaff
                : (typeof parsed.projectStaff === 'string' && parsed.projectStaff.trim() ? [parsed.projectStaff.trim()] : []),
              compensationType: parsed.compensationType || 'Honoraria',
              implementingDepartment: parsed.implementingDepartment || '',
              title: parsed.title || '',
            };
          } else if (parsed.type === 'REVIEW') {
            review = {
              status: parsed.status || (alloc.is_approved ? 'APPROVED' : 'PENDING'),
              remarks: parsed.remarks || '',
              reviewedAt: parsed.reviewedAt || null,
              reviewerName: parsed.reviewerName || 'RPDU Officer',
              signedLibVerifiedAmount:
                parsed.signedLibVerifiedAmount !== undefined && parsed.signedLibVerifiedAmount !== null
                  ? Number(parsed.signedLibVerifiedAmount)
                  : null,
              enBancApprovedAmount:
                parsed.enBancApprovedAmount !== undefined && parsed.enBancApprovedAmount !== null
                  ? Number(parsed.enBancApprovedAmount)
                  : null,
              routedForPresidentSignature: Boolean(parsed.routedForPresidentSignature),
              routedAt: parsed.routedAt || parsed.reviewedAt || null,
            };
          } else {
            reconstructedLibItems.push({
              id: parsed.id || item.id,
              classType: parsed.classType || (item.category === 'PERSONNEL' ? 'PS' : item.category === 'EQUIPMENT' ? 'EO' : 'MOOE'),
              description: parsed.description || item.description,
              year1: Number(parsed.year1) || 0,
              year2: Number(parsed.year2) || 0,
              total: Number(parsed.total) || Number(item.amount) || 0,
              ...(parsed.year1Frequency !== undefined ? { year1Frequency: Number(parsed.year1Frequency) } : {}),
              ...(parsed.year2Frequency !== undefined ? { year2Frequency: Number(parsed.year2Frequency) } : {}),
              isStandard: Boolean(parsed.isStandard),
            });
          }
        } catch {
          reconstructedLibItems.push({
            id: item.id,
            classType: item.category === 'PERSONNEL' ? 'PS' : item.category === 'EQUIPMENT' ? 'EO' : 'MOOE',
            description: item.description,
            year1: Number(item.amount) || 0,
            year2: 0,
            total: Number(item.amount) || 0,
            isStandard: false,
          });
        }
      }

      const resolvedPdfUrl = await ensureSignedBudgetPdfUrl(db, alloc.budget_pdf_url, alloc.id);

      // Determine authoritative 2-stage reviewStatus:
      // 1) 'PENDING'  -> Pending RPDU Review
      // 2) 'APPROVED' -> Accepted by RPDU (proponent may proceed to gather signatures in person)
      const isApprovedRecord = Boolean(
        alloc.is_approved || review?.status === 'APPROVED' || review?.status === 'SIGNED'
      );
      const reviewStatus = isApprovedRecord ? 'APPROVED' : review?.status === 'REOPENED' ? 'REOPENED' : 'PENDING';

      const proponentFullName = user
        ? `${user.first_name || ''} ${user.last_name || ''}`.trim()
        : metadata?.studyLeader || 'Research Proponent';

      const totalApprovedAmount = Number(alloc.total_approved_amount) || 0;
      const enBancApprovedAmount =
        review?.enBancApprovedAmount !== null && review?.enBancApprovedAmount !== undefined
          ? Number(review.enBancApprovedAmount)
          : Number(cp?.proposed_budget) > 0
          ? Number(cp.proposed_budget)
          : totalApprovedAmount;

      const enBancOutcome = enBanc?.outcome
        ? enBanc.outcome
        : aihr?.decision === 'PASS'
        ? 'AIHR_OUTRIGHT_PASS'
        : aihr?.decision || 'APPROVED_FOR_IMPLEMENTATION';

      const enBancDeliberatedOn = enBanc?.deliberated_on || aihr?.presented_on || cp?.updated_at || alloc.created_at;
      const budgetVariance = Number((totalApprovedAmount - enBancApprovedAmount).toFixed(2));
      const budgetSynced = totalApprovedAmount > 0 && budgetVariance <= 0.01;

      return {
        id: alloc.id,
        allocationId: alloc.id,
        detailedProposalId: alloc.detailed_proposal_id,
        conceptProposalId: cp?.id || null,
        proposalCode: cp?.code || (cp?.id ? `CP-2026-${cp.id.substring(0, 8).toUpperCase()}` : `PROP-${alloc.id.substring(0, 8).toUpperCase()}`),
        proposalTitle: cp?.title || metadata?.title || 'Institutional Research Proposal',
        // call_for_proposals has no per-project cap column yet, so the call contributes nothing.
        callBudgetCap: resolveCeiling({ proposedBudget: cp?.proposed_budget, callMax: null }),
        proponentId: propId,
        proponentName: proponentFullName,
        proponentEmail: user?.email || '',
        proponentDepartment: user?.departments?.name || metadata?.implementingDepartment || cp?.college || '',
        totalApprovedAmount,
        enBancApprovedAmount,
        enBancOutcome,
        enBancDeliberatedOn,
        enBancRemarks: enBanc?.remarks || aihr?.remarks || '',
        budgetVariance,
        budgetSynced,
        signedLibVerifiedAmount: review?.signedLibVerifiedAmount ?? (alloc.is_approved ? totalApprovedAmount : null),
        routedForPresidentSignature: Boolean(review?.routedForPresidentSignature || alloc.is_approved),
        routedAt: review?.routedAt || null,
        isApproved: Boolean(alloc.is_approved),
        reviewStatus,
        reviewRemarks: review?.remarks || '',
        reviewedAt: review?.reviewedAt || null,
        reviewerName: review?.reviewerName || null,
        budgetPdfUrl: resolvedPdfUrl || null,
        createdAt: alloc.created_at,
        updatedAt: alloc.updated_at || null,
        libItems: reconstructedLibItems,
        metadata: metadata || {
          projectDuration: '1 Year',
          studyLeader: proponentFullName,
          coResearchers: [],
          projectStaff: '',
          compensationType: 'Honoraria',
          implementingDepartment: user?.departments?.name || '',
          title: cp?.title || '',
        },
      };
    }));

    return enriched;
};

/**
 * GET /api/rpdu/budget-allocations
 * List all submitted budget allocations with proponent and proposal details
 */
const getBudgetAllocationsForRpdu = async (req, res) => {
  try {
    const db = supabase.admin || req.scopedSupabase || supabase;
    const data = await fetchEnrichedAllocations(db);
    return res.status(200).json({ success: true, data });
  } catch (err) {
    console.error('Unhandled error in getBudgetAllocationsForRpdu:', err);
    return res.status(500).json({ success: false, message: 'Internal server error', error: err.message });
  }
};

/**
 * GET /api/rpdu/budget-allocations/eligible
 * Cleared detailed proposals (a technical_clearances row, a concept proposal) that have no
 * budget_allocations row yet: the proposals RPDU still has to prepare a Line-Item Budget for.
 * Newest clearance first.
 */
const getEligibleBudgetProposals = async (req, res) => {
  try {
    const db = supabase.admin || req.scopedSupabase || supabase;
    const read = async (query) => {
      const { data, error } = await query;
      if (error) throw error;
      return data || [];
    };

    const clearances = await read(db.from('technical_clearances')
      .select('detailed_proposal_id, issued_at')
      .order('issued_at', { ascending: false }));
    const clearedIds = [...new Set(clearances.map((c) => c.detailed_proposal_id).filter(Boolean))];
    if (clearedIds.length === 0) return res.status(200).json({ success: true, data: [] });

    const [proposals, allocations] = await Promise.all([
      read(db.from('detailed_proposals').select('id, concept_proposal_id, proponent_id, submitted_at, duration_months').in('id', clearedIds)),
      read(db.from('budget_allocations').select('detailed_proposal_id').in('detailed_proposal_id', clearedIds)),
    ]);
    const allocated = new Set(allocations.map((a) => a.detailed_proposal_id));
    const byId = new Map(proposals.filter((d) => d.concept_proposal_id && !allocated.has(d.id)).map((d) => [d.id, d]));
    const pending = clearedIds.map((id) => byId.get(id)).filter(Boolean);
    if (pending.length === 0) return res.status(200).json({ success: true, data: [] });

    const [concepts, proponents] = await Promise.all([
      read(db.from('concept_proposals').select('id, title, proposed_budget').in('id', [...new Set(pending.map((d) => d.concept_proposal_id))])),
      read(db.from('users')
        .select('id, first_name, middle_name, last_name, suffix, college_department, departments:department_id(name)')
        .in('id', [...new Set(pending.map((d) => d.proponent_id).filter(Boolean))])),
    ]);
    const conceptOf = new Map(concepts.map((c) => [c.id, c]));
    const proponentOf = new Map(proponents.map((u) => [u.id, u]));

    const data = pending.map((dp) => {
      const concept = conceptOf.get(dp.concept_proposal_id) || {};
      const proponent = proponentOf.get(dp.proponent_id) || null;
      const dept = Array.isArray(proponent?.departments) ? proponent.departments[0] : proponent?.departments;
      const durationMonths = dp.duration_months === null || dp.duration_months === undefined ? null : Number(dp.duration_months);
      return {
        detailedProposalId: dp.id,
        code: blindCodeFor({ id: dp.id, submitted_at: dp.submitted_at }),
        title: concept.title || '',
        proponentName: fullName(proponent),
        department: dept?.name || proponent?.college_department || '',
        durationMonths,
        projectDuration: projectDurationLabel(durationMonths),
        ceiling: resolveCeiling({ proposedBudget: concept.proposed_budget, callMax: null }),
      };
    });
    return res.status(200).json({ success: true, data });
  } catch (err) {
    console.error('Unhandled error in getEligibleBudgetProposals:', err);
    return res.status(500).json({ success: false, message: 'Internal server error', error: err.message });
  }
};

/**
 * GET /api/rpdu/budget-allocations/:allocationId
 * Get a single budget allocation by its ID
 */
const getBudgetAllocationById = async (req, res) => {
  try {
    const { allocationId } = req.params;
    const db = supabase.admin || req.scopedSupabase || supabase;
    const data = await fetchEnrichedAllocations(db, allocationId);
    if (!data || data.length === 0) {
      return res.status(404).json({ success: false, message: 'Budget allocation not found.' });
    }
    return res.status(200).json({ success: true, data: data[0] });
  } catch (err) {
    console.error('Unhandled error in getBudgetAllocationById:', err);
    return res.status(500).json({ success: false, message: 'Internal server error', error: err.message });
  }
};

/**
 * POST /api/rpdu/budget-allocations/:allocationId/review
 * Approve or Reject a submitted budget allocation
 */
const reviewBudgetAllocation = async (req, res) => {
  try {
    const { allocationId } = req.params;
    const { decision, remarks, signedLibVerifiedAmount, enBancApprovedAmount } = req.body;

    if (!allocationId) {
      return res.status(400).json({ success: false, message: 'Allocation ID is required.' });
    }

    if (decision !== 'APPROVE' && decision !== 'REJECT') {
      return res.status(400).json({ success: false, message: 'Decision must be either APPROVE or REJECT.' });
    }

    const db = supabase.admin || req.scopedSupabase || supabase;
    const isApprove = decision === 'APPROVE';

    // 1. Verify allocation exists and fetch linked concept_proposals budget for Step 8.2 Final Budget Sync Validation
    const { data: alloc, error: getErr } = await db
      .from('budget_allocations')
      .select('id, detailed_proposal_id, total_approved_amount, budget_pdf_url')
      .eq('id', allocationId)
      .maybeSingle();

    if (getErr || !alloc) {
      return res.status(404).json({ success: false, message: 'Budget allocation not found.' });
    }

    let cp = null;
    if (alloc.detailed_proposal_id) {
      const { data: dp } = await db
        .from('detailed_proposals')
        .select('id, concept_proposal_id, concept_proposals(id, proposed_budget)')
        .eq('id', alloc.detailed_proposal_id)
        .maybeSingle();
      cp = dp?.concept_proposals || null;
    }

    const libTotal = Number(alloc.total_approved_amount) || 0;
    const resolvedEnBancAmount =
      enBancApprovedAmount !== undefined && enBancApprovedAmount !== null && !Number.isNaN(Number(enBancApprovedAmount))
        ? Number(enBancApprovedAmount)
        : Number(cp?.proposed_budget) > 0
        ? Number(cp.proposed_budget)
        : libTotal;

    const resolvedSignedAmount =
      signedLibVerifiedAmount !== undefined && signedLibVerifiedAmount !== null && !Number.isNaN(Number(signedLibVerifiedAmount))
        ? Number(signedLibVerifiedAmount)
        : libTotal;

    // Step 8.2 Final Budget Sync Validator on APPROVE:
    // Verify digital LIB schedule does not exceed the En Banc approved budget ceiling so proponent can gather physical signatures in person
    if (isApprove) {
      if (libTotal > resolvedEnBancAmount + 0.01) {
        return res.status(400).json({
          success: false,
          message: `Budget Validation Failed: Submitted Line-Item Budget total (₱${libTotal.toLocaleString('en-PH', { minimumFractionDigits: 2 })}) exceeds the En Banc approved budget ceiling (₱${resolvedEnBancAmount.toLocaleString('en-PH', { minimumFractionDigits: 2 })}).`,
        });
      }
    }

    // Keep concept_proposals.proposed_budget synced with authoritative En Banc deliberation amount if provided
    if (cp?.id && resolvedEnBancAmount > 0) {
      await db
        .from('concept_proposals')
        .update({
          proposed_budget: resolvedEnBancAmount,
          updated_at: new Date().toISOString(),
        })
        .eq('id', cp.id);
    }

    // 2. Update is_approved on budget_allocations row
    const { error: updErr } = await db
      .from('budget_allocations')
      .update({
        is_approved: isApprove,
        updated_at: new Date().toISOString(),
      })
      .eq('id', allocationId);

    if (updErr) {
      console.error('Failed to update budget_allocations approval:', updErr);
      return res.status(500).json({ success: false, message: 'Failed to update approval status', error: updErr.message });
    }

    // 3. Upsert REVIEW record in budget_line_items (stored as JSON under category 'OTHER')
    const reviewerName = req.user
      ? `${req.user.first_name || 'RPDU'} ${req.user.last_name || 'Reviewer'}`.trim()
      : 'RPDU Officer';

    const nowIso = new Date().toISOString();
    const defaultRemarks = isApprove
      ? `Budget allocation accepted (₱${resolvedSignedAmount.toLocaleString('en-PH', { minimumFractionDigits: 2 })}). Proponent may proceed to gather signatures in person.`
      : 'Budget allocation returned for revision. Please align the Line-Item Budget total with the En Banc approved deliberation amount and resubmit.';

    const nextReviewStatus = isApprove ? 'APPROVED' : 'REJECTED';
    const reviewPayload = JSON.stringify({
      type: 'REVIEW',
      status: nextReviewStatus,
      remarks: remarks || defaultRemarks,
      reviewedAt: nowIso,
      reviewerId: req.user?.id || null,
      reviewerName,
      signedLibVerifiedAmount: resolvedSignedAmount,
      enBancApprovedAmount: resolvedEnBancAmount,
      routedForPresidentSignature: isApprove,
      routedAt: isApprove ? nowIso : null,
    });

    // Check if an existing REVIEW row already exists
    const { data: existingLines = [] } = await db
      .from('budget_line_items')
      .select('id, description')
      .eq('budget_allocation_id', allocationId)
      .eq('category', 'OTHER');

    const reviewLine = existingLines.find((line) => {
      try {
        const p = JSON.parse(line.description);
        return p.type === 'REVIEW';
      } catch {
        return false;
      }
    });

    if (reviewLine) {
      await db
        .from('budget_line_items')
        .update({ description: reviewPayload })
        .eq('id', reviewLine.id);
    } else {
      await db
        .from('budget_line_items')
        .insert({
          budget_allocation_id: allocationId,
          category: 'OTHER',
          description: reviewPayload,
          amount: 0,
        });
    }

    return res.status(200).json({
      success: true,
      message: isApprove
        ? 'Line-Item Budget accepted. The proponent may now proceed to gather signatures in person.'
        : 'Budget allocation marked as rejected / revision requested.',
      data: {
        allocationId,
        isApproved: isApprove,
        reviewStatus: nextReviewStatus,
        reviewRemarks: remarks || defaultRemarks,
        reviewedAt: nowIso,
        reviewerName,
        signedLibVerifiedAmount: resolvedSignedAmount,
        enBancApprovedAmount: resolvedEnBancAmount,
        routedForPresidentSignature: isApprove,
        routedAt: isApprove ? nowIso : null,
      },
    });
  } catch (err) {
    console.error('Unhandled error in reviewBudgetAllocation:', err);
    return res.status(500).json({ success: false, message: 'Internal server error', error: err.message });
  }
};

/**
 * POST /api/rpdu/budget-allocations/:allocationId/reopen
 * Reopen an accepted budget so RPDU can edit it again; refused once the contract is notarized.
 */
const reopenBudgetAllocation = async (req, res) => {
  try {
    const { allocationId } = req.params;
    const db = supabase.admin;

    const { data: alloc, error: allocErr } = await db
      .from('budget_allocations')
      .select('id, detailed_proposal_id, is_approved')
      .eq('id', allocationId)
      .maybeSingle();
    if (allocErr) throw allocErr;
    if (!alloc) return res.status(404).json({ success: false, message: 'Budget allocation not found.' });

    const { data: contracts, error: contractErr } = await db
      .from('professional_service_contracts')
      .select('is_notarized')
      .eq('detailed_proposal_id', alloc.detailed_proposal_id);
    if (contractErr) throw contractErr;
    const gate = canReopenBudget({
      isApproved: Boolean(alloc.is_approved),
      contractNotarized: (contracts || []).some((c) => c.is_notarized === true),
    });
    if (!gate.ok) return res.status(409).json({ success: false, message: gate.reason });

    const nowIso = new Date().toISOString();
    // Compare-and-set: only the request that still sees the budget accepted reopens it.
    const { data: reopened, error: updErr } = await db
      .from('budget_allocations')
      .update({ is_approved: false, updated_at: nowIso })
      .eq('id', alloc.id)
      .eq('is_approved', true)
      .select('id');
    if (updErr) throw updErr;
    if (!reopened || reopened.length === 0) {
      return res.status(409).json({ success: false, message: canReopenBudget({ isApproved: false }).reason });
    }

    const { data: actor } = await db.from('users').select('first_name, last_name').eq('id', req.user.id).maybeSingle();
    const reopenedByName = `${actor?.first_name || ''} ${actor?.last_name || ''}`.trim() || 'RPDU Officer';
    // A reopened budget is no longer routed for the President's signature (pscDocx and the RPDU view read this flag).
    const reopening = {
      status: 'REOPENED', reopenedAt: nowIso, reopenedBy: req.user.id, reopenedByName,
      routedForPresidentSignature: false, routedAt: null,
    };

    const { data: otherLines, error: linesErr } = await db
      .from('budget_line_items')
      .select('id, description')
      .eq('budget_allocation_id', alloc.id)
      .eq('category', 'OTHER');
    if (linesErr) throw linesErr;
    let reviewLine = null;
    let review = null;
    for (const line of otherLines || []) {
      try {
        const parsed = JSON.parse(line.description);
        if (parsed?.type === 'REVIEW') { reviewLine = line; review = parsed; break; }
      } catch {}
    }

    const { error: reviewErr } = reviewLine
      ? await db.from('budget_line_items').update({ description: JSON.stringify({ ...review, ...reopening }) }).eq('id', reviewLine.id)
      : await db.from('budget_line_items').insert({
          budget_allocation_id: alloc.id,
          category: 'OTHER',
          description: JSON.stringify({ type: 'REVIEW', ...reopening }),
          amount: 0,
        });
    if (reviewErr) throw reviewErr;

    const [data] = await fetchEnrichedAllocations(db, alloc.id);
    return res.status(200).json({ success: true, message: 'Line-Item Budget reopened for editing.', data });
  } catch (err) {
    console.error('Unhandled error in reopenBudgetAllocation:', err);
    return res.status(500).json({ success: false, message: 'Internal server error', error: err.message });
  }
};

module.exports = {
  getBudgetAllocationsForRpdu,
  getEligibleBudgetProposals,
  getBudgetAllocationById,
  reviewBudgetAllocation,
  reopenBudgetAllocation,
};
