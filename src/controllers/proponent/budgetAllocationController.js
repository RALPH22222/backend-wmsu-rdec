const supabase = require('../../config/supabase');
const { randomUUID } = require('node:crypto');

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

/**
 * Submit / Update Line-Item Budget Allocation in Supabase PostgreSQL
 */
const submitBudgetAllocation = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized. Proponent session required.' });
    }

    const db = supabase.admin || req.scopedSupabase || supabase;
    const { data: actor, error: actorError } = await db.from('users').select('role').eq('id', userId).maybeSingle();
    if (actorError) throw actorError;
    if (!['PROPONENT', 'RPDU', 'ADMIN'].includes(actor?.role)) throw fail(403, 'Proponent, RPDU or ADMIN access required.');
    const isStaff = ['RPDU', 'ADMIN'].includes(actor.role);
    const {
      proposalId,
      totalLineItemAmount,
      libItems = [],
      metadata = {},
      pdfFile = null,
    } = req.body || {};

    const hasExplicitProposal = proposalId !== undefined && proposalId !== null && proposalId !== '';
    if (hasExplicitProposal && !isUuid(proposalId)) throw fail(400, 'Invalid proposal ID.');
    let authorizedDetail = null;
    let authorizedConcept = null;
    if (hasExplicitProposal) {
      const detail = await db.from('detailed_proposals').select('id, concept_proposal_id, proponent_id').eq('id', proposalId).maybeSingle();
      if (detail.error) throw detail.error;
      authorizedDetail = detail.data;
      if (authorizedDetail) {
        if (!isStaff && authorizedDetail.proponent_id !== userId) throw fail(404, 'Proposal not found.');
      } else {
        const concept = await db.from('concept_proposals').select('id, proponent_id').eq('id', proposalId).maybeSingle();
        if (concept.error) throw concept.error;
        authorizedConcept = concept.data;
        if (!authorizedConcept || (!isStaff && authorizedConcept.proponent_id !== userId)) throw fail(404, 'Proposal not found.');
      }
    }

    const totalAmount = Number(totalLineItemAmount) || 0;

    const defaultDocUrl = 'https://placeholder.wmsu.edu.ph/documents/budget-allocation-document.pdf';

    // 2. Resolve or Create detailed_proposals row
    let detailedProposalId = null;
    let conceptProposalId = null;

    if (isUuid(proposalId)) {
      // Check if proposalId is directly a detailed_proposals ID
      const directDp = authorizedDetail;

      if (directDp) {
        detailedProposalId = directDp.id;
        conceptProposalId = directDp.concept_proposal_id;
      } else {
        // Check if proposalId is a concept_proposals ID
        const cp = authorizedConcept;

        if (cp) {
          conceptProposalId = cp.id;
          const { data: existingDp } = await db
            .from('detailed_proposals')
            .select('id')
            .eq('concept_proposal_id', cp.id)
            .maybeSingle();

          if (existingDp) {
            detailedProposalId = existingDp.id;
          } else {
            const { data: newDp, error: newDpErr } = await db
              .from('detailed_proposals')
              .insert({
                concept_proposal_id: cp.id,
                proponent_id: cp.proponent_id || userId,
                status: 'PENDING_ASSIGNMENT',
                current_round: 1,
                detailed_file_url: defaultDocUrl,
              })
              .select('id')
              .single();

            if (newDpErr) throw newDpErr;
            detailedProposalId = newDp.id;
          }
        }
      }
    }

    // With no explicit proposal, preserve the existing latest-own-proposal workflow.
    if (!detailedProposalId) {
      const { data: userCp } = await db
        .from('concept_proposals')
        .select('id')
        .eq('proponent_id', userId)
        .order('submitted_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (userCp) {
        conceptProposalId = userCp.id;
        const { data: dp } = await db
          .from('detailed_proposals')
          .select('id')
          .eq('concept_proposal_id', userCp.id)
          .maybeSingle();

        if (dp) {
          detailedProposalId = dp.id;
        } else {
          const { data: newDp, error: dpErr } = await db
            .from('detailed_proposals')
            .insert({
              concept_proposal_id: userCp.id,
              proponent_id: userId,
              status: 'PENDING_ASSIGNMENT',
              current_round: 1,
              detailed_file_url: defaultDocUrl,
            })
            .select('id')
            .single();

          if (dpErr) throw dpErr;
          detailedProposalId = newDp.id;
        }
      } else {
        // Get an active or available call for proposal to satisfy foreign key
        let { data: targetCall } = await db
          .from('call_for_proposals')
          .select('id')
          .eq('status', 'OPEN')
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (!targetCall) {
          const { data: fallbackCall } = await db
            .from('call_for_proposals')
            .select('id')
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();
          targetCall = fallbackCall;
        }

        if (!targetCall?.id) {
          throw new Error('No Call for Proposals found in database to associate with this budget allocation.');
        }

        // Ensure title uniqueness against concept_proposals_title_unique index
        const baseTitle = (metadata?.title || 'Institutional Research Line-Item Budget').trim();
        let candidateTitle = baseTitle;
        let counter = 1;
        while (true) {
          const { data: existingTitle } = await db
            .from('concept_proposals')
            .select('id')
            .ilike('title', candidateTitle)
            .maybeSingle();
          if (!existingTitle) break;
          candidateTitle = `${baseTitle} (${counter++})`;
        }

        const { data: createdCp, error: cpErr } = await db
          .from('concept_proposals')
          .insert({
            call_id: targetCall.id,
            proponent_id: userId,
            title: candidateTitle,
            research_agenda: 'EDUCATION',
            proposed_budget: totalAmount,
            status: 'SUBMITTED',
            endorsement_file_url: defaultDocUrl,
            concept_paper_file_url: defaultDocUrl,
          })
          .select('id')
          .single();

        if (cpErr) throw cpErr;
        conceptProposalId = createdCp.id;

        const { data: newDp, error: dpErr } = await db
          .from('detailed_proposals')
          .insert({
            concept_proposal_id: createdCp.id,
            proponent_id: userId,
            status: 'PENDING_ASSIGNMENT',
            current_round: 1,
            detailed_file_url: defaultDocUrl,
          })
          .select('id')
          .single();

        if (dpErr) throw dpErr;
        detailedProposalId = newDp.id;
      }
    }

    const { data: resolvedDetail, error: resolvedError } = await db.from('detailed_proposals')
      .select('id, proponent_id, concept_proposal_id').eq('id', detailedProposalId).maybeSingle();
    if (resolvedError) throw resolvedError;
    if (!resolvedDetail || (!isStaff && resolvedDetail.proponent_id !== userId)) throw fail(404, 'Proposal not found.');

    // Storage is reached only after proposal ownership and the saved allocation are resolved.
    const { data: existingAlloc, error: existingAllocError } = await db
      .from('budget_allocations')
      .select('id, budget_pdf_url, is_approved')
      .eq('detailed_proposal_id', detailedProposalId)
      .maybeSingle();
    if (existingAllocError) throw existingAllocError;
    const allowedBudgetIds = [detailedProposalId, conceptProposalId, resolvedDetail.proponent_id].filter(Boolean);
    const budgetPdfUrl = pdfFile ? await uploadBudgetPdf(db, detailedProposalId, pdfFile, existingAlloc?.budget_pdf_url, allowedBudgetIds) : null;

    let allocationId = existingAlloc?.id;
    const isExplicitlyRemovingPdf = Object.prototype.hasOwnProperty.call(req.body, 'pdfFile') && req.body.pdfFile === null;
    const finalPdfUrl = isExplicitlyRemovingPdf
      ? null
      : budgetPdfUrl || existingAlloc?.budget_pdf_url || null;
    const preserveApproved = Boolean(existingAlloc?.is_approved);

    // Preserve any existing REVIEW record if already approved by RPDU
    let existingReviewDescription = null;
    const isUploadingNewPdf = Boolean(
      pdfFile && typeof pdfFile.dataUrl === 'string' && pdfFile.dataUrl.startsWith('data:')
    );
    if (existingAlloc?.id) {
      const { data: existingOtherRows = [] } = await db
        .from('budget_line_items')
        .select('description')
        .eq('budget_allocation_id', existingAlloc.id)
        .eq('category', 'OTHER');

      for (const r of existingOtherRows) {
        try {
          const p = JSON.parse(r.description);
          if (p.type === 'REVIEW') {
            if (isUploadingNewPdf || isExplicitlyRemovingPdf) {
              p.status = 'APPROVED';
            }
            existingReviewDescription = JSON.stringify(p);
          }
        } catch {}
      }
    }

    if (existingAlloc) {
      const { error: updErr } = await db
        .from('budget_allocations')
        .update({
          total_approved_amount: totalAmount,
          budget_pdf_url: finalPdfUrl,
          is_approved: preserveApproved,
        })
        .eq('id', existingAlloc.id);

      if (updErr) throw updErr;
    } else {
      const { data: newAlloc, error: insErr } = await db
        .from('budget_allocations')
        .insert({
          detailed_proposal_id: detailedProposalId,
          total_approved_amount: totalAmount,
          budget_pdf_url: finalPdfUrl,
          is_approved: false,
        })
        .select('id')
        .single();

      if (insErr) throw insErr;
      allocationId = newAlloc.id;
    }

    // 4. Upsert budget_line_items
    // Delete previous items for this allocation to ensure clean overwrite
    await db.from('budget_line_items').delete().eq('budget_allocation_id', allocationId);

    const itemsToInsert = [];

    // Map each standard/custom line item to valid budget_category enum:
    // PS -> 'PERSONNEL'
    // MOOE -> 'MAINTENANCE'
    // EO -> 'EQUIPMENT'
    for (const item of libItems) {
      const classType = String(item.classType || '').toUpperCase();
      let category = 'MAINTENANCE';
      if (classType === 'PS') category = 'PERSONNEL';
      else if (classType === 'EO') category = 'EQUIPMENT';

      const payloadDesc = JSON.stringify({
        id: item.id,
        description: item.description,
        year1: item.year1 || 0,
        year2: item.year2 || 0,
        total: item.total || 0,
        ...(item.year1Frequency !== undefined ? { year1Frequency: Number(item.year1Frequency) } : {}),
        ...(item.year2Frequency !== undefined ? { year2Frequency: Number(item.year2Frequency) } : {}),
        classType: item.classType,
        isStandard: Boolean(item.isStandard),
      });

      itemsToInsert.push({
        budget_allocation_id: allocationId,
        category,
        description: payloadDesc,
        amount: Number(item.total) || 0,
      });
    }

    // Include METADATA row with category 'OTHER'
    itemsToInsert.push({
      budget_allocation_id: allocationId,
      category: 'OTHER',
      description: JSON.stringify({
        type: 'METADATA',
        projectDuration: metadata.projectDuration || '1 Year',
        studyLeader: metadata.studyLeader || '',
        coResearchers: Array.isArray(metadata.coResearchers) ? metadata.coResearchers : [],
        projectStaff: Array.isArray(metadata.projectStaff)
          ? metadata.projectStaff
          : (typeof metadata.projectStaff === 'string' && metadata.projectStaff.trim() ? [metadata.projectStaff.trim()] : []),
        compensationType: metadata.compensationType || 'Honoraria',
        implementingDepartment: metadata.implementingDepartment || '',
        title: metadata.title || '',
      }),
      amount: 0,
    });

    if (preserveApproved && existingReviewDescription) {
      itemsToInsert.push({
        budget_allocation_id: allocationId,
        category: 'OTHER',
        description: existingReviewDescription,
        amount: 0,
      });
    }

    if (itemsToInsert.length > 0) {
      const { error: linesErr } = await db.from('budget_line_items').insert(itemsToInsert);
      if (linesErr) throw linesErr;
    }

    // 5. Preserve original En Banc / Concept Proposal approved budget in concept_proposals.proposed_budget
    // Only backfill proposed_budget if it was previously null or zero so Step 8.2 Final Budget Sync Validator
    // can detect discrepancies between the En Banc approved budget and the submitted Line-Item Budget.
    if (conceptProposalId) {
      const { data: existingCp } = await db
        .from('concept_proposals')
        .select('id, proposed_budget')
        .eq('id', conceptProposalId)
        .maybeSingle();

      const hasExistingApprovedBudget = existingCp && Number(existingCp.proposed_budget) > 0;
      await db
        .from('concept_proposals')
        .update({
          ...(hasExistingApprovedBudget ? {} : { proposed_budget: totalAmount }),
          updated_at: new Date().toISOString(),
        })
        .eq('id', conceptProposalId);
    }

    return res.status(200).json({
      success: true,
      message: 'Project Line-Item Budget allocation submitted and saved to database successfully.',
      data: {
        allocationId,
        detailedProposalId,
        conceptProposalId,
        totalLineItemAmount: totalAmount,
        status: 'submitted',
        budgetPdfUrl: finalPdfUrl,
        itemsCount: libItems.length,
      },
    });
  } catch (err) {
    if (!err.status) console.error('Failed to submit budget allocation to database:', err);
    return res.status(err.status || 500).json({
      success: false,
      message: err.status ? err.message : 'Failed to record budget allocation in database.',
      ...(!err.status ? { error: err.message } : {}),
    });
  }
};

/**
 * Retrieve saved budget allocation by proposal ID
 */
const getBudgetAllocationByProposal = async (req, res) => {
  try {
    const { proposalId } = req.params;
    if (!proposalId) {
      return res.status(400).json({ success: false, message: 'Proposal ID is required.' });
    }

    const db = supabase.admin || req.scopedSupabase || supabase;
    let detailedProposal = null;

    if (isUuid(proposalId)) {
      const { data: directDp } = await db
        .from('detailed_proposals')
        .select('id, proponent_id, concept_proposal_id')
        .eq('id', proposalId)
        .maybeSingle();

      if (directDp) {
        detailedProposal = directDp;
      } else {
        const { data: cpDps } = await db
          .from('detailed_proposals')
          .select('id, proponent_id, concept_proposal_id')
          .eq('concept_proposal_id', proposalId)
          .order('updated_at', { ascending: false });

        if (cpDps && cpDps.length > 0) {
          detailedProposal = cpDps[0];
        }
      }
    }

    if (!detailedProposal) {
      return res.status(200).json({ success: true, data: null });
    }
    if (detailedProposal.proponent_id !== req.user.id) {
      const { data: actor, error } = await db.from('users').select('role').eq('id', req.user.id).maybeSingle();
      if (error) throw error;
      if (!['RPDU', 'ADMIN'].includes(actor?.role)) return res.status(200).json({ success: true, data: null });
    }
    const detailedProposalId = detailedProposal.id;

    const { data: allocs, error: aErr } = await db
      .from('budget_allocations')
      .select('*')
      .eq('detailed_proposal_id', detailedProposalId)
      .order('created_at', { ascending: false });

    const alloc = allocs && allocs.length > 0 ? allocs[0] : null;

    if (aErr || !alloc) {
      return res.status(200).json({ success: true, data: null });
    }

    const { data: lineItems = [] } = await db
      .from('budget_line_items')
      .select('*')
      .eq('budget_allocation_id', alloc.id);

    let metadata = null;
    let review = null;
    const reconstructedLibItems = [];

    for (const item of lineItems) {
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

    const signedPdfUrl = await ensureSignedBudgetPdfUrl(db, alloc.budget_pdf_url, [detailedProposalId, detailedProposal.concept_proposal_id, detailedProposal.proponent_id].filter(Boolean));
    const hasSignedPdf = Boolean(
      signedPdfUrl && !String(signedPdfUrl).includes('placeholder.wmsu.edu.ph')
    );
    const isApprovedRecord = Boolean(
      alloc.is_approved || review?.status === 'APPROVED' || review?.status === 'SIGNED'
    );
    const resolvedReviewStatus =
      review?.status === 'SIGNED' && hasSignedPdf
        ? 'SIGNED'
        : isApprovedRecord
        ? 'APPROVED'
        : 'PENDING';

    return res.status(200).json({
      success: true,
      data: {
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
        metadata,
        libItems: reconstructedLibItems,
      },
    });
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
 * List proponent's budget allocations
 */
const getMyBudgetAllocations = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized.' });
    }

    const db = supabase.admin || req.scopedSupabase || supabase;
    const { data: dps } = await db
      .from('detailed_proposals')
      .select('id, concept_proposal_id, concept:concept_proposals(id, title, call_id)')
      .eq('proponent_id', userId);

    if (!dps || dps.length === 0) {
      return res.status(200).json({ success: true, data: [] });
    }

    const dpIds = dps.map((d) => d.id);
    const { data: allocs = [] } = await db
      .from('budget_allocations')
      .select('*')
      .in('detailed_proposal_id', dpIds);

    return res.status(200).json({ success: true, data: allocs });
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
