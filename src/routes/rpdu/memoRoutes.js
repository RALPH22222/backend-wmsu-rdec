const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('node:crypto');
const multer = require('multer');
const { requireAuth } = require('../../middlewares/auth/requireAuth');
const { requireRole } = require('../../middlewares/auth/requireRole');
const supabase = require('../../config/supabase');
const { INTERNAL_MEMO_TEMPLATES, generateInternalMemo, renderInternalMemoDocx, DOCX_MIME } = require('../../services/internalMemo');
const { manilaDate } = require('../../services/actionSheetDocx');

const router = express.Router();

// Ensure upload directory exists
const UPLOADS_DIR = path.resolve(__dirname, '../../../public/uploads/memos');
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

// Multer memory storage for uploaded memos (buffers uploaded directly to Supabase Storage)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 }, // 25 MB
  fileFilter: (req, file, cb) => {
    const allowed = ['.pdf'];
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (allowed.includes(ext)) {
      cb(null, true);
    } else {
      cb(Object.assign(new Error('Invalid file format. Only PDF memorandums are permitted.'), { status: 400 }));
    }
  },
});

const SIGNED_URL_TTL_SECONDS = 60 * 60 * 24 * 365 * 5; // 5 years, matches pipelineStorage & contractRoutes

/**
 * Uploads a memo file to Supabase Storage bucket 'proposals' under 'memorandums/'
 * and returns a long-lived signed URL. Falls back to local disk if storage is unreachable.
 */
async function uploadMemoFile(file) {
  const ext = path.extname(file.originalname || '').toLowerCase() || '.pdf';
  const cleanBase = path.basename(file.originalname || 'memo', ext).replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeFilename = `${crypto.randomUUID()}_${cleanBase}${ext}`;
  const storagePath = `memorandums/${safeFilename}`;

  const client = supabase.admin || supabase;

  try {
    const { error: uploadError } = await client.storage
      .from('proposals')
      .upload(storagePath, file.buffer, {
        contentType: file.mimetype || 'application/octet-stream',
        upsert: true,
      });

    if (!uploadError) {
      const { data: signedData, error: signError } = await client.storage
        .from('proposals')
        .createSignedUrl(storagePath, SIGNED_URL_TTL_SECONDS);

      if (!signError && signedData?.signedUrl) {
        return signedData.signedUrl;
      }
    } else {
      console.warn('Supabase storage upload failed, falling back to local disk:', uploadError.message);
    }
  } catch (storageErr) {
    console.warn('Supabase storage exception, falling back to local disk:', storageErr.message);
  }

  // Fallback: write to local disk
  const localFilename = safeFilename;
  const localFilePath = path.join(UPLOADS_DIR, localFilename);
  fs.writeFileSync(localFilePath, file.buffer);
  return `/uploads/memos/${localFilename}`;
}

async function removeMemoFile(fileUrl) {
  try {
    if (fileUrl.startsWith('/uploads/memos/')) {
      const filePath = path.join(UPLOADS_DIR, path.basename(fileUrl));
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } else {
      const match = fileUrl.match(/proposals\/(memorandums\/[^?]+)/);
      if (match) {
        const { error } = await (supabase.admin || supabase).storage.from('proposals').remove([decodeURIComponent(match[1])]);
        if (error) throw error;
      }
    }
  } catch (error) {
    console.warn('Could not remove memo file:', error.message);
  }
}

// Require authentication for all memo routes
router.use(requireAuth);

const memoRoles = requireRole('RPDU', 'ADMIN', 'PROPONENT');
const staffRoles = requireRole('RPDU', 'ADMIN');
const first = (value) => Array.isArray(value) ? value[0] : value;
const PROJECT_SELECT = `
  id, title, call_id, proponent_id, proposed_budget,
  users:proponent_id (first_name, last_name, college_department, departments:department_id (name)),
  preliminary_screenings!inner (decision),
  detailed_proposals (
    implementation_start, implementation_end,
    budget_allocations (total_approved_amount, is_approved, budget_line_items (category, description, amount)),
    project_implementations (inception_meeting_date)
  )
`;
const projectDetails = (row) => {
  const user = first(row.users) || {};
  const detailed = first(row.detailed_proposals);
  const allocation = first(detailed?.budget_allocations);
  return {
    id: row.id,
    title: row.title,
    callId: row.call_id,
    proponentId: row.proponent_id,
    proponentName: `${user.first_name || ''} ${user.last_name || ''}`.trim() || 'Study Leader',
    department: first(user.departments)?.name || user.college_department || '',
    proposedBudget: row.proposed_budget,
    requestedBudget: allocation?.total_approved_amount ?? row.proposed_budget,
    approvedBudget: allocation?.is_approved ? allocation.total_approved_amount : null,
    budgetLineItems: (allocation?.budget_line_items || []).flatMap((item) => {
      let details;
      try { details = JSON.parse(item.description); } catch { /* Legacy line items contain plain text. */ }
      // The budget workspace stores metadata/reviews and unused zero-value rows alongside expenditures.
      if (details?.type === 'METADATA' || details?.type === 'REVIEW' || Number(item.amount) === 0) return [];
      return [{ category: item.category, description: details?.description || item.description, amount: item.amount }];
    }),
    inceptionMeetingDate: first(detailed?.project_implementations)?.inception_meeting_date || null,
    implementationStart: detailed?.implementation_start || null,
    implementationEnd: detailed?.implementation_end || null,
  };
};

router.get('/templates', staffRoles, (req, res) => {
  res.json({ success: true, data: INTERNAL_MEMO_TEMPLATES });
});

async function loadProject(db, conceptProposalId) {
  if (typeof conceptProposalId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(conceptProposalId)) {
    throw Object.assign(new Error('Select a qualified proposed research project.'), { status: 400 });
  }
  const { data, error } = await db.from('concept_proposals').select(PROJECT_SELECT)
    .eq('id', conceptProposalId).eq('preliminary_screenings.decision', 'PASS').maybeSingle();
  if (error) throw error;
  if (!data) throw Object.assign(new Error('Qualified research project not found.'), { status: 404 });
  return data;
}

async function buildMemo(req) {
  const { templateId, conceptProposalId, fields } = req.body || {};
  const proposal = await loadProject(req.db, conceptProposalId);
  return { memo: generateInternalMemo({ templateId, project: projectDetails(proposal), fields }), proposal };
}

router.post('/generate', staffRoles, async (req, res, next) => {
  try {
    const { memo } = await buildMemo(req);
    res.json({ success: true, data: { templateId: memo.templateId, step: memo.step, subject: memo.subject, html: memo.html, fileName: memo.fileName } });
  } catch (error) { next(error); }
});

router.post('/generate/docx', staffRoles, async (req, res, next) => {
  try {
    const { memo } = await buildMemo(req);
    const buffer = await renderInternalMemoDocx(memo);
    res.type(DOCX_MIME).attachment(memo.fileName).send(buffer);
  } catch (error) { next(error); }
});

router.post('/generate/save', staffRoles, async (req, res, next) => {
  let fileUrl;
  try {
    const { memo, proposal } = await buildMemo(req);
    const fileName = memo.fileName.replace(/\.docx$/, '.html');
    const buffer = Buffer.from(memo.html, 'utf8');
    fileUrl = await uploadMemoFile({ originalname: fileName, mimetype: 'text/html; charset=utf-8', buffer });
    const { data, error } = await req.db.from('memorandums').insert({
      id: crypto.randomUUID(), memo_subject: memo.subject, concept_proposal_id: proposal.id,
      file_url: fileUrl, file_name: fileName, file_size: buffer.length,
      date_issued: req.body.fields.dateIssued, uploaded_by: req.user.id,
      created_at: new Date().toISOString(),
    }).select().single();
    if (error) throw error;
    if (!data) throw new Error('The memorandum was not saved.');
    res.status(201).json({ success: true, data: normalizeMemo({ ...data, concept_proposals: proposal }) });
  } catch (error) {
    if (fileUrl) await removeMemoFile(fileUrl);
    next(error);
  }
});

/**
 * GET /api/memos/recipients
 * Fetch qualified concept proposals and research calls for memo distribution
 */
router.get('/recipients', staffRoles, async (req, res) => {
  try {
    const client = req.db;
    
    // Fetch calls
    const { data: calls, error: callsError } = await client
      .from('call_for_proposals')
      .select('id, title, status')
      .order('created_at', { ascending: false });

    // Fetch concept proposals that passed preliminary screening
    if (callsError) throw callsError;
    const { data: passedConcepts, error: conceptsError } = await client
      .from('concept_proposals')
      .select(PROJECT_SELECT)
      .eq('preliminary_screenings.decision', 'PASS')
      .order('submitted_at', { ascending: false, nullsFirst: false });

    if (conceptsError) throw conceptsError;
    const formattedConcepts = (passedConcepts || []).map(projectDetails);

    res.json({
      success: true,
      data: {
        calls: (calls || []).map((call) => ({
          id: call.id,
          title: call.title,
          status: call.status,
        })),
        proposals: formattedConcepts,
      },
    });
  } catch (err) {
    console.error('Error fetching memo recipients:', err);
    res.status(500).json({ success: false, message: 'Unable to load qualified research projects.' });
  }
});

/**
 * Normalizes a database row or memory object into uniform Memo format
 */
const normalizeMemo = (row) => {
  const proposal = first(row.concept_proposals);
  const user = first(proposal?.users);
  const proponentName = user
    ? `${user.first_name || ''} ${user.last_name || ''}`.trim()
    : (row.proponent_name || row.proponentName || 'Study Leader');
  const projectTitle = proposal?.title || row.project_title || row.projectTitle || (row.concept_proposal_id || row.conceptProposalId ? 'Proposed Project' : 'Institutional Advisory');

  return {
    id: row.id,
    memoSubject: row.memo_subject || row.memoSubject || 'Memorandum',
    conceptProposalId: row.concept_proposal_id || row.conceptProposalId || null,
    projectTitle,
    proponentName,
    proponentDepartment: first(user?.departments)?.name || user?.college_department || '',
    fileUrl: row.file_url || row.fileUrl || '',
    fileName: row.file_name || row.fileName || 'memo.pdf',
    fileSize: Number(row.file_size || row.fileSize || 0),
    dateIssued: row.date_issued || row.dateIssued || manilaDate(),
    uploadedBy: row.uploaded_by || row.uploadedBy || null,
    createdAt: row.created_at || row.createdAt || new Date().toISOString(),
  };
};

/**
 * GET /api/memos
 * List all memos (filtered for proponents, all for RPDU/Admin)
 */
router.get('/', memoRoles, async (req, res) => {
  try {
    const userId = req.user?.id;
    const client = req.db;
    const userRole = req.role;

    const { data, error } = await client
        .from('memorandums')
        .select(`
          *,
          concept_proposals (
            id,
            title,
            users:proponent_id (
              first_name,
              last_name,
              college_department,
              departments:department_id (name)
            )
          )
        `)
        .order('created_at', { ascending: false, nullsFirst: false });

    if (error) throw error;
    const rawMemos = (data || []).map(normalizeMemo);

    if (userRole === 'RPDU' || userRole === 'ADMIN') {
      return res.json({ success: true, data: rawMemos });
    }

    // For proponents: find which concept proposals belong to this user
    const { data: myConcepts, error: conceptsError } = await client
          .from('concept_proposals')
          .select('id')
          .eq('proponent_id', userId);

    if (conceptsError) throw conceptsError;
    const userConceptIds = (myConcepts || []).map((c) => String(c.id));

    // Filter memos visible to this proponent
    const visibleMemos = rawMemos.filter((memo) => !memo.conceptProposalId || userConceptIds.includes(String(memo.conceptProposalId)));

    res.json({ success: true, data: visibleMemos });
  } catch (err) {
    console.error('Error in GET /api/memos:', err);
    res.status(500).json({ success: false, message: 'Failed to retrieve memos.' });
  }
});

/**
 * GET /api/memos/:id
 * Retrieve a single memorandum by ID
 */
router.get('/:id', memoRoles, async (req, res) => {
  try {
    const { id } = req.params;
    const client = req.db;
    const { data: found, error } = await client
        .from('memorandums')
        .select(`
          *,
          concept_proposals (
            id,
            title,
            proponent_id,
            users:proponent_id (
              first_name,
              last_name,
              college_department,
              departments:department_id (name)
            )
          )
        `)
        .eq('id', id)
        .maybeSingle();

    if (error) throw error;
    if (found) {
      const normalized = normalizeMemo(found);
      if (req.role === 'PROPONENT' && normalized.conceptProposalId) {
        const { data: owned, error } = await client.from('concept_proposals').select('id')
          .eq('id', normalized.conceptProposalId).eq('proponent_id', req.user.id).maybeSingle();
        if (error) throw error;
        if (!owned) return res.status(404).json({ success: false, message: 'Memorandum not found.' });
      }
      return res.json({ success: true, data: normalizeMemo(found) });
    }

    return res.status(404).json({ success: false, message: 'Memorandum not found.' });
  } catch (err) {
    console.error('Error in GET /api/memos/:id:', err);
    res.status(500).json({ success: false, message: 'Failed to retrieve memorandum.' });
  }
});

/**
 * POST /api/memos
 * Upload and dispatch a memo (RPDU & Admin only)
 */
router.post('/', staffRoles, upload.single('memo_file'), async (req, res, next) => {
  let fileUrl;
  try {
    const {
      memoSubject,
      memoType,
      conceptProposalId,
      dateIssued,
    } = req.body;

    const subject = memoSubject || memoType || 'Memorandum';
    if (typeof subject !== 'string' || !subject.trim()) {
      return res.status(400).json({ success: false, message: 'A memorandum subject is required.' });
    }
    if (dateIssued && (typeof dateIssued !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateIssued) || Number.isNaN(Date.parse(dateIssued)) || new Date(dateIssued).toISOString().slice(0, 10) !== dateIssued)) {
      return res.status(400).json({ success: false, message: 'Use a valid memorandum issue date (YYYY-MM-DD).' });
    }
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'Please select a PDF memorandum to upload.' });
    }
    if (req.file.mimetype !== 'application/pdf' || req.file.buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
      return res.status(400).json({ success: false, message: 'The memorandum must be a valid PDF file.' });
    }
    const proposal = conceptProposalId ? await loadProject(req.db, conceptProposalId) : null;
    fileUrl = await uploadMemoFile(req.file);

    const client = req.db;
    const memoUuid = crypto.randomUUID();

    const dbPayload = {
      id: memoUuid,
      memo_subject: subject.trim(),
      concept_proposal_id: conceptProposalId || null,
      file_url: fileUrl,
      file_name: req.file.originalname,
      file_size: req.file.size,
      date_issued: dateIssued || manilaDate(),
      uploaded_by: req.user?.id || null,
      created_at: new Date().toISOString(),
    };

    const { data, error } = await client
        .from('memorandums')
        .insert(dbPayload)
        .select()
        .single();

    if (error) throw error;
    if (!data) throw new Error('The memorandum was not saved.');

    res.status(201).json({
      success: true,
      message: 'Memorandum uploaded and dispatched to proponent successfully.',
      data: normalizeMemo({ ...data, concept_proposals: proposal }),
    });
  } catch (err) {
    if (fileUrl) await removeMemoFile(fileUrl);
    next(err);
  }
});

/**
 * DELETE /api/memos/:id
 * Delete / recall a memo (RPDU & Admin only)
 */
router.delete('/:id', staffRoles, async (req, res) => {
  try {
    const { id } = req.params;
    const client = req.db;
    const { data, error } = await client
        .from('memorandums')
        .delete()
        .eq('id', id)
        .select()
        .maybeSingle();

    if (error) throw error;
    if (!data) {
      return res.status(404).json({ success: false, message: 'Memorandum not found.' });
    }
    const deletedMemo = normalizeMemo(data);

    if (deletedMemo.fileUrl) await removeMemoFile(deletedMemo.fileUrl);

    res.json({
      success: true,
      message: 'Memorandum has been removed.',
      data: deletedMemo,
    });
  } catch (err) {
    console.error('Error in DELETE /api/memos/:id:', err);
    res.status(500).json({ success: false, message: 'Failed to delete memorandum.' });
  }
});

module.exports = router;
