const path = require('path');
const fs = require('fs');
const { randomUUID } = require('node:crypto');
const supabase = require('../../config/supabase');
const { getCallWindow } = require('../../utils/callWindow');
const { hasFailedScreening, SUBMISSION_LOCK_MESSAGE } = require('../../utils/portalAccess');

const MAX_TITLE_CHARS = 255;
const MIN_TITLE_CHARS = 5;
const DUPLICATE_TITLE_CODE = 'CONCEPT_PROPOSAL_TITLE_EXISTS';
const DUPLICATE_TITLE_MESSAGE = 'A concept proposal with this title already exists. Please use a different title.';
const TITLE_UNIQUE_INDEX = 'concept_proposals_title_unique';
const MAX_FILE_SIZE = 15 * 1024 * 1024; // 15MB

const titleExists = async (title) => {
  // Check all proponents and call windows; scoped RLS would hide other submissions.
  if (!supabase.admin) throw new Error('Title verification requires the backend service-role configuration.');
  const { data, error } = await supabase.admin.rpc('concept_proposal_title_exists', { proposal_title: title });
  if (error) throw error;
  return data === true;
};

const checkConceptProposalTitle = async (req, res, next) => {
  try {
    if (req.portalAccess?.role === 'PROPONENT' && req.portalAccess.submissionLocked) {
      return res.status(403).json({ success: false, code: 'PROPOSAL_SUBMISSION_LOCKED', message: SUBMISSION_LOCK_MESSAGE });
    }
    if (req.portalAccess?.role !== 'PROPONENT' || !req.portalAccess.submissionCallId) {
      return res.status(403).json({ success: false, message: 'Only eligible proponents can check proposal titles.' });
    }
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    if (title.length < MIN_TITLE_CHARS || title.length > MAX_TITLE_CHARS) {
      return res.status(400).json({ success: false, message: 'Proposal title must be between 5 and 255 characters.' });
    }
    return res.json({ success: true, available: !(await titleExists(title)) });
  } catch (error) { next(error); }
};

/**
 * Valid values for PostgreSQL enum agenda_category:
 * ('AGRICULTURE', 'HEALTH', 'EDUCATION', 'TECHNOLOGY', 'ENVIRONMENT', 'OTHER')
 */
const VALID_AGENDA_CATEGORIES = [
  'AGRICULTURE',
  'HEALTH',
  'EDUCATION',
  'TECHNOLOGY',
  'ENVIRONMENT',
  'OTHER',
];

/**
 * Maps arbitrary UI research agenda text to PostgreSQL enum agenda_category
 */
const mapResearchAgenda = (agenda) => {
  if (!agenda) return { category: 'OTHER', custom: null };
  const upper = String(agenda).trim().toUpperCase();

  if (VALID_AGENDA_CATEGORIES.includes(upper)) {
    return { category: upper, custom: null };
  }

  // Heuristic mapping for common descriptive agenda titles
  if (/AGRICULTUR|FARM|CROP|FISHER|FOOD/i.test(agenda)) {
    return { category: 'AGRICULTURE', custom: agenda };
  }
  if (/HEALTH|MEDIC|NURS|DISEASE|CLINIC/i.test(agenda)) {
    return { category: 'HEALTH', custom: agenda };
  }
  if (/EDUCAT|TEACH|PEDAGOGY|LEARN/i.test(agenda)) {
    return { category: 'EDUCATION', custom: agenda };
  }
  if (/TECH|AI|DIGITAL|COMPUT|SOFTWARE|SMART/i.test(agenda)) {
    return { category: 'TECHNOLOGY', custom: agenda };
  }
  if (/ENVIRON|CLIMATE|ECOLOG|BIODIVERS|CONSERV/i.test(agenda)) {
    return { category: 'ENVIRONMENT', custom: agenda };
  }

  return { category: 'OTHER', custom: agenda };
};

/**
 * Helper to upload buffer to Supabase Storage or save to local disk
 */
const saveFile = async (file, folder, client) => {
  const ext = path.extname(file.originalname).toLowerCase() || '.pdf';
  const cleanName = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeFilename = `${randomUUID()}_${cleanName}${ext}`;
  const filename = `${folder}/${safeFilename}`;

  // 1. Try uploading to Supabase Storage bucket 'concept-proposals'
  try {
    const storageClient = client || supabase;
    const { data: uploadData, error: uploadError } = await storageClient.storage
      .from('concept-proposals')
      .upload(filename, file.buffer, {
        contentType: file.mimetype,
        upsert: false,
      });

    if (!uploadError && uploadData) {
      const { data: publicUrlData } = storageClient.storage
        .from('concept-proposals')
        .getPublicUrl(filename);

      if (publicUrlData && publicUrlData.publicUrl) {
        return publicUrlData.publicUrl;
      }
    }
  } catch (storageErr) {
    console.warn('Supabase storage upload failed, saving to local disk fallback:', storageErr.message);
  }

  // 2. Local disk fallback
  const localDir = path.join(__dirname, '../../../public/uploads/concept-proposals');
  if (!fs.existsSync(localDir)) {
    fs.mkdirSync(localDir, { recursive: true });
  }

  const localFilePath = path.join(localDir, safeFilename);
  fs.writeFileSync(localFilePath, file.buffer);

  return `/uploads/concept-proposals/${safeFilename}`;
};

/**
 * POST /api/proponent/concept-proposals
 * Submit a concept proposal with title char limits and document size limits
 */
const submitConceptProposal = async (req, res, next) => {
  try {
    const userId = req.user.id;
    const client = req.scopedSupabase || supabase;

    const {
      call_id,
      callId,
      call_for_proposal_id,
      title,
      research_agenda,
      researchAgenda,
      custom_research_agenda,
      customResearchAgenda,
      proposed_budget,
      proposedBudget,
      concept_paper_file_url,
    } = req.body;

    const requestedCallId = call_id || callId || call_for_proposal_id;
    const targetCallId = req.portalAccess?.submissionCallId;
    if (req.portalAccess?.role === 'PROPONENT' && req.portalAccess.submissionLocked) {
      return res.status(403).json({ success: false, code: 'PROPOSAL_SUBMISSION_LOCKED', message: SUBMISSION_LOCK_MESSAGE });
    }
    if (req.portalAccess?.role !== 'PROPONENT' || !targetCallId) {
      return res.status(403).json({ success: false, message: 'Only eligible proponents can submit to an open Call for Proposals.' });
    }
    if (requestedCallId && requestedCallId !== targetCallId) {
      return res.status(400).json({ success: false, message: 'The selected submission window is no longer open. Refresh the page before submitting.' });
    }
    const rawTitle = typeof title === 'string' ? title.trim() : '';
    const rawAgenda = research_agenda || researchAgenda;
    const rawCustomAgenda = (custom_research_agenda || customResearchAgenda || '').trim();

    // ==========================================
    // 1. Title Validation & Character Limits
    // ==========================================
    if (!rawTitle) {
      return res.status(400).json({
        success: false,
        message: 'Concept proposal title is required.',
      });
    }

    if (rawTitle.length > MAX_TITLE_CHARS) {
      return res.status(400).json({
        success: false,
        message: `Proposal title exceeds the maximum limit of ${MAX_TITLE_CHARS} characters (received ${rawTitle.length} characters).`,
        maxChars: MAX_TITLE_CHARS,
        receivedChars: rawTitle.length,
      });
    }

    if (rawTitle.length < MIN_TITLE_CHARS) {
      return res.status(400).json({
        success: false,
        message: `Proposal title must be at least ${MIN_TITLE_CHARS} characters long.`,
      });
    }

    // Verify call exists in public.call_for_proposals
    const { data: callData, error: callErr } = await client
      .from('call_for_proposals')
      .select('id, title, status, start_date, end_date')
      .eq('id', targetCallId)
      .maybeSingle();

    if (callErr || !callData) {
      return res.status(404).json({
        success: false,
        message: 'The selected Call for Proposals does not exist or has been removed.',
      });
    }

    // Check the exact window again; never move a submission to a different call.
    const callStatus = getCallWindow(callData).status;
    if (!['OPEN', 'ACTIVE'].includes(callStatus)) {
      return res.status(400).json({
        success: false,
        message: 'This Call for Proposals is currently closed and not accepting new submissions.',
      });
    }

    // ==========================================
    // 3. Research Agenda Mapping
    // ==========================================
    if (!rawAgenda) {
      return res.status(400).json({
        success: false,
        message: 'Research agenda category is required.',
      });
    }

    const { category: mappedAgenda, custom: mappedCustom } = mapResearchAgenda(rawAgenda);
    let finalCustomAgenda = rawCustomAgenda || mappedCustom || null;
    if (finalCustomAgenda && finalCustomAgenda.length > 255) {
      finalCustomAgenda = finalCustomAgenda.slice(0, 255);
    }

    // ==========================================
    // 4. Proposed Budget Handling
    // ==========================================
    let budgetValue = 0;
    const rawBudget = proposed_budget ?? proposedBudget;
    if (rawBudget !== undefined && rawBudget !== null && rawBudget !== '') {
      const parsed = parseFloat(String(rawBudget).replace(/[^0-9.-]/g, ''));
      if (isNaN(parsed) || parsed < 0) {
        return res.status(400).json({
          success: false,
          message: 'Proposed budget must be a valid positive number.',
        });
      }
      budgetValue = parsed;
    }

    if (await titleExists(rawTitle)) {
      return res.status(409).json({ success: false, code: DUPLICATE_TITLE_CODE, message: DUPLICATE_TITLE_MESSAGE });
    }

    // ==========================================
    // 5. Document Handling & Size Limits
    // ==========================================
    const files = req.files || {};
    const conceptFile =
      (files.concept_paper_file && files.concept_paper_file[0]) ||
      (files.conceptPaperFile && files.conceptPaperFile[0]) ||
      null;

    const endorsementFile =
      (files.endorsement_file && files.endorsement_file[0]) ||
      (files.endorsementFile && files.endorsementFile[0]) ||
      null;

    // Validate before storing either document; a URL cannot establish PDF content.
    if (!endorsementFile) {
      return res.status(400).json({ success: false, code: 'ENDORSEMENT_PDF_REQUIRED', message: 'Please upload your Dean Endorsement Form as a PDF file (max 15 MB).' });
    }
    if (path.extname(endorsementFile.originalname).toLowerCase() !== '.pdf'
      || endorsementFile.mimetype !== 'application/pdf'
      || !Buffer.isBuffer(endorsementFile.buffer)
      || endorsementFile.buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
      return res.status(400).json({ success: false, code: 'INVALID_FILE_TYPE', message: 'The Dean Endorsement Form must be a PDF document. Please upload the original PDF file.' });
    }
    if (endorsementFile.size > MAX_FILE_SIZE) {
      return res.status(400).json({ success: false, code: 'LIMIT_FILE_SIZE', message: 'Endorsement PDF must not exceed 15 MB.' });
    }

    let finalConceptUrl = concept_paper_file_url || null;

    // Validate Concept Paper Document
    if (conceptFile) {
      if (conceptFile.size > MAX_FILE_SIZE) {
        return res.status(400).json({
          success: false,
          message: `Concept paper document exceeds the ${MAX_FILE_SIZE / (1024 * 1024)}MB size limit.`,
          file: conceptFile.originalname,
          sizeMb: (conceptFile.size / (1024 * 1024)).toFixed(2),
        });
      }
      finalConceptUrl = await saveFile(conceptFile, `calls/${targetCallId}/concepts`, client);
    }

    if (!finalConceptUrl) {
      return res.status(400).json({
        success: false,
        message: 'Concept proposal document (concept_paper_file) is required.',
      });
    }

    const finalEndorsementUrl = await saveFile(endorsementFile, `calls/${targetCallId}/endorsements`, client);

    // ==========================================
    // 6. Insert Into public.concept_proposals
    // ==========================================
    // A staff decision may have changed while the documents were uploading.
    if (await hasFailedScreening(supabase.admin || client, userId)) {
      return res.status(403).json({ success: false, code: 'PROPOSAL_SUBMISSION_LOCKED', message: SUBMISSION_LOCK_MESSAGE });
    }
    const { data: currentCall, error: currentCallError } = await client.from('call_for_proposals')
      .select('id, status, start_date, end_date').eq('id', targetCallId).maybeSingle();
    if (currentCallError) throw currentCallError;
    if (!currentCall || getCallWindow(currentCall).status !== 'OPEN') {
      return res.status(400).json({ success: false, message: 'This submission window closed before your proposal was saved. No proposal was submitted.' });
    }
    const insertPayload = {
      call_id: targetCallId,
      proponent_id: userId,
      title: rawTitle,
      research_agenda: mappedAgenda,
      custom_research_agenda: finalCustomAgenda,
      proposed_budget: budgetValue,
      concept_paper_file_url: finalConceptUrl,
      endorsement_file_url: finalEndorsementUrl,
      status: 'SUBMITTED',
      submitted_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const { data: insertedProposal, error: insertErr } = await client
      .from('concept_proposals')
      .insert(insertPayload)
      .select('*, call:call_for_proposals(id, title, status, start_date, end_date), proponent:users(id, first_name, last_name, email, departments:department_id(name))')
      .single();

    if (insertErr) {
      if (insertErr.code === '23505' && String(insertErr.message).includes(TITLE_UNIQUE_INDEX)) {
        return res.status(409).json({ success: false, code: DUPLICATE_TITLE_CODE, message: DUPLICATE_TITLE_MESSAGE });
      }
      console.error('Error inserting concept proposal:', insertErr);
      return res.status(500).json({
        success: false,
        message: 'Failed to record concept proposal submission in database.',
        error: insertErr.message,
      });
    }

    return res.status(201).json({
      success: true,
      message: 'Concept proposal successfully submitted.',
      data: insertedProposal,
    });
  } catch (err) {
    console.error('Unexpected error in submitConceptProposal:', err);
    return res.status(500).json({
      success: false,
      message: 'Internal server error while processing concept proposal.',
      error: err.message,
    });
  }
};

/**
 * GET /api/proponent/concept-proposals
 * Retrieve list of concept proposals submitted by current proponent
 */
const getMyProposals = async (req, res, next) => {
  try {
    const userId = req.user.id;
    const client = req.scopedSupabase || supabase;

    let query = client
      .from('concept_proposals')
      .select('*, call:call_for_proposals(id, title, status, start_date, end_date), proponent:users(first_name, last_name, email, departments:department_id(name)), preliminary_screenings(decision, rejection_reason, reviewed_at)')
      .eq('proponent_id', userId)
      .order('submitted_at', { ascending: false });
    const callId = req.query?.call_id || req.query?.call_for_proposal_id;
    if (callId) {
      if (!req.portalAccess.accessibleCallIds.includes(callId)) {
        return res.status(403).json({ success: false, message: 'You do not have access to this submission window.' });
      }
      query = query.eq('call_id', callId);
    } else {
      query = query.in('call_id', req.portalAccess.accessibleCallIds);
    }
    const { data, error } = await query;

    if (error) {
      return res.status(500).json({
        success: false,
        message: 'Failed to fetch proponent concept proposals.',
        error: error.message,
      });
    }

    return res.status(200).json({
      success: true,
      count: data ? data.length : 0,
      data: data || [],
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: 'Internal server error fetching concept proposals.',
      error: err.message,
    });
  }
};

/**
 * GET /api/proponent/concept-proposals/:id
 * Retrieve single proposal by ID
 */
const getProposalById = async (req, res, next) => {
  try {
    const userId = req.user.id;
    const { id } = req.params;
    const client = req.scopedSupabase || supabase;

    let query = client
      .from('concept_proposals')
      .select('*, call:call_for_proposals(id, title, status, start_date, end_date), proponent:users(id, first_name, last_name, email, role, departments:department_id(name)), preliminary_screenings(decision, rejection_reason, reviewed_at)')
      .eq('id', id);
    if (!['ADMIN', 'RPDU'].includes(req.portalAccess?.role)) query = query.eq('proponent_id', userId);
    if (req.portalAccess?.role === 'PROPONENT') query = query.in('call_id', req.portalAccess.accessibleCallIds);
    const { data, error } = await query.maybeSingle();

    if (error) {
      return res.status(500).json({
        success: false,
        message: 'Error retrieving proposal details.',
        error: error.message,
      });
    }

    if (!data) {
      return res.status(404).json({
        success: false,
        message: 'Concept proposal not found.',
      });
    }

    return res.status(200).json({
      success: true,
      data,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: 'Internal server error fetching proposal.',
      error: err.message,
    });
  }
};

module.exports = {
  checkConceptProposalTitle,
  submitConceptProposal,
  getMyProposals,
  getProposalById,
  MAX_TITLE_CHARS,
  MAX_FILE_SIZE,
};
