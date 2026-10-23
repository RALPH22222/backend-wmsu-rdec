const supabase = require('../../config/supabase');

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

    // 5. Build enriched response array
    const enriched = allocations.map((alloc) => {
      const dp = detailedMap[alloc.detailed_proposal_id] || null;
      const cp = dp?.concept_proposals || null;
      const propId = dp?.proponent_id || cp?.proponent_id;
      const user = propId ? usersMap[propId] : null;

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
            };
          } else {
            reconstructedLibItems.push({
              id: parsed.id || item.id,
              classType: parsed.classType || (item.category === 'PERSONNEL' ? 'PS' : item.category === 'EQUIPMENT' ? 'EO' : 'MOOE'),
              description: parsed.description || item.description,
              year1: Number(parsed.year1) || 0,
              year2: Number(parsed.year2) || 0,
              total: Number(parsed.total) || Number(item.amount) || 0,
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

      // Determine authoritative reviewStatus
      let reviewStatus = 'PENDING';
      if (review?.status) {
        reviewStatus = review.status;
      } else if (alloc.is_approved === true) {
        reviewStatus = 'APPROVED';
      }

      const proponentFullName = user
        ? `${user.first_name || ''} ${user.last_name || ''}`.trim()
        : metadata?.studyLeader || 'Research Proponent';

      return {
        id: alloc.id,
        allocationId: alloc.id,
        detailedProposalId: alloc.detailed_proposal_id,
        conceptProposalId: cp?.id || null,
        proposalCode: cp?.code || (cp?.id ? `CP-2026-${cp.id.substring(0, 8).toUpperCase()}` : `PROP-${alloc.id.substring(0, 8).toUpperCase()}`),
        proposalTitle: cp?.title || metadata?.title || 'Institutional Research Proposal',
        callBudgetCap: 500000,
        proponentId: propId,
        proponentName: proponentFullName,
        proponentEmail: user?.email || '',
        proponentDepartment: user?.departments?.name || metadata?.implementingDepartment || cp?.college || '',
        totalApprovedAmount: Number(alloc.total_approved_amount) || 0,
        isApproved: Boolean(alloc.is_approved),
        reviewStatus,
        reviewRemarks: review?.remarks || '',
        reviewedAt: review?.reviewedAt || null,
        reviewerName: review?.reviewerName || null,
        budgetPdfUrl: alloc.budget_pdf_url || null,
        createdAt: alloc.created_at,
        libItems: reconstructedLibItems,
        metadata: metadata || {
          projectDuration: '1 Year',
          studyLeader: proponentFullName,
          coResearchers: [],
          projectStaff: '',
          implementingDepartment: user?.departments?.name || '',
          title: cp?.title || '',
        },
      };
    });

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
    const { decision, remarks } = req.body;

    if (!allocationId) {
      return res.status(400).json({ success: false, message: 'Allocation ID is required.' });
    }

    if (decision !== 'APPROVE' && decision !== 'REJECT') {
      return res.status(400).json({ success: false, message: 'Decision must be either APPROVE or REJECT.' });
    }

    const db = supabase.admin || req.scopedSupabase || supabase;
    const isApprove = decision === 'APPROVE';

    // 1. Verify allocation exists
    const { data: alloc, error: getErr } = await db
      .from('budget_allocations')
      .select('id, detailed_proposal_id')
      .eq('id', allocationId)
      .maybeSingle();

    if (getErr || !alloc) {
      return res.status(404).json({ success: false, message: 'Budget allocation not found.' });
    }

    // 2. Update is_approved on budget_allocations row
    const { error: updErr } = await db
      .from('budget_allocations')
      .update({
        is_approved: isApprove,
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

    const defaultRemarks = isApprove
      ? 'Line-Item Budget allocation approved by RPDU. Proponent authorized to proceed with physical routing signatures.'
      : 'Budget allocation rejected. Please review item expenditures and resubmit adjusted amounts.';

    const reviewPayload = JSON.stringify({
      type: 'REVIEW',
      status: isApprove ? 'APPROVED' : 'REJECTED',
      remarks: remarks || defaultRemarks,
      reviewedAt: new Date().toISOString(),
      reviewerId: req.user?.id || null,
      reviewerName,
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
      message: isApprove ? 'Budget allocation successfully approved.' : 'Budget allocation marked as rejected / revision requested.',
      data: {
        allocationId,
        isApproved: isApprove,
        reviewStatus: isApprove ? 'APPROVED' : 'REJECTED',
        reviewRemarks: remarks || defaultRemarks,
        reviewedAt: new Date().toISOString(),
        reviewerName,
      },
    });
  } catch (err) {
    console.error('Unhandled error in reviewBudgetAllocation:', err);
    return res.status(500).json({ success: false, message: 'Internal server error', error: err.message });
  }
};

module.exports = {
  getBudgetAllocationsForRpdu,
  getBudgetAllocationById,
  reviewBudgetAllocation,
};
