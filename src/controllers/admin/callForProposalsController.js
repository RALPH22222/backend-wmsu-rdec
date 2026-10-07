const supabase = require('../../config/supabase');

/**
 * Maps incoming UI status strings to DB enum call_status: ('DRAFT', 'OPEN', 'CLOSED')
 */
const mapStatusToDb = (status) => {
  if (!status) return 'OPEN';
  const upper = String(status).toUpperCase();
  if (upper === 'ACTIVE' || upper === 'OPEN' || upper === 'UPCOMING') return 'OPEN';
  if (upper === 'CLOSED') return 'CLOSED';
  if (upper === 'DRAFT') return 'DRAFT';
  return 'OPEN';
};

/**
 * Normalizes a database row from public.call_for_proposals into frontend CallForProposals object
 */
const formatCall = (row) => {
  const start = new Date(row.start_date);
  const end = new Date(row.end_date);

  const dbStatus = row.status ? String(row.status).toUpperCase() : 'OPEN';
  const memoVal = row.memo || row.memo_file_url || null;

  const proposals = Array.isArray(row.concept_proposals) ? row.concept_proposals : [];
  const submissionCount = proposals.length;
  const acceptedCount = proposals.filter((p) => p.status === 'ACCEPTED' || p.status === 'PASSED').length;
  const underReviewCount = proposals.filter(
    (p) => p.status === 'SUBMITTED' || p.status === 'UNDER_REVIEW' || p.status === 'PENDING'
  ).length;
  const rejectedCount = proposals.filter((p) => p.status === 'REJECTED' || p.status === 'FAILED').length;

  return {
    id: row.id,
    code: `CALL-${start.getFullYear()}-${row.id.slice(0, 4).toUpperCase()}`,
    title: row.title,
    fiscalYear: start.getFullYear(),
    startDate: row.start_date ? row.start_date.split('T')[0] : '',
    endDate: row.end_date ? row.end_date.split('T')[0] : '',
    startTime: row.start_date && row.start_date.includes('T') ? row.start_date.split('T')[1].slice(0, 5) : '08:00',
    endTime: row.end_date && row.end_date.includes('T') ? row.end_date.split('T')[1].slice(0, 5) : '17:00',
    status: dbStatus,
    rawStatus: dbStatus,
    memo: memoVal,
    memoAttachment: memoVal,
    memoFileUrl: row.memo_file_url || null,
    description: row.description || '',
    maxBudgetPerProject: 500000,
    totalGrantBudget: 5000000,
    priorityTopics: Array.isArray(row.priority_topics) ? row.priority_topics : [],
    priorityAreas: Array.isArray(row.priority_topics) && row.priority_topics.length > 0
      ? row.priority_topics.flatMap((t) => Array.isArray(t.subtopics) ? t.subtopics : (t.subtopic ? [t.subtopic] : []))
      : [
        'Biology',
        'Chemistry',
        'Physics',
        'Mathematics',
        'Food Security',
        'Conservation and Protection',
      ],
    eligibleRoles: ['Regular Faculty', 'Tenured Research Staff', 'College Deans'],
    requiredForms: ['Concept Proposal Form', 'Dean Endorsement Letter', 'Curriculum Vitae'],
    submissionCount,
    acceptedCount,
    underReviewCount,
    rejectedCount,
    publicNotice: row.public_notice || row.closure_reason || null,
    closureReason: row.public_notice || row.closure_reason || null,
    createdBy: row.created_by || null,
    creatorName: (() => {
      if (row.creator_name) return row.creator_name;
      if (row.creator) {
        const c = Array.isArray(row.creator) ? row.creator[0] : row.creator;
        if (c) {
          const fullName = [c.first_name, c.middle_name, c.last_name, c.suffix].filter(Boolean).join(' ').trim();
          return fullName || c.email || c.name || null;
        }
      }
      return null;
    })(),
    creator: row.creator || null,
    createdAt: row.created_at || new Date().toISOString(),
    updatedAt: row.created_at || new Date().toISOString(),
  };
};

// The viewer can read a call while RLS hides its creator's user record.
// Resolve only names attached to visible calls, after checking the viewer's role.
const resolveCallCreators = async (req, calls) => {
  const creatorIds = [...new Set(calls.map((call) => call.created_by).filter(Boolean))];
  if (!req.user || !supabase.admin || !creatorIds.length) return calls;

  const { data: viewer, error: viewerError } = await supabase.admin
    .from('users')
    .select('role')
    .eq('id', req.user.id)
    .maybeSingle();
  if (viewerError) throw viewerError;
  if (!viewer || !['ADMIN', 'RPDU'].includes(viewer.role)) return calls;

  const { data: creators, error } = await supabase.admin
    .from('users')
    .select('id, first_name, middle_name, last_name, suffix')
    .in('id', creatorIds);
  if (error) throw error;

  const creatorsById = new Map((creators || []).map((creator) => [creator.id, creator]));
  return calls.map((call) => ({ ...call, creator: creatorsById.get(call.created_by) || call.creator }));
};

/**
 * GET /api/calls - List all calls for proposals with proposal count summaries
 */
const getCalls = async (req, res, next) => {
  try {
    const client = req.scopedSupabase || supabase;
    const { data, error } = await client
      .from('call_for_proposals')
      .select('*, concept_proposals(id, status), creator:users(id, first_name, middle_name, last_name, suffix, email, role)')
      .order('created_at', { ascending: false });

    if (error) {
      return res.status(500).json({
        success: false,
        message: 'Failed to fetch calls for proposals',
        error: error.message,
      });
    }

    const formatted = (await resolveCallCreators(req, data || [])).map(formatCall);
    return res.json({ success: true, data: formatted });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/calls/:id - Get single call for proposals
 */
const getCallById = async (req, res, next) => {
  try {
    const { id } = req.params;
    const client = req.scopedSupabase || supabase;
    const { data, error } = await client
      .from('call_for_proposals')
      .select('*, concept_proposals(id, status), creator:users(id, first_name, middle_name, last_name, suffix, email, role)')
      .eq('id', id)
      .single();

    if (error || !data) {
      return res.status(404).json({
        success: false,
        message: 'Call for proposals not found',
        error: error?.message,
      });
    }

    const [call] = await resolveCallCreators(req, [data]);
    return res.json({ success: true, data: formatCall(call) });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/calls - Create a new call for proposals
 */
const createCall = async (req, res, next) => {
  try {
    const client = supabase.admin || req.scopedSupabase || supabase;
    const { title, description, startDate, endDate, startTime, endTime, status, memo, memoAttachment, memoFileUrl, priorityTopics, priority_topics } = req.body;
    const memoVal = memo || memoAttachment || memoFileUrl || null;
    const topicsVal = priority_topics || priorityTopics || null;

    if (!title || !startDate || !endDate) {
      return res.status(400).json({
        success: false,
        message: 'Title, start date, and end date are required.',
      });
    }

    const cleanTitle = title.trim();
    if (cleanTitle.length > 150) {
      return res.status(400).json({
        success: false,
        message: 'Call title cannot exceed 150 characters.',
      });
    }

    if (description && description.trim().length > 2000) {
      return res.status(400).json({
        success: false,
        message: 'Call description cannot exceed 2000 characters.',
      });
    }

    const todayStr = new Date().toISOString().split('T')[0];
    const startDayStr = String(startDate).split('T')[0];
    if (startDayStr < todayStr) {
      return res.status(400).json({
        success: false,
        message: 'Submission start date must be today or a future date.',
      });
    }

    const endDayStr = String(endDate).split('T')[0];
    if (endDayStr < startDayStr) {
      return res.status(400).json({
        success: false,
        message: 'Submission end date cannot be earlier than start date.',
      });
    }

    const startIso = new Date(`${startDate}T${startTime || '08:00'}:00`).toISOString();
    const endIso = new Date(`${endDate}T${endTime || '17:00'}:00`).toISOString();
    const dbStatus = mapStatusToDb(status);

    // Rule: Only 1 Call for Proposals can be OPEN at a time
    if (dbStatus === 'OPEN') {
      const { data: openCalls } = await client
        .from('call_for_proposals')
        .select('id, title')
        .in('status', ['OPEN', 'ACTIVE', 'open', 'active'])
        .limit(1);

      if (openCalls && openCalls.length > 0) {
        return res.status(400).json({
          success: false,
          message: `Only one Call for Proposals can be active at a time. "${openCalls[0].title}" is currently open. Please close it first or save as DRAFT.`,
        });
      }
    }

    // Rule: Maximum 4 DRAFT calls allowed
    if (dbStatus === 'DRAFT') {
      const { data: draftCalls, count: draftCount } = await client
        .from('call_for_proposals')
        .select('id', { count: 'exact' })
        .in('status', ['DRAFT', 'draft']);

      const totalDrafts = typeof draftCount === 'number' ? draftCount : (draftCalls?.length || 0);
      if (totalDrafts >= 4) {
        return res.status(400).json({
          success: false,
          message: 'Maximum limit of 4 draft calls reached. Please publish, delete, or edit an existing draft.',
        });
      }
    }

    const payload = {
      title: cleanTitle,
      description: description ? description.trim() : null,
      start_date: startIso,
      end_date: endIso,
      status: dbStatus,
      created_by: req.user?.id || null,
    };

    if (memoVal) {
      payload.memo = memoVal;
    }

    if (topicsVal) {
      payload.priority_topics = topicsVal;
    }

    let insertRes = await client
      .from('call_for_proposals')
      .insert(payload)
      .select('*, concept_proposals(id, status), creator:users(id, first_name, middle_name, last_name, suffix, email, role)')
      .single();

    // If memo or priority_topics columns don't exist yet in PostgreSQL, retry gracefully
    if (insertRes.error && insertRes.error.message && (insertRes.error.message.includes('memo') || insertRes.error.message.includes('priority_topics'))) {
      if (insertRes.error.message.includes('memo')) {
        delete payload.memo;
      }
      if (insertRes.error.message.includes('priority_topics')) {
        delete payload.priority_topics;
      }
      insertRes = await client
        .from('call_for_proposals')
        .insert(payload)
        .select('*, concept_proposals(id, status), creator:users(id, first_name, middle_name, last_name, suffix, email, role)')
        .single();
    }

    const { data, error } = insertRes;

    if (error) {
      return res.status(500).json({
        success: false,
        message: 'Failed to create call for proposals',
        error: error.message,
      });
    }

    // Sync to relational priority_topics table if present
    if (data && topicsVal && Array.isArray(topicsVal)) {
      const flatRows = [];
      for (const t of topicsVal) {
        if (Array.isArray(t.subtopics)) {
          for (const sub of t.subtopics) {
            flatRows.push({ call_id: data.id, topic: t.topic, subtopic: sub });
          }
        } else if (t.topic && t.subtopic) {
          flatRows.push({ call_id: data.id, topic: t.topic, subtopic: t.subtopic });
        }
      }
      if (flatRows.length > 0) {
        try {
          await client.from('priority_topics').insert(flatRows);
        } catch { }
      }
    }

    return res.status(201).json({
      success: true,
      message: 'Call for proposals created successfully',
      data: formatCall(data),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * PUT /api/calls/:id - Update existing call for proposals
 */
const updateCall = async (req, res, next) => {
  try {
    const { id } = req.params;
    const client = supabase.admin || req.scopedSupabase || supabase;
    const { title, description, startDate, endDate, startTime, endTime, status, memo, memoAttachment, memoFileUrl, priorityTopics, priority_topics, publicNotice, public_notice, closureReason } = req.body;
    const memoVal = memo || memoAttachment || memoFileUrl;
    const topicsVal = priority_topics !== undefined ? priority_topics : priorityTopics;
    const noticeVal = public_notice !== undefined ? public_notice : (publicNotice !== undefined ? publicNotice : closureReason);

    if (title && title.trim().length > 150) {
      return res.status(400).json({
        success: false,
        message: 'Call title cannot exceed 150 characters.',
      });
    }

    if (description && description.trim().length > 2000) {
      return res.status(400).json({
        success: false,
        message: 'Call description cannot exceed 2000 characters.',
      });
    }

    if (noticeVal && noticeVal.trim().length > 500) {
      return res.status(400).json({
        success: false,
        message: 'Public notice cannot exceed 500 characters.',
      });
    }

    if (startDate && endDate) {
      const startDayStr = String(startDate).split('T')[0];
      const endDayStr = String(endDate).split('T')[0];
      if (endDayStr < startDayStr) {
        return res.status(400).json({
          success: false,
          message: 'Submission end date cannot be earlier than start date.',
        });
      }
    }

    const updates = {};
    if (title) updates.title = title.trim();
    if (description !== undefined) updates.description = description ? description.trim() : null;
    if (memoVal !== undefined) {
      updates.memo = memoVal;
    }
    if (topicsVal !== undefined) {
      updates.priority_topics = topicsVal;
    }
    if (noticeVal !== undefined) {
      updates.public_notice = noticeVal.trim();
    }
    if (startDate) {
      updates.start_date = new Date(`${startDate}T${startTime || '08:00'}:00`).toISOString();
    }
    if (endDate) {
      updates.end_date = new Date(`${endDate}T${endTime || '17:00'}:00`).toISOString();
    }
    if (status) {
      const targetStatus = mapStatusToDb(status);
      updates.status = targetStatus;

      // Rule: Only 1 Call for Proposals can be OPEN at a time
      if (targetStatus === 'OPEN') {
        const { data: openCalls } = await client
          .from('call_for_proposals')
          .select('id, title')
          .in('status', ['OPEN', 'ACTIVE', 'open', 'active'])
          .neq('id', id)
          .limit(1);

        if (openCalls && openCalls.length > 0) {
          return res.status(400).json({
            success: false,
            message: `Only one Call for Proposals can be active at a time. "${openCalls[0].title}" is currently open. Please close it first.`,
          });
        }
      }

      // Rule: Maximum 4 DRAFT calls allowed
      if (targetStatus === 'DRAFT') {
        const { data: draftCalls, count: draftCount } = await client
          .from('call_for_proposals')
          .select('id', { count: 'exact' })
          .in('status', ['DRAFT', 'draft'])
          .neq('id', id);

        const totalDrafts = typeof draftCount === 'number' ? draftCount : (draftCalls?.length || 0);
        if (totalDrafts >= 4) {
          return res.status(400).json({
            success: false,
            message: 'Maximum limit of 4 draft calls reached. Please publish, delete, or edit an existing draft.',
          });
        }
      }
    }

    let updateRes = await client
      .from('call_for_proposals')
      .update(updates)
      .eq('id', id)
      .select('*, concept_proposals(id, status), creator:users(id, first_name, middle_name, last_name, suffix, email, role)')
      .single();

    if (updateRes.error && updateRes.error.message && (updateRes.error.message.includes('memo') || updateRes.error.message.includes('priority_topics') || updateRes.error.message.includes('public_notice') || updateRes.error.message.includes('closure_reason'))) {
      if (updateRes.error.message.includes('memo')) {
        delete updates.memo;
      }
      if (updateRes.error.message.includes('priority_topics')) {
        delete updates.priority_topics;
      }
      if (updateRes.error.message.includes('public_notice')) {
        delete updates.public_notice;
        if (noticeVal) updates.closure_reason = noticeVal;
      }
      updateRes = await client
        .from('call_for_proposals')
        .update(updates)
        .eq('id', id)
        .select('*, concept_proposals(id, status), creator:users(id, first_name, middle_name, last_name, suffix, email, role)')
        .single();

      if (updateRes.error && updateRes.error.message && updateRes.error.message.includes('closure_reason')) {
        delete updates.closure_reason;
        updateRes = await client
          .from('call_for_proposals')
          .update(updates)
          .eq('id', id)
          .select('*, concept_proposals(id, status), creator:users(id, first_name, middle_name, last_name, suffix, email, role)')
          .single();
      }
    }

    const { data, error } = updateRes;

    if (error) {
      return res.status(500).json({
        success: false,
        message: 'Failed to update call for proposals',
        error: error.message,
      });
    }

    // Sync to relational priority_topics table if present
    if (data && topicsVal !== undefined && Array.isArray(topicsVal)) {
      try {
        await client.from('priority_topics').delete().eq('call_id', id);
        const flatRows = [];
        for (const t of topicsVal) {
          if (Array.isArray(t.subtopics)) {
            for (const sub of t.subtopics) {
              flatRows.push({ call_id: id, topic: t.topic, subtopic: sub });
            }
          } else if (t.topic && t.subtopic) {
            flatRows.push({ call_id: id, topic: t.topic, subtopic: t.subtopic });
          }
        }
        if (flatRows.length > 0) {
          await client.from('priority_topics').insert(flatRows);
        }
      } catch { }
    }

    return res.json({
      success: true,
      message: 'Call for proposals updated successfully',
      data: formatCall(data),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * PATCH /api/calls/:id/close - Close active submission window with Public Notice
 */
const closeCall = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { reason, closureReason, publicNotice, public_notice } = req.body || {};
    const rawNotice = public_notice || publicNotice || closureReason || reason || 'Submission window officially closed by RPDU Administration.';
    const noticeVal = String(rawNotice).trim();

    if (noticeVal.length > 500) {
      return res.status(400).json({
        success: false,
        message: 'Public notice cannot exceed 500 characters.',
      });
    }

    const client = supabase.admin || req.scopedSupabase || supabase;

    const updates = {
      status: 'CLOSED',
      public_notice: noticeVal,
    };

    let updateRes = await client
      .from('call_for_proposals')
      .update(updates)
      .eq('id', id)
      .select('*, concept_proposals(id, status), creator:users(id, first_name, middle_name, last_name, suffix, email, role)')
      .single();

    // Graceful fallback if public_notice or closure_reason columns don't exist yet in PostgreSQL
    if (updateRes.error && updateRes.error.message && (updateRes.error.message.includes('public_notice') || updateRes.error.message.includes('closure_reason'))) {
      if (updateRes.error.message.includes('public_notice')) {
        delete updates.public_notice;
        updates.closure_reason = noticeVal;
      }
      updateRes = await client
        .from('call_for_proposals')
        .update(updates)
        .eq('id', id)
        .select('*, concept_proposals(id, status), creator:users(id, first_name, middle_name, last_name, suffix, email, role)')
        .single();

      if (updateRes.error && updateRes.error.message && updateRes.error.message.includes('closure_reason')) {
        delete updates.closure_reason;
        updateRes = await client
          .from('call_for_proposals')
          .update(updates)
          .eq('id', id)
          .select('*, concept_proposals(id, status), creator:users(id, first_name, middle_name, last_name, suffix, email, role)')
          .single();
      }
    }

    const { data, error } = updateRes;

    if (error) {
      return res.status(500).json({
        success: false,
        message: 'Failed to close call window',
        error: error.message,
      });
    }

    return res.json({
      success: true,
      message: 'Call window closed successfully',
      data: formatCall(data),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * PATCH /api/calls/:id/reopen - Reopen submission window with new deadline
 */
const reopenCall = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { newEndDate } = req.body;
    const client = supabase.admin || req.scopedSupabase || supabase;

    // Rule: Only 1 Call for Proposals can be OPEN at a time
    const { data: openCalls } = await client
      .from('call_for_proposals')
      .select('id, title')
      .in('status', ['OPEN', 'ACTIVE', 'open', 'active'])
      .neq('id', id)
      .limit(1);

    if (openCalls && openCalls.length > 0) {
      return res.status(400).json({
        success: false,
        message: `Only one Call for Proposals can be active at a time. "${openCalls[0].title}" is currently open. Please close it first.`,
      });
    }

    const updates = { status: 'OPEN' };
    if (newEndDate) {
      updates.end_date = new Date(`${newEndDate}T17:00:00`).toISOString();
    }

    const { data, error } = await client
      .from('call_for_proposals')
      .update(updates)
      .eq('id', id)
      .select('*, concept_proposals(id, status), creator:users(id, first_name, middle_name, last_name, suffix, email, role)')
      .single();

    if (error) {
      return res.status(500).json({
        success: false,
        message: 'Failed to reopen call window',
        error: error.message,
      });
    }

    return res.json({
      success: true,
      message: 'Call window reopened successfully',
      data: formatCall(data),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * DELETE /api/calls/:id - Delete call for proposals
 */
const deleteCall = async (req, res, next) => {
  try {
    const { id } = req.params;
    const client = supabase.admin || req.scopedSupabase || supabase;

    const { error } = await client
      .from('call_for_proposals')
      .delete()
      .eq('id', id);

    if (error) {
      return res.status(500).json({
        success: false,
        message: 'Failed to delete call for proposals',
        error: error.message,
      });
    }

    return res.json({
      success: true,
      message: 'Call for proposals deleted successfully',
      data: { id },
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getCalls,
  getCallById,
  createCall,
  updateCall,
  closeCall,
  reopenCall,
  deleteCall,
  formatCall,
};
