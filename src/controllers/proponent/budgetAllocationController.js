const supabase = require('../../config/supabase');

const isUuid = (str) => {
  return typeof str === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(str);
};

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
 * Upload base64 PDF to Supabase storage if provided
 */
const uploadBudgetPdf = async (db, detailedProposalId, pdfFile) => {
  if (!pdfFile || !pdfFile.dataUrl) return null;
  if (typeof pdfFile.dataUrl === 'string' && pdfFile.dataUrl.startsWith('http')) {
    return ensureSignedBudgetPdfUrl(db, pdfFile.dataUrl);
  }
  try {
    const matches = pdfFile.dataUrl.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
    if (!matches || matches.length !== 3) return null;

    const mimeType = matches[1];
    const base64Data = matches[2];
    const buffer = Buffer.from(base64Data, 'base64');
    const safeName = (pdfFile.name || 'budget.pdf').replace(/[^a-zA-Z0-9._-]/g, '_');
    const filePath = `budgets/${detailedProposalId}/${Date.now()}_${safeName}`;

    const { error: uploadErr } = await db.storage
      .from('proposals')
      .upload(filePath, buffer, {
        contentType: mimeType || 'application/pdf',
        upsert: true,
      });

    if (uploadErr) {
      console.warn('Storage upload error for budget PDF:', uploadErr.message);
      return null;
    }

    const { data: signedData, error: signErr } = await db.storage
      .from('proposals')
      .createSignedUrl(filePath, SIGNED_URL_TTL_SECONDS);

    if (signErr || !signedData?.signedUrl) {
      console.warn('Signed URL error for budget PDF:', signErr?.message);
      return null;
    }

    return signedData.signedUrl;
  } catch (err) {
    console.error('Failed to process and upload budget PDF:', err);
    return null;
  }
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
    const {
      proposalId,
      totalLineItemAmount,
      libItems = [],
      metadata = {},
      pdfFile = null,
    } = req.body;

    const totalAmount = Number(totalLineItemAmount) || 0;

    // 1. Upload PDF file if provided so URL can be used across proposal records
    let budgetPdfUrl = null;
    if (pdfFile) {
      budgetPdfUrl = await uploadBudgetPdf(db, proposalId || userId, pdfFile);
    }

    const defaultDocUrl = budgetPdfUrl || 'https://placeholder.wmsu.edu.ph/documents/budget-allocation-document.pdf';

    // 2. Resolve or Create detailed_proposals row
    let detailedProposalId = null;
    let conceptProposalId = null;

    if (isUuid(proposalId)) {
      // Check if proposalId is directly a detailed_proposals ID
      const { data: directDp } = await db
        .from('detailed_proposals')
        .select('id, concept_proposal_id')
        .eq('id', proposalId)
        .maybeSingle();

      if (directDp) {
        detailedProposalId = directDp.id;
        conceptProposalId = directDp.concept_proposal_id;
      } else {
        // Check if proposalId is a concept_proposals ID
        const { data: cp } = await db
          .from('concept_proposals')
          .select('id, proponent_id')
          .eq('id', proposalId)
          .maybeSingle();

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

    // Fallback: If not UUID or not found, associate with proponent's latest concept proposal or fallback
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

    // 3. Upsert budget_allocations row
    const { data: existingAlloc } = await db
      .from('budget_allocations')
      .select('id, budget_pdf_url, is_approved')
      .eq('detailed_proposal_id', detailedProposalId)
      .maybeSingle();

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
    console.error('Failed to submit budget allocation to database:', err);
    return res.status(500).json({
      success: false,
      message: 'Failed to record budget allocation in database.',
      error: err.message,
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
    let detailedProposalId = null;

    if (isUuid(proposalId)) {
      const { data: directDp } = await db
        .from('detailed_proposals')
        .select('id')
        .eq('id', proposalId)
        .maybeSingle();

      if (directDp) {
        detailedProposalId = directDp.id;
      } else {
        const { data: cpDps } = await db
          .from('detailed_proposals')
          .select('id')
          .eq('concept_proposal_id', proposalId)
          .order('updated_at', { ascending: false });

        if (cpDps && cpDps.length > 0) {
          detailedProposalId = cpDps[0].id;
        }
      }
    }

    if (!detailedProposalId) {
      return res.status(200).json({ success: true, data: null });
    }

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

    const signedPdfUrl = await ensureSignedBudgetPdfUrl(db, alloc.budget_pdf_url, alloc.id);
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
