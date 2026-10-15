const supabase = require('../../config/supabase');
const { getCallWindow, parseReopenDates, localDate, localTime, dayStart } = require('../../utils/callWindow');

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
  const memoVal = row.memo || row.memo_file_url || null;

  const proposals = Array.isArray(row.concept_proposals) ? row.concept_proposals : [];
  const submissionCount = row.submission_count ?? proposals.length;
  const acceptedCount = proposals.filter((p) => p.status === 'ACCEPTED' || p.status === 'PASSED').length;
  const underReviewCount = proposals.filter(
    (p) => p.status === 'SUBMITTED' || p.status === 'UNDER_REVIEW' || p.status === 'PENDING'
  ).length;
  const rejectedCount = proposals.filter((p) => p.status === 'REJECTED' || p.status === 'FAILED').length;

  return {
    id: row.id,
    code: `CALL-${start.getFullYear()}-${row.id.slice(0, 4).toUpperCase()}`,
    title: row.title,
    fiscalYear: Number(localDate(row.start_date).slice(0, 4)),
    startDate: row.start_date ? localDate(row.start_date) : '',
    endDate: row.end_date ? localDate(row.end_date) : '',
    startTime: row.start_date ? localTime(row.start_date) : '08:00',
    endTime: row.end_date ? localTime(row.end_date) : '17:00',
    ...getCallWindow(row),
    memo: memoVal,
    memoAttachment: memoVal,
    memoFileUrl: row.memo_file_url || null,
    description: row.description || '',
    maxBudgetPerProject: 500000,
    totalGrantBudget: 5000000,
    priorityTopics: Array.isArray(row.priority_topics) ? row.priority_topics : [],
    priorityAreas: Array.isArray(row.priority_topics) && row.priority_topics.length > 0
      ? row.priority_topics.flatMap((t) => Array.isArray(t.subtopics) ? t.subtopics : (t.subtopic ? [t.subtopic] : []))
      : (Array.isArray(row.priority_areas) ? row.priority_areas : []),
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
    updatedAt: row.updated_at || row.created_at || new Date().toISOString(),
    lastEditedAt: row.updated_at || null,
  };
};

// RLS can hide creator records and submissions belonging to other proponents.
// Resolve names and exact submission totals only for staff and visible calls.
const resolveCallSummaries = async (req, calls) => {
  const creatorIds = [...new Set(calls.map((call) => call.created_by).filter(Boolean))];
  if (!req.user || !supabase.admin || !calls.length) return calls;

  const { data: viewer, error: viewerError } = await supabase.admin
    .from('users')
    .select('role')
    .eq('id', req.user.id)
    .maybeSingle();
  if (viewerError) throw viewerError;
  if (!viewer || !['ADMIN', 'RPDU'].includes(viewer.role)) return calls;

  const totals = await Promise.all(calls.map(async (call) => {
    const { count, error } = await supabase.admin.from('concept_proposals')
      .select('id', { count: 'exact', head: true })
      .eq('call_id', call.id);
    if (error) throw error;
    return count ?? 0;
  }));

  const { data: creators, error } = creatorIds.length ? await supabase.admin
    .from('users')
    .select('id, first_name, middle_name, last_name, suffix')
    .in('id', creatorIds) : { data: [], error: null };
  if (error) throw error;

  const creatorsById = new Map((creators || []).map((creator) => [creator.id, creator]));
  return calls.map((call, index) => ({
    ...call,
    submission_count: totals[index],
    creator: creatorsById.get(call.created_by) || call.creator,
  }));
};

const callReadQuery = async (req) => {
  const publicRequest = !req.user;
  let staffRequest = false;
  if (req.user && supabase.admin) {
    const { data: viewer, error } = await supabase.admin.from('users').select('role').eq('id', req.user.id).maybeSingle();
    if (error) throw error;
    staffRequest = ['ADMIN', 'RPDU'].includes(viewer?.role);
  }
  const client = publicRequest || staffRequest ? (supabase.admin || supabase) : (req.scopedSupabase || supabase);
  const query = client.from('call_for_proposals').select(publicRequest
    ? 'id, title, description, start_date, end_date, status, created_at, memo, priority_topics, public_notice'
    : '*, concept_proposals(id, status), creator:users(id, first_name, middle_name, last_name, suffix, email, role)');
  // Public reads bypass account RLS only for these published announcement fields.
  return { query: publicRequest ? query.in('status', ['OPEN', 'CLOSED']) : query };
};

/**
 * GET /api/calls - List all calls for proposals with proposal count summaries
 */
const getCalls = async (req, res, next) => {
  try {
    const { data, error } = await (await callReadQuery(req)).query
      .order('created_at', { ascending: false });

    if (error) {
      return res.status(500).json({
        success: false,
        message: 'Failed to fetch calls for proposals',
        error: error.message,
      });
    }

    const formatted = (await resolveCallSummaries(req, data || [])).map(formatCall);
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
    const { data, error } = await (await callReadQuery(req)).query
      .eq('id', id)
      .single();

    if (error || !data) {
      return res.status(404).json({
        success: false,
        message: 'Call for proposals not found',
        error: error?.message,
      });
    }

    const [call] = await resolveCallSummaries(req, [data]);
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
    const { title, description, startDate, endDate, status, memo, memoAttachment, memoFileUrl, priorityTopics, priority_topics } = req.body;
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

    const todayStr = localDate(Date.now());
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

    const startIso = new Date(`${startDate}T00:00:00+08:00`).toISOString();
    const endIso = new Date(`${endDate}T23:59:59.999+08:00`).toISOString();
    const requestedStatus = mapStatusToDb(status);
    const dbStatus = requestedStatus === 'OPEN' && startDayStr > todayStr ? 'DRAFT' : requestedStatus;

    // Rule: Only 1 Call for Proposals can be OPEN at a time
    if (dbStatus === 'OPEN') {
      const { data: openCalls } = await client
        .from('call_for_proposals')
        .select('id, title')
        .eq('status', 'OPEN')
        .gte('end_date', dayStart())
        .limit(1);

      if (openCalls && openCalls.length > 0) {
        return res.status(400).json({
          success: false,
          message: `Only one Call for Proposals can be active at a time. "${openCalls[0].title}" is open or scheduled to open. Please close it first or save as DRAFT.`,
        });
      }
    }

    // Rule: Maximum 4 DRAFT calls allowed
    if (dbStatus === 'DRAFT') {
      const { data: draftCalls, count: draftCount } = await client
        .from('call_for_proposals')
        .select('id', { count: 'exact' })
        .eq('status', 'DRAFT');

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
    const { title, description, startDate, endDate, status, memo, memoAttachment, memoFileUrl, priorityTopics, priority_topics, publicNotice, public_notice, closureReason } = req.body;
    const memoVal = memo ?? memoAttachment ?? memoFileUrl;
    const topicsVal = priority_topics !== undefined ? priority_topics : priorityTopics;
    const noticeVal = public_notice !== undefined ? public_notice : (publicNotice !== undefined ? publicNotice : closureReason);

    const { data: existing, error: existingError } = await client.from('call_for_proposals')
      .select('*').eq('id', id).single();
    if (existingError || !existing) return res.status(404).json({ success: false, message: 'Call not found.' });
    const window = getCallWindow(existing);
    const changesDates = (startDate && startDate !== localDate(existing.start_date))
      || (endDate && endDate !== localDate(existing.end_date));
    if (String(existing.status).toUpperCase() === 'DRAFT' && status && mapStatusToDb(status) === 'OPEN') {
      return res.status(400).json({ success: false, message: 'Confirm the opening from Call for Proposals when the submission start date arrives.' });
    }
    if (window.status === 'CLOSED' && status && !['CLOSED', mapStatusToDb(existing.status)].includes(mapStatusToDb(status))) {
      return res.status(400).json({ success: false, message: 'Use Reopen Call to open a new submission window.' });
    }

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

    if (startDate || endDate) {
      const startDayStr = startDate ? String(startDate).split('T')[0] : localDate(existing.start_date);
      const endDayStr = endDate ? String(endDate).split('T')[0] : localDate(existing.end_date);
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
      updates.memo = memoVal === '' ? null : memoVal;
    }
    if (topicsVal !== undefined) {
      updates.priority_topics = topicsVal;
    }
    if (noticeVal !== undefined) {
      updates.public_notice = noticeVal.trim();
    }
    if (startDate && startDate !== localDate(existing.start_date)) {
      updates.start_date = new Date(`${startDate}T00:00:00+08:00`).toISOString();
    }
    if (endDate && endDate !== localDate(existing.end_date)) {
      updates.end_date = new Date(`${endDate}T23:59:59.999+08:00`).toISOString();
    }
    if (status) {
      let targetStatus = window.status === 'CLOSED' && !window.scheduledOpen ? 'CLOSED' : mapStatusToDb(status);
      if (targetStatus === 'OPEN' && (startDate || localDate(existing.start_date)) > localDate(Date.now())) targetStatus = 'DRAFT';
      updates.status = targetStatus;

      // Rule: Only 1 Call for Proposals can be OPEN at a time
      if (targetStatus === 'OPEN' && (!['OPEN', 'ACTIVE'].includes(String(existing.status).toUpperCase()) || changesDates)) {
        const { data: openCalls } = await client
          .from('call_for_proposals')
          .select('id, title')
          .eq('status', 'OPEN')
          .gte('end_date', dayStart())
          .neq('id', id)
          .limit(1);

        if (openCalls && openCalls.length > 0) {
          return res.status(400).json({
            success: false,
            message: `Only one Call for Proposals can be active at a time. "${openCalls[0].title}" is open or scheduled to open. Please close it first.`,
          });
        }
      }

      // Rule: Maximum 4 DRAFT calls allowed
      if (targetStatus === 'DRAFT') {
        const { data: draftCalls, count: draftCount } = await client
          .from('call_for_proposals')
          .select('id', { count: 'exact' })
          .eq('status', 'DRAFT')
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

    // Date edits do not reopen a manually closed or expired submission window.
    if (window.status === 'CLOSED' && !window.scheduledOpen) updates.status = 'CLOSED';
    if (updates.start_date && localDate(updates.start_date) > localDate(Date.now()) && existing.status === 'OPEN' && updates.status !== 'CLOSED') updates.status = 'DRAFT';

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
 * PATCH /api/calls/:id/reopen - Schedule a new submission window
 */
const reopenCall = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { newStartDate, newEndDate } = req.body || {};
    const client = supabase.admin || req.scopedSupabase || supabase;

    const { data: viewer, error: viewerError } = await client.from('users').select('role').eq('id', req.user.id).maybeSingle();
    if (viewerError) throw viewerError;
    if (!viewer || !['ADMIN', 'RPDU'].includes(viewer.role)) {
      return res.status(403).json({ success: false, message: 'RPDU or Admin access required.' });
    }
    const { data: existing, error: existingError } = await client.from('call_for_proposals').select('*').eq('id', id).single();
    if (existingError || !existing) return res.status(404).json({ success: false, message: 'Call not found.' });
    if (viewer.role !== 'ADMIN' && existing.created_by !== req.user.id) return res.status(403).json({ success: false, message: 'Only the call creator or an admin can reopen its submission window.' });
    const existingWindow = getCallWindow(existing);
    if (existingWindow.status !== 'CLOSED' || existingWindow.scheduledOpen) {
      return res.status(400).json({ success: false, message: 'Only a closed call can be reopened. Cancel a scheduled opening first.' });
    }
    let dates;
    try {
      dates = parseReopenDates(newStartDate, newEndDate);
    } catch (error) {
      return res.status(400).json({ success: false, message: error.message });
    }

    // Rule: Only 1 Call for Proposals can be OPEN at a time
    const { data: openCalls, error: openError } = await client
      .from('call_for_proposals')
      .select('id, title')
      .eq('status', 'OPEN')
      .gte('end_date', dayStart())
      .neq('id', id)
      .limit(1);

    if (openError) throw openError;
    if (openCalls && openCalls.length > 0) {
      return res.status(400).json({
        success: false,
        message: `Only one Call for Proposals can be active at a time. "${openCalls[0].title}" is open or scheduled to open. Please close it first.`,
      });
    }

    // Future windows wait for their creator's confirmation on or after the start date.
    const updates = { status: localDate(dates.start_date) > localDate(Date.now()) ? 'DRAFT' : 'OPEN', ...dates };

    const { data, error } = await client
      .from('call_for_proposals')
      .update(updates)
      .eq('id', id)
      .eq('status', existing.status)
      .eq('end_date', existing.end_date)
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
      message: 'New submission window saved successfully',
      data: formatCall(data),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/calls/:id/confirm-opening - Creator approves opening a due draft
 */
const confirmCallOpening = async (req, res, next) => {
  try {
    const client = supabase.admin || req.scopedSupabase || supabase;
    const { id } = req.params;
    const { data: call, error } = await client.from('call_for_proposals').select('*').eq('id', id).single();
    if (error || !call) return res.status(404).json({ success: false, message: 'Call not found.' });
    if (req.portalAccess.role !== 'ADMIN' && call.created_by !== req.user.id) return res.status(403).json({ success: false, message: 'Only the call creator or an admin can confirm its opening.' });
    if (call.status !== 'DRAFT') return res.status(409).json({ success: false, message: 'This call is no longer awaiting confirmation. Refresh the page.' });
    const today = localDate(Date.now());
    if (!Number.isFinite(Date.parse(call.start_date)) || !Number.isFinite(Date.parse(call.end_date))
      || localDate(call.start_date) > today || localDate(call.end_date) < today) {
      return res.status(400).json({ success: false, message: 'Opening can only be confirmed within the submission dates. Edit the dates if needed.' });
    }
    const { data: otherCalls, error: otherError } = await client.from('call_for_proposals').select('id, title')
      .eq('status', 'OPEN').gte('end_date', dayStart()).neq('id', id).limit(1);
    if (otherError) throw otherError;
    if (otherCalls?.length) return res.status(409).json({ success: false, message: `Close "${otherCalls[0].title}" before opening this call.` });
    const { data, error: updateError } = await client.from('call_for_proposals').update({ status: 'OPEN' })
      .eq('id', id).eq('status', 'DRAFT').eq('start_date', call.start_date).eq('end_date', call.end_date)
      .select('*, concept_proposals(id, status), creator:users(id, first_name, middle_name, last_name, suffix, email, role)').maybeSingle();
    if (updateError) throw updateError;
    if (!data) return res.status(409).json({ success: false, message: 'The call changed while confirming. Refresh and review it again.' });
    return res.json({ success: true, data: formatCall(data) });
  } catch (error) { next(error); }
};

/** DELETE /api/calls/:id - Delete call for proposals */
const deleteCall = async (req, res, next) => {
  try {
    const { id } = req.params;
    const client = supabase.admin || req.scopedSupabase || supabase;

    const { data: submissions, error: submissionsError } = await client.from('concept_proposals')
      .select('id').eq('call_id', id).limit(1);
    if (submissionsError) throw submissionsError;
    if (submissions?.length) {
      return res.status(409).json({ success: false, message: 'A call with existing submissions cannot be deleted. Close the window to preserve its submissions.' });
    }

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
  confirmCallOpening,
  deleteCall,
  formatCall,
};
