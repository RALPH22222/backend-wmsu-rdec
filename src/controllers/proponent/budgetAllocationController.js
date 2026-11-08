const supabase = require('../../config/supabase');
const { randomUUID } = require('node:crypto');
const {
  normalizeLibItems, categoryFor, resolveCeiling, checkCeiling, canSaveBudget, metadataRow,
} = require('../../services/budgetRules');
const { blindCodeFor } = require('../../services/pipelineRules');

const isUuid = (str) => {
  return typeof str === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(str);
};

const SIGNED_URL_TTL_SECONDS = 60 * 60;
const MAX_PDF_BYTES = 15 * 1024 * 1024;
const fail = (status, message) => Object.assign(new Error(message), { status });

const supabaseOriginOf = () => {
  try {
    return process.env.SUPABASE_URL ? new URL(process.env.SUPABASE_URL).origin : null;
  } catch {
    return null;
  }
};

const budgetObjectPath = (rawUrl, allowedIds) => {
  if (typeof rawUrl !== 'string' || rawUrl !== rawUrl.trim()) throw fail(400, 'Invalid budget document link.');
  let url;
  let objectPath;
  try {
    url = new URL(rawUrl);
    const rawPath = rawUrl.replace(/^https?:\/\/[^/?#]+/i, '').split(/[?#]/)[0];
    const origin = supabaseOriginOf();
    if (!origin || url.origin !== origin || url.username || url.password || url.hash || rawPath !== url.pathname) throw new Error();
    const match = /^\/storage\/v1\/object\/(?:public|sign|authenticated)\/proposals\/(.+)$/.exec(url.pathname);
    if (!match || /%2f|%5c/i.test(match[1])) throw new Error();
    objectPath = decodeURIComponent(match[1]);
  } catch {
    throw fail(400, 'Invalid budget document link.');
  }
  const parts = objectPath.split('/');
  if (parts.length < 3 || parts[0] !== 'budgets' || !allowedIds.includes(parts[1])
    || parts.some((part) => !part || part === '.' || part === '..') || /[\\\x00-\x1f%]/.test(objectPath)) {
    throw fail(400, 'The budget document does not belong to this proposal.');
  }
  return objectPath;
};

/** Re-sign only a saved, authorized budget reference; never persist a temporary read URL. */
const ensureSignedBudgetPdfUrl = async (db, rawUrl, allowedIds) => {
  if (!rawUrl || rawUrl.includes('placeholder.wmsu.edu.ph')) return rawUrl || null;
  let url;
  try { url = new URL(rawUrl); } catch { return rawUrl; }
  const origin = supabaseOriginOf();
  if (!origin || url.origin !== origin) return rawUrl;
  const objectPath = budgetObjectPath(rawUrl, allowedIds);
  const { data, error } = await db.storage.from('proposals').createSignedUrl(objectPath, SIGNED_URL_TTL_SECONDS);
  if (error || !data?.signedUrl) throw fail(503, 'Unable to open the budget document. Try again later.');
  return data.signedUrl;
};

const uploadBudgetPdf = async (db, detailedProposalId, pdfFile, savedUrl, allowedIds) => {
  if (!pdfFile || typeof pdfFile.dataUrl !== 'string') throw fail(400, 'Attach a valid PDF budget document.');
  if (/^https?:\/\//i.test(pdfFile.dataUrl)) {
    if (!savedUrl || budgetObjectPath(pdfFile.dataUrl, allowedIds) !== budgetObjectPath(savedUrl, allowedIds)) {
      throw fail(400, 'Keep the saved budget document or upload a new PDF.');
    }
    return ensureSignedBudgetPdfUrl(db, savedUrl, allowedIds);
  }
  const matches = /^data:application\/pdf;base64,([A-Za-z0-9+/]+={0,2})$/.exec(pdfFile.dataUrl);
  if (!matches) throw fail(400, 'Budget document must be a PDF.');
  if (matches[1].length > Math.ceil(MAX_PDF_BYTES / 3) * 4) throw fail(400, 'Budget PDF must not exceed 15 MB.');
  const buffer = Buffer.from(matches[1], 'base64');
  if (!buffer.length || buffer.length > MAX_PDF_BYTES || buffer.toString('base64') !== matches[1] || buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw fail(400, 'Attach a valid PDF budget document of at most 15 MB.');
  }
  const safeName = (typeof pdfFile.name === 'string' ? pdfFile.name : 'budget.pdf').replace(/[^a-zA-Z0-9._-]/g, '_');
  const filePath = `budgets/${detailedProposalId}/${randomUUID()}_${safeName}`;
  const { error: uploadErr } = await db.storage.from('proposals').upload(filePath, buffer, { contentType: 'application/pdf', upsert: false });
  if (uploadErr) throw fail(503, 'Unable to upload the budget PDF. Try again later.');
  const { data, error } = await db.storage.from('proposals').createSignedUrl(filePath, SIGNED_URL_TTL_SECONDS);
  if (error || !data?.signedUrl) throw fail(503, 'Unable to open the uploaded budget PDF. Try again later.');
  return data.signedUrl;
};

const STALE_BUDGET = 'The budget changed. Reload and try again';

const sameInstant = (a, b) => a === b || (Boolean(a) && Boolean(b) && Date.parse(a) === Date.parse(b));

const isReviewRow = (row) => {
  try { return JSON.parse(row.description)?.type === 'REVIEW'; } catch { return false; }
};

/** A detailed proposal by its own id, or the newest one of a concept id. Never creates one. */
const resolveDetailedProposal = async (db, proposalId) => {
  const direct = await db.from('detailed_proposals').select('id, proponent_id, concept_proposal_id').eq('id', proposalId).maybeSingle();
  if (direct.error) throw direct.error;
  if (direct.data) return direct.data;
  const byConcept = await db.from('detailed_proposals').select('id, proponent_id, concept_proposal_id')
    .eq('concept_proposal_id', proposalId).order('updated_at', { ascending: false });
  if (byConcept.error) throw byConcept.error;
  return byConcept.data?.[0] || null;
};

/** The stored item row's JSON, in the key order pscDocx/memoRoutes/proposalTracking have always read. */
const itemRowDescription = (item) => JSON.stringify({
  id: item.id,
  description: item.description,
  year1: item.year1,
  year2: item.year2,
  total: item.total,
  ...(item.year1Frequency !== undefined ? { year1Frequency: item.year1Frequency } : {}),
  ...(item.year2Frequency !== undefined ? { year2Frequency: item.year2Frequency } : {}),
  classType: item.classType,
  isStandard: item.isStandard,
});

/**
 * POST /api/proponent/budget-allocations (RPDU/ADMIN): save the Line-Item Budget of a detailed proposal.
 * Compare-and-set on budget_allocations.updated_at; the REVIEW row is carried over verbatim.
 */
const submitBudgetAllocation = async (req, res) => {
  try {
    const db = req.db || supabase.admin;
    const { proposalId, libItems, metadata = {}, expectedUpdatedAt } = req.body || {};
    if (!isUuid(proposalId)) throw fail(400, 'proposalId is required');

    const detail = await resolveDetailedProposal(db, proposalId);
    if (!detail) throw fail(404, 'Proposal not found.');
    const detailedProposalId = detail.id;
    const conceptProposalId = detail.concept_proposal_id || null;

    const { data: existing, error: existingError } = await db.from('budget_allocations')
      .select('id, is_approved, updated_at, budget_pdf_url').eq('detailed_proposal_id', detailedProposalId).maybeSingle();
    if (existingError) throw existingError;
    const saveGate = canSaveBudget({ isApproved: Boolean(existing?.is_approved) });
    if (!saveGate.ok) throw fail(409, saveGate.reason);
    if (expectedUpdatedAt !== undefined && !sameInstant(expectedUpdatedAt ?? null, existing?.updated_at ?? null)) {
      throw fail(409, STALE_BUDGET);
    }

    const { items, total } = normalizeLibItems(libItems);
    let concept = null;
    if (conceptProposalId) {
      const { data, error } = await db.from('concept_proposals').select('id, proposed_budget').eq('id', conceptProposalId).maybeSingle();
      if (error) throw error;
      concept = data;
    }
    // call_for_proposals has no per-project cap column yet, so the call contributes nothing.
    const ceilingCheck = checkCeiling(total, resolveCeiling({ proposedBudget: concept?.proposed_budget, callMax: null }));
    if (!ceilingCheck.ok) throw fail(400, ceilingCheck.reason);

    if (!existing) {
      // The first save opens the budget, which follows the Certificate of Technical Review.
      const { data: clearance, error: clearanceError } = await db.from('technical_clearances')
        .select('id').eq('detailed_proposal_id', detailedProposalId).maybeSingle();
      if (clearanceError) throw clearanceError;
      if (!clearance) throw fail(409, 'Issue the Certificate of Technical Review first');
    }

    const nowIso = new Date().toISOString();
    let allocation;
    if (existing) {
      const { data, error } = await db.from('budget_allocations')
        .update({ total_approved_amount: total, updated_at: nowIso })
        .eq('id', existing.id).eq('updated_at', existing.updated_at)
        .select('id, updated_at');
      if (error) throw error;
      if (!data || data.length === 0) throw fail(409, STALE_BUDGET);
      [allocation] = data;
    } else {
      const { data, error } = await db.from('budget_allocations')
        .insert({ detailed_proposal_id: detailedProposalId, total_approved_amount: total, is_approved: false, updated_at: nowIso })
        .select('id, updated_at').single();
      if (error?.code === '23505') throw fail(409, STALE_BUDGET);
      if (error) throw error;
      allocation = data;
    }
    const allocationId = allocation.id;

    let reviewRow = null;
    if (existing) {
      const { data: otherRows, error } = await db.from('budget_line_items').select('description')
        .eq('budget_allocation_id', allocationId).eq('category', 'OTHER');
      if (error) throw error;
      reviewRow = (otherRows || []).find(isReviewRow) || null;
    }

    const { error: deleteError } = await db.from('budget_line_items').delete().eq('budget_allocation_id', allocationId);
    if (deleteError) throw deleteError;
    const rows = [
      ...items.map((item) => ({
        budget_allocation_id: allocationId,
        category: categoryFor(item.classType),
        description: itemRowDescription(item),
        amount: item.total,
      })),
      { budget_allocation_id: allocationId, category: 'OTHER', description: JSON.stringify(metadataRow(metadata)), amount: 0 },
      ...(reviewRow ? [{ budget_allocation_id: allocationId, category: 'OTHER', description: reviewRow.description, amount: 0 }] : []),
    ];
    const { error: linesError } = await db.from('budget_line_items').insert(rows);
    if (linesError) throw linesError;

    return res.status(200).json({
      success: true,
      message: 'Line-Item Budget saved.',
      data: {
        allocationId,
        detailedProposalId,
        conceptProposalId,
        totalLineItemAmount: total,
        updatedAt: allocation.updated_at || nowIso,
        itemsCount: items.length,
      },
    });
  } catch (err) {
    if (!err.status) console.error('Failed to save budget allocation:', err);
    return res.status(err.status || 500).json({
      success: false,
      message: err.status ? err.message : 'Failed to record budget allocation in database.',
      ...(!err.status ? { error: err.message } : {}),
    });
  }
};

/** The allocation object the proponent reads (detail and list), or null when none exists. */
const loadAllocationView = async (db, detailedProposal) => {
  const { data: allocs, error: aErr } = await db
    .from('budget_allocations')
    .select('*')
    .eq('detailed_proposal_id', detailedProposal.id)
    .order('created_at', { ascending: false });
  if (aErr) throw aErr;
  const alloc = allocs && allocs.length > 0 ? allocs[0] : null;
  if (!alloc) return null;

  const { data: lineItems, error: lErr } = await db
    .from('budget_line_items')
    .select('*')
    .eq('budget_allocation_id', alloc.id);
  if (lErr) throw lErr;

  let metadata = null;
  let review = null;
  const reconstructedLibItems = [];

  for (const item of lineItems || []) {
    try {
      const parsed = JSON.parse(item.description);
      if (parsed.type === 'METADATA') {
        metadata = {
          projectDuration: parsed.projectDuration || '1 Year',
          studyLeader: parsed.studyLeader || '',
          coResearchers: parsed.coResearchers || [],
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

  const signedPdfUrl = await ensureSignedBudgetPdfUrl(db, alloc.budget_pdf_url, [detailedProposal.id, detailedProposal.concept_proposal_id, detailedProposal.proponent_id].filter(Boolean));
  const isApprovedRecord = Boolean(
    alloc.is_approved || review?.status === 'APPROVED' || review?.status === 'SIGNED'
  );
  const resolvedReviewStatus = isApprovedRecord ? 'APPROVED' : review?.status === 'REOPENED' ? 'REOPENED' : 'PENDING';

  return {
    allocationId: alloc.id,
    detailedProposalId: alloc.detailed_proposal_id,
    totalApprovedAmount: alloc.total_approved_amount,
    isApproved: isApprovedRecord,
    reviewStatus: resolvedReviewStatus,
    reviewRemarks: review?.remarks || '',
    reviewedAt: review?.reviewedAt || null,
    reviewerName: review?.reviewerName || null,
    budgetPdfUrl: signedPdfUrl,
    createdAt: alloc.created_at,
    updatedAt: alloc.updated_at || null,
    metadata,
    libItems: reconstructedLibItems,
  };
};

/**
 * Retrieve saved budget allocation by proposal ID (the owner, RPDU or ADMIN)
 */
const getBudgetAllocationByProposal = async (req, res) => {
  try {
    const { proposalId } = req.params;
    if (!proposalId) {
      return res.status(400).json({ success: false, message: 'Proposal ID is required.' });
    }

    const db = supabase.admin || req.scopedSupabase || supabase;
    const detailedProposal = isUuid(proposalId) ? await resolveDetailedProposal(db, proposalId) : null;
    if (!detailedProposal) {
      return res.status(200).json({ success: true, data: null });
    }
    if (detailedProposal.proponent_id !== req.user.id) {
      const { data: actor, error } = await db.from('users').select('role').eq('id', req.user.id).maybeSingle();
      if (error) throw error;
      if (!['RPDU', 'ADMIN'].includes(actor?.role)) return res.status(200).json({ success: true, data: null });
    }

    return res.status(200).json({ success: true, data: await loadAllocationView(db, detailedProposal) });
  } catch (err) {
    console.error('Failed to retrieve budget allocation:', err);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve budget allocation from database.',
      error: err.message,
    });
  }
};

/**
 * GET /api/proponent/budget-allocations: one entry per detailed proposal of the caller, newest submission first.
 */
const getMyBudgetAllocations = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized.' });
    }

    const db = supabase.admin || req.scopedSupabase || supabase;
    const { data: dps, error } = await db
      .from('detailed_proposals')
      .select('id, proponent_id, concept_proposal_id, submitted_at, concept:concept_proposals(id, title)')
      .eq('proponent_id', userId)
      .order('submitted_at', { ascending: false });
    if (error) throw error;
    if (!dps || dps.length === 0) {
      return res.status(200).json({ success: true, data: [] });
    }

    const { data: clearances, error: cErr } = await db
      .from('technical_clearances')
      .select('detailed_proposal_id')
      .in('detailed_proposal_id', dps.map((d) => d.id));
    if (cErr) throw cErr;
    const cleared = new Set((clearances || []).map((c) => c.detailed_proposal_id));

    const data = await Promise.all(dps.map(async (dp) => ({
      detailedProposalId: dp.id,
      code: blindCodeFor(dp),
      title: dp.concept?.title || '',
      hasClearance: cleared.has(dp.id),
      allocation: await loadAllocationView(db, dp),
    })));
    return res.status(200).json({ success: true, data });
  } catch (err) {
    console.error('Failed to list budget allocations:', err);
    return res.status(500).json({ success: false, message: 'Failed to retrieve budget allocations.', error: err.message });
  }
};

module.exports = {
  submitBudgetAllocation,
  getBudgetAllocationByProposal,
  getMyBudgetAllocations,
};
