const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('node:crypto');
const multer = require('multer');
const { requireAuth } = require('../../middlewares/auth/requireAuth');
const { requireRole } = require('../../middlewares/auth/requireRole');
const supabase = require('../../config/supabase');

const router = express.Router();

// Ensure upload directory exists
const UPLOADS_DIR = path.resolve(__dirname, '../../../public/uploads/memos');
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

// In-memory fallback if Supabase table is not yet migrated
const memoryMemos = [];

// Multer memory storage for uploaded memos (buffers uploaded directly to Supabase Storage)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 }, // 25 MB
  fileFilter: (req, file, cb) => {
    const allowed = ['.pdf', '.doc', '.docx', '.png', '.jpg', '.jpeg'];
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (allowed.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Invalid file format. Only PDF, Word documents, and images are permitted.'));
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
  const localFilename = `${cleanBase}-${Date.now()}${ext}`;
  const localFilePath = path.join(UPLOADS_DIR, localFilename);
  fs.writeFileSync(localFilePath, file.buffer);
  return `/uploads/memos/${localFilename}`;
}

// Require authentication for all memo routes
router.use(requireAuth);

/**
 * GET /api/memos/recipients
 * Fetch qualified concept proposals and research calls for memo distribution
 */
router.get('/recipients', async (req, res) => {
  try {
    const client = supabase.admin || supabase;
    
    // Fetch calls
    const { data: calls } = await client
      .from('call_for_proposals')
      .select('id, title, fiscal_year, status')
      .order('created_at', { ascending: false });

    // Fetch concept proposals that passed preliminary screening
    const { data: passedConcepts } = await client
      .from('concept_proposals')
      .select(`
        id,
        title,
        call_id,
        proponent_id,
        users:proponent_id (id, first_name, last_name, email, college_department),
        preliminary_screenings!inner (decision)
      `)
      .eq('preliminary_screenings.decision', 'PASS');

    const formattedConcepts = (passedConcepts || []).map((c) => {
      const user = c.users || {};
      const name = `${user.first_name || ''} ${user.last_name || ''}`.trim() || 'Study Leader';
      return {
        id: c.id,
        title: c.title,
        callId: c.call_id,
        proponentId: c.proponent_id,
        proponentName: name,
        department: user.college_department || '',
      };
    });

    res.json({
      success: true,
      data: {
        calls: (calls || []).map((call) => ({
          id: call.id,
          title: call.title,
          fiscalYear: call.fiscal_year,
          status: call.status,
        })),
        proposals: formattedConcepts,
      },
    });
  } catch (err) {
    console.error('Error fetching memo recipients:', err);
    res.json({
      success: true,
      data: {
        calls: [],
        proposals: [],
      },
    });
  }
});

/**
 * Normalizes a database row or memory object into uniform Memo format
 */
const normalizeMemo = (row) => {
  const proposal = row.concept_proposals;
  const user = proposal?.users;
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
    fileUrl: row.file_url || row.fileUrl || '',
    fileName: row.file_name || row.fileName || 'memo.pdf',
    fileSize: Number(row.file_size || row.fileSize || 0),
    dateIssued: row.date_issued || row.dateIssued || new Date().toISOString().split('T')[0],
    uploadedBy: row.uploaded_by || row.uploadedBy || null,
    createdAt: row.created_at || row.createdAt || new Date().toISOString(),
  };
};

/**
 * GET /api/memos
 * List all memos (filtered for proponents, all for RPDU/Admin)
 */
router.get('/', async (req, res) => {
  try {
    const userId = req.user?.id;
    const client = supabase.admin || supabase;

    // Resolve user's actual role from database
    let userRole = req.user?.user_metadata?.role || req.user?.app_metadata?.role;
    if (userId) {
      try {
        const { data: dbUser } = await client
          .from('users')
          .select('role')
          .eq('id', userId)
          .maybeSingle();
        if (dbUser?.role) {
          userRole = dbUser.role;
        }
      } catch (roleErr) {
        console.warn('Could not query user role:', roleErr.message);
      }
    }

    let rawMemos = [];
    let isDb = false;

    // Attempt to read from Supabase 'memorandums' table joining concept_proposals
    try {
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
              college_department
            )
          )
        `)
        .order('created_at', { ascending: false });

      if (!error && Array.isArray(data)) {
        rawMemos = data.map(normalizeMemo);
        isDb = true;
      }
    } catch {
      // Table does not exist yet; fall back to memory
    }

    if (!isDb) {
      rawMemos = memoryMemos.map(normalizeMemo);
    }

    if (userRole === 'RPDU' || userRole === 'ADMIN') {
      return res.json({ success: true, data: rawMemos });
    }

    // For proponents: find which concept proposals belong to this user
    let userConceptIds = [];
    if (userId) {
      try {
        const { data: myConcepts } = await client
          .from('concept_proposals')
          .select('id')
          .eq('proponent_id', userId);

        if (myConcepts) {
          userConceptIds = myConcepts.map((c) => String(c.id));
        }
      } catch (err) {
        console.warn('Could not query proponent concept proposals for memo filtering:', err.message);
      }
    }

    // Filter memos visible to this proponent
    const visibleMemos = rawMemos.filter((m) => {
      // General advisory without specific proposal attached
      if (!m.conceptProposalId || m.targetScope === 'ALL_PASSED') return true;
      // Targeted memo for this proponent's proposal
      if (userConceptIds.includes(String(m.conceptProposalId))) return true;
      if (Array.isArray(m.targetConceptIds) && m.targetConceptIds.some((id) => userConceptIds.includes(String(id)))) {
        return true;
      }
      return false;
    });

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
router.get('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const client = supabase.admin || supabase;

    try {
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
              college_department
            )
          )
        `)
        .eq('id', id)
        .maybeSingle();

      if (!error && data) {
        return res.json({ success: true, data: normalizeMemo(data) });
      }
    } catch {
      // Table does not exist yet; fall back to memory
    }

    const found = memoryMemos.find((m) => m.id === id);
    if (found) {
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
router.post('/', requireRole('RPDU', 'ADMIN'), upload.single('memo_file'), async (req, res) => {
  try {
    const {
      memoSubject,
      memoType,
      conceptProposalId,
      projectTitle,
      proponentName,
      proponentDepartment,
      description,
      memoNumber,
      dateIssued,
      issuedBy,
    } = req.body;

    const finalSubject = (memoSubject && memoSubject.trim()) || (memoType && memoType.trim()) || 'Memorandum';

    let fileUrl = '';
    let fileName = '';
    let fileSize = 0;
    let fileType = 'application/pdf';

    if (req.file) {
      fileName = req.file.originalname;
      fileSize = req.file.size;
      fileType = req.file.mimetype;
      fileUrl = await uploadMemoFile(req.file);
    } else {
      return res.status(400).json({ success: false, message: 'Please select a memo file to upload.' });
    }

    const currentYear = new Date().getFullYear();
    const randomNum = Math.floor(100 + Math.random() * 900);
    const finalMemoNumber = (memoNumber && memoNumber.trim()) || `WMSU-RPDU-MEMO-${currentYear}-${randomNum}`;

    const client = supabase.admin || supabase;
    const memoUuid = crypto.randomUUID();

    const dbPayload = {
      id: memoUuid,
      memo_subject: finalSubject,
      concept_proposal_id: conceptProposalId || null,
      file_url: fileUrl,
      file_name: fileName,
      file_size: fileSize,
      date_issued: dateIssued || new Date().toISOString().split('T')[0],
      uploaded_by: req.user?.id || null,
      created_at: new Date().toISOString(),
    };

    let insertedMemo = null;

    // Try inserting into Supabase 'memorandums' table
    try {
      const { data, error } = await client
        .from('memorandums')
        .insert(dbPayload)
        .select()
        .single();

      if (!error && data) {
        insertedMemo = normalizeMemo(data);
      }
    } catch {
      // Table does not exist yet; fall back to memory
    }

    if (!insertedMemo) {
      insertedMemo = normalizeMemo(dbPayload);
      memoryMemos.unshift(insertedMemo);
    }

    res.status(201).json({
      success: true,
      message: 'Memorandum uploaded and dispatched to proponent successfully.',
      data: insertedMemo,
    });
  } catch (err) {
    console.error('Error in POST /api/memos:', err);
    res.status(500).json({ success: false, message: err.message || 'Failed to upload memorandum.' });
  }
});

/**
 * DELETE /api/memos/:id
 * Delete / recall a memo (RPDU & Admin only)
 */
router.delete('/:id', requireRole('RPDU', 'ADMIN'), async (req, res) => {
  try {
    const { id } = req.params;
    const client = supabase.admin || supabase;

    let deletedMemo = null;

    // Try deleting from Supabase
    try {
      const { data, error } = await client
        .from('memorandums')
        .delete()
        .eq('id', id)
        .select()
        .maybeSingle();

      if (!error && data) {
        deletedMemo = normalizeMemo(data);
      }
    } catch {
      // Table does not exist
    }

    // Also remove from memory if present
    const memoryIdx = memoryMemos.findIndex((m) => m.id === id);
    if (memoryIdx !== -1) {
      const [removed] = memoryMemos.splice(memoryIdx, 1);
      if (!deletedMemo) deletedMemo = removed;
    }

    if (!deletedMemo) {
      return res.status(404).json({ success: false, message: 'Memorandum not found.' });
    }

    // Remove file if local or cloud
    if (deletedMemo.fileUrl) {
      if (deletedMemo.fileUrl.startsWith('/uploads/memos/')) {
        const filePath = path.join(UPLOADS_DIR, path.basename(deletedMemo.fileUrl));
        if (fs.existsSync(filePath)) {
          try {
            fs.unlinkSync(filePath);
          } catch (unlinkErr) {
            console.warn('Could not remove file for deleted memo:', unlinkErr.message);
          }
        }
      } else if (deletedMemo.fileUrl.includes('/proposals/')) {
        try {
          const match = deletedMemo.fileUrl.match(/proposals\/(memorandums\/[^?]+)/);
          if (match && match[1]) {
            await client.storage.from('proposals').remove([decodeURIComponent(match[1])]);
          }
        } catch (removeErr) {
          console.warn('Could not remove cloud storage file for deleted memo:', removeErr.message);
        }
      }
    }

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
