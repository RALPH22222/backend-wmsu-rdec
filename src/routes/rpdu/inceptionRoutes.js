const express = require('express');
const crypto = require('node:crypto');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const supabase = require('../../config/supabase');
const { requireAuth } = require('../../middlewares/auth/requireAuth');
const {
  ALLOWED_MINUTES_EXTENSIONS,
  ALLOWED_MINUTES_MIMES,
  MAX_MINUTES_FILE_SIZE,
  buildDefaultRollCall,
  validateRollCallInput,
  summarizeRollCall,
  validateMinutesInput,
  validateMeetingDate,
} = require('../../services/inceptionRosterMinutes');

const router = express.Router();
const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SIGNED_URL_TTL_SECONDS = 60 * 60 * 24 * 365 * 5; // 5 years

const MINUTES_UPLOADS_DIR = path.resolve(__dirname, '../../../public/uploads/inception-minutes');
if (!fs.existsSync(MINUTES_UPLOADS_DIR)) {
  fs.mkdirSync(MINUTES_UPLOADS_DIR, { recursive: true });
}

const MIME_BY_EXTENSION = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

const minutesUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_MINUTES_FILE_SIZE },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const extOk = ALLOWED_MINUTES_EXTENSIONS.includes(ext);
    const mimeOk =
      !file.mimetype ||
      ALLOWED_MINUTES_MIMES.includes(file.mimetype) ||
      (extOk && (file.mimetype === 'application/octet-stream' || file.mimetype === 'application/x-zip-compressed'));
    if (extOk && mimeOk) {
      return cb(null, true);
    }
    cb(Object.assign(new Error('Invalid minutes file format. Only PDF (.pdf) and Word documents (.doc, .docx) are allowed.'), { status: 400 }));
  },
});

const uploadMinutesMiddleware = (req, res, next) => {
  const contentType = String(req.headers['content-type'] || '');
  if (!contentType.includes('multipart/form-data')) return next();
  minutesUpload.single('minutes_file')(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ success: false, message: 'Minutes file size exceeds the 15 MB limit.' });
    }
    return res.status(err.status || 400).json({ success: false, message: err.message || 'Minutes file upload failed.' });
  });
};

async function storeMinutesDocument(db, meetingId, file) {
  const ext = path.extname(file.originalname || '').toLowerCase() || '.pdf';
  const cleanBase = path.basename(file.originalname || 'inception-minutes', ext).replace(/[^a-zA-Z0-9_-]/g, '_');
  const storagePath = `inception-minutes/${meetingId}/${crypto.randomUUID()}_${cleanBase}${ext}`;
  const effectiveMime = MIME_BY_EXTENSION[ext] || file.mimetype || 'application/pdf';

  try {
    const { error: uploadError } = await db.storage
      .from('proposals')
      .upload(storagePath, file.buffer, {
        contentType: effectiveMime,
        upsert: true,
      });

    if (!uploadError) {
      const { data: signedData, error: signError } = await db.storage
        .from('proposals')
        .createSignedUrl(storagePath, SIGNED_URL_TTL_SECONDS);

      if (!signError && signedData?.signedUrl) {
        return signedData.signedUrl;
      }
    }
  } catch (err) {
    console.warn('Supabase storage upload for inception minutes fell back to local disk:', err.message);
  }

  const localFilename = `${meetingId}-${Date.now()}-${cleanBase}${ext}`;
  const localFilePath = path.join(MINUTES_UPLOADS_DIR, localFilename);
  fs.writeFileSync(localFilePath, file.buffer);
  return `/uploads/inception-minutes/${localFilename}`;
}

const fail = (status, message) => Object.assign(new Error(message), { status });

const getDb = () => {
  if (!supabase.admin) throw fail(503, 'Inception scheduling requires the backend service role key.');
  return supabase.admin;
};

// Middleware: Authenticate and verify RPDU/Admin role
router.use(requireAuth);
router.use(async (req, res, next) => {
  try {
    const db = getDb();
    const { data: user, error } = await db.from('users').select('role').eq('id', req.user.id).maybeSingle();
    if (error) throw fail(503, `User verification failed: ${error.message}`);
    if (!user || !['RPDU', 'ADMIN'].includes(user.role)) {
      return res.status(403).json({ success: false, message: 'RPDU or Admin access required for Inception Scheduling.' });
    }
    req.schedulingDb = db;
    next();
  } catch (err) {
    next(err);
  }
});

const normalizeSpecialOrderStatus = (raw) => {
  if (raw === 'approved' || raw === 'so_issued') return 'approved';
  if (raw === 'forwarded_to_op') return 'forwarded_to_op';
  return 'pending_request';
};

const resolveMeetingStatusFromSo = (specialOrderStatus, rawStatus, hasMinutesDoc = false, presentCount = 0) => {
  if (rawStatus === 'cancelled') return 'cancelled';
  const normalizedSo = normalizeSpecialOrderStatus(specialOrderStatus);
  if (normalizedSo !== 'approved') {
    return 'not_scheduled';
  }
  if (rawStatus === 'completed' && hasMinutesDoc && presentCount > 0) {
    return 'completed';
  }
  if (rawStatus === 'rescheduled') {
    return 'rescheduled';
  }
  return 'scheduled';
};

/**
 * Normalizes a database row from project_implementations into frontend InceptionMeeting object
 */
const formatMeeting = (row) => {
  let meta = {};
  if (row.special_order_file_url) {
    try {
      meta = JSON.parse(row.special_order_file_url);
    } catch {
      meta = {};
    }
  }

  const proposal = row.detailed_proposals?.concept_proposals;
  const proponent = proposal?.users;
  const proponentName = proponent ? `${proponent.first_name || ''} ${proponent.last_name || ''}`.trim() : '';

  const dateStr = meta.meetingDate || (row.inception_meeting_date ? row.inception_meeting_date.split('T')[0] : '');
  let timeStr = meta.meetingTime || '09:30';
  if (!meta.meetingTime && row.inception_meeting_date && row.inception_meeting_date.includes('T')) {
    const timePart = row.inception_meeting_date.split('T')[1];
    if (timePart) timeStr = timePart.slice(0, 5);
  }

  const projectsList = Array.isArray(meta.projects) && meta.projects.length > 0
    ? meta.projects
    : [
        {
          contractId: meta.contractId || (row.detailed_proposal_id ? `psc-${row.detailed_proposal_id.slice(0, 8)}` : undefined),
          contractNumber: meta.contractNumber || 'PSC-2026-786',
          proposalId: proposal?.id || row.detailed_proposals?.concept_proposal_id || meta.proposalId || 'prop-1',
          proposalCode: meta.proposalCode || 'WMSU-RES-2026-001',
          projectTitle: proposal?.title || meta.projectTitle || 'Institutional Research Project',
          leadInvestigator: proponentName || meta.leadInvestigator || 'Lead Researcher',
          studyLeaderCollege: proponent?.departments?.name || meta.studyLeaderCollege,
          studyLeaderDepartment: meta.studyLeaderDepartment,
        }
      ];

  const isJoint = projectsList.length > 1;
  const resolvedProjectTitle = isJoint
    ? (meta.projectTitle || projectsList.map((p) => p.projectTitle).filter(Boolean).join('; '))
    : (proposal?.title || meta.projectTitle || 'Institutional Research Project');
  const resolvedLeadInvestigator = isJoint
    ? (meta.leadInvestigator || Array.from(new Set(projectsList.map((p) => p.leadInvestigator).filter(Boolean))).join(', '))
    : (proponentName || meta.leadInvestigator || 'Lead Researcher');

  const hasMinutesDoc = Boolean(
    meta.minutesPdf &&
    typeof meta.minutesPdf === 'object' &&
    (meta.minutesPdf.name || meta.minutesPdf.fileUrl || meta.minutesPdf.dataUrl)
  );
  const minutesPdf = hasMinutesDoc ? meta.minutesPdf : null;
  const minutesUploadedAt = hasMinutesDoc
    ? (meta.minutesUploadedAt || meta.minutesPdf.uploadedAt || null)
    : null;

  const baseMeeting = {
    id: row.id,
    contractId: meta.contractId || (row.detailed_proposal_id ? `psc-${row.detailed_proposal_id.slice(0, 8)}` : undefined),
    contractNumber: meta.contractNumber || 'PSC-2026-786',
    proposalId: proposal?.id || row.detailed_proposals?.concept_proposal_id || meta.proposalId || 'prop-1',
    proposalCode: meta.proposalCode || 'WMSU-RES-2026-001',
    projectTitle: resolvedProjectTitle,
    leadInvestigator: resolvedLeadInvestigator,
    studyLeaderCollege: proponent?.departments?.name || meta.studyLeaderCollege,
    studyLeaderDepartment: meta.studyLeaderDepartment,
    meetingTitle: meta.meetingTitle || `Inception Meeting: ${resolvedProjectTitle || 'Project Kickoff'}`,
    meetingDate: dateStr,
    meetingTime: timeStr,
    venue: meta.venue || 'RDEC Conference Hall, 2nd Floor URC Bldg.',
    meetingType: 'in_person',
    attendees: Array.isArray(meta.attendees) && meta.attendees.length > 0
      ? meta.attendees
      : ['Study Leader', 'RPDU Coordinator', 'College Dean', 'Research Extension Officer'],
    agenda: meta.agenda || 'Orientation on procurement timeline, deliverables milestones, quarterly reporting format, and university financial liquidation protocols.',
    status: row.status || meta.status || 'scheduled',
    specialOrderStatus: meta.specialOrderStatus || 'pending_request',
    specialOrderNumber: meta.specialOrderNumber || '',
    specialOrderDate: meta.specialOrderDate || dateStr,
    completedDate: meta.completedDate || '',
    projects: projectsList,
    rollCall: meta.rollCall,
    minutesPdf,
    resolutionsSummary: meta.resolutionsSummary || '',
    notes: meta.notes || '',
    rosterLoggedAt: meta.rosterLoggedAt || null,
    minutesUploadedAt,
    createdAt: row.created_at,
    updatedAt: meta.updatedAt || row.created_at,
  };

  const rollCall = buildDefaultRollCall(baseMeeting);
  const attendanceSummary = summarizeRollCall(rollCall);
  const normalizedSoStatus = normalizeSpecialOrderStatus(baseMeeting.specialOrderStatus);
  const effectiveStatus = resolveMeetingStatusFromSo(
    normalizedSoStatus,
    baseMeeting.status,
    hasMinutesDoc,
    attendanceSummary.present
  );

  return {
    ...baseMeeting,
    specialOrderStatus: normalizedSoStatus,
    status: effectiveStatus,
    completedDate: effectiveStatus === 'completed' ? baseMeeting.completedDate : '',
    attendees: rollCall.map((r) => (r.name ? `${r.role} (${r.name})` : r.role)),
    rollCall,
    attendanceSummary,
  };
};
// ----------------------------------------------------------------------------
// GET /api/scheduling / GET /api/scheduling/meetings - List all meetings
// ----------------------------------------------------------------------------
const getMeetingsHandler = async (req, res, next) => {
  try {
    const db = req.schedulingDb;

    const { data, error } = await db.from('project_implementations')
      .select(`
        id,
        detailed_proposal_id,
        inception_meeting_date,
        special_order_file_url,
        status,
        created_at,
        detailed_proposals (
          id,
          concept_proposal_id,
          concept_proposals (
            id,
            title,
            proponent_id,
            users (
              id,
              first_name,
              last_name,
              department_id,
              departments (name)
            )
          )
        )
      `)
      .order('created_at', { ascending: false, nullsFirst: false });

    if (error) throw fail(503, `Unable to retrieve inception meetings: ${error.message}`);

    const meetings = (data || []).map(formatMeeting);
    res.json({ success: true, data: meetings });
  } catch (err) {
    next(err);
  }
};

router.get('/', getMeetingsHandler);
router.get('/meetings', getMeetingsHandler);

// ----------------------------------------------------------------------------
// GET /api/scheduling/contracts - List approved projects/contracts ready to schedule
// ----------------------------------------------------------------------------
router.get('/contracts', async (req, res, next) => {
  try {
    const db = req.schedulingDb;
    const { data: details, error } = await db.from('detailed_proposals')
      .select(`
        id,
        concept_proposal_id,
        concept_proposals (
          id,
          title,
          proponent_id,
          users (
            id,
            first_name,
            last_name,
            department_id,
            departments (name)
          )
        )
      `)
      .order('submitted_at', { ascending: false, nullsFirst: false });

    if (error) throw fail(503, `Unable to retrieve contracts: ${error.message}`);

    // Only include proposals whose PSC has reached Acknowledged (Page 6 Complete) (is_notarized === true)
    const { data: pscs } = await db.from('professional_service_contracts')
      .select('id, detailed_proposal_id, is_notarized');
    const acknowledgedDetailIds = new Set(
      (pscs || [])
        .filter((p) => Boolean(p.is_notarized))
        .map((p) => String(p.detailed_proposal_id))
    );

    // Query existing project_implementations to identify projects that already have an inception meeting
    const { data: implementations } = await db.from('project_implementations')
      .select('detailed_proposal_id, special_order_file_url, status');

    const scheduledProposalIds = new Set();
    const scheduledContractNumbers = new Set();
    const scheduledConceptIds = new Set();

    (implementations || []).forEach((row) => {
      if (row.status === 'cancelled') return;
      if (row.detailed_proposal_id) scheduledProposalIds.add(String(row.detailed_proposal_id));
      if (row.special_order_file_url) {
        try {
          const meta = JSON.parse(row.special_order_file_url);
          if (meta.contractId) scheduledProposalIds.add(String(meta.contractId));
          if (meta.contractNumber) scheduledContractNumbers.add(String(meta.contractNumber));
          if (meta.proposalId) scheduledConceptIds.add(String(meta.proposalId));
          if (Array.isArray(meta.projects)) {
            meta.projects.forEach((p) => {
              if (p.contractId) scheduledProposalIds.add(String(p.contractId));
              if (p.contractNumber) scheduledContractNumbers.add(String(p.contractNumber));
              if (p.proposalId) scheduledConceptIds.add(String(p.proposalId));
            });
          }
        } catch {}
      }
    });

    const contracts = (details || [])
      .filter((detail) => acknowledgedDetailIds.has(String(detail.id)))
      .map((detail, index) => {
        const prop = detail.concept_proposals;
        const proponent = prop?.users;
        const proponentName = proponent ? `${proponent.first_name || ''} ${proponent.last_name || ''}`.trim() : 'Study Leader';
        return {
          id: detail.id,
          contractNumber: `PSC-2026-${String(index + 101).padStart(3, '0')}`,
          proposalId: prop?.id || detail.concept_proposal_id,
          proposalCode: `WMSU-RES-2026-${String(index + 1).padStart(3, '0')}`,
          projectTitle: prop?.title || 'Research Project',
          studyLeaderName: proponentName,
          proponentName,
          studyLeaderCollege: proponent?.departments?.name || 'College of Science and Mathematics',
          proponentCollege: proponent?.departments?.name || 'College of Science and Mathematics',
          status: 'notarized',
          coResearchers: [
            { id: 'cr-1', name: 'Dr. Elena Ramirez', college: 'CSM' },
          ],
        };
      })
      .filter((c) => {
        if (scheduledProposalIds.has(String(c.id))) return false;
        if (scheduledConceptIds.has(String(c.proposalId))) return false;
        if (scheduledContractNumbers.has(String(c.contractNumber))) return false;
        return true;
      });

    res.json({ success: true, data: contracts });
  } catch (err) {
    next(err);
  }
});

// ----------------------------------------------------------------------------
// GET /api/scheduling/:id / GET /api/scheduling/meetings/:id - Get a single meeting
// ----------------------------------------------------------------------------
const getMeetingByIdHandler = async (req, res, next) => {
  try {
    const db = req.schedulingDb;
    const { id } = req.params;
    if (!uuidRegex.test(id)) throw fail(400, 'Invalid meeting ID format.');

    const { data, error } = await db.from('project_implementations')
      .select(`
        id,
        detailed_proposal_id,
        inception_meeting_date,
        special_order_file_url,
        status,
        created_at,
        detailed_proposals (
          id,
          concept_proposal_id,
          concept_proposals (
            id,
            title,
            proponent_id,
            users (
              id,
              first_name,
              last_name,
              department_id,
              departments (name)
            )
          )
        )
      `)
      .eq('id', id)
      .maybeSingle();

    if (error) throw fail(503, `Error fetching meeting: ${error.message}`);
    if (!data) throw fail(404, 'Inception meeting not found.');

    res.json({ success: true, data: formatMeeting(data) });
  } catch (err) {
    next(err);
  }
};

router.get('/:id', getMeetingByIdHandler);
router.get('/meetings/:id', getMeetingByIdHandler);

// ----------------------------------------------------------------------------
// POST /api/scheduling / POST /api/scheduling/meetings - Schedule new meeting
// ----------------------------------------------------------------------------
const createMeetingHandler = async (req, res, next) => {
  try {
    const db = req.schedulingDb;
    const {
      contractId,
      contractNumber,
      proposalId,
      proposalCode,
      projectTitle,
      leadInvestigator,
      studyLeaderCollege,
      studyLeaderDepartment,
      projects,
      meetingTitle,
      meetingDate,
      meetingTime,
      venue,
      attendees,
      rollCall,
      agenda,
      resolutionsSummary,
      notes,
      minutesPdf,
      specialOrderStatus,
      specialOrderNumber,
      status,
    } = req.body;

    const projectList = Array.isArray(projects) && projects.length > 0
      ? projects
      : [{
          contractId,
          contractNumber,
          proposalId,
          proposalCode,
          projectTitle,
          leadInvestigator,
          studyLeaderCollege,
          studyLeaderDepartment,
        }];

    const effectiveTitle = projectTitle || projectList.map((p) => p.projectTitle).filter(Boolean).join('; ');
    if (!effectiveTitle || !effectiveTitle.trim()) throw fail(400, 'Project title is required.');
    if (!meetingTitle || !meetingTitle.trim()) throw fail(400, 'Meeting title is required.');
    if (!meetingDate || !meetingTime) throw fail(400, 'Meeting date and time are required.');
    const dateCheck = validateMeetingDate(meetingDate);
    if (!dateCheck.ok) throw fail(400, dateCheck.message);
    if (!venue || !venue.trim()) throw fail(400, 'Physical venue / room is required.');

    // Associate with detailed_proposal
    let detailedProposalId = null;
    for (const p of projectList) {
      if (p.contractId && uuidRegex.test(p.contractId)) {
        detailedProposalId = p.contractId;
        break;
      }
      if (p.proposalId && uuidRegex.test(p.proposalId)) {
        const { data: detail } = await db.from('detailed_proposals').select('id').eq('concept_proposal_id', p.proposalId).maybeSingle();
        if (detail) {
          detailedProposalId = detail.id;
          break;
        }
      }
    }

    // Fallback: Link to first available detailed proposal if none specified
    if (!detailedProposalId) {
      const { data: firstDetail } = await db.from('detailed_proposals').select('id').limit(1).maybeSingle();
      if (firstDetail) detailedProposalId = firstDetail.id;
    }

    if (!detailedProposalId) {
      throw fail(409, 'A detailed research proposal must exist before an inception meeting can be scheduled.');
    }

    let isoDate;
    try {
      const timePart = meetingTime ? (meetingTime.includes(':') && meetingTime.length === 5 ? `${meetingTime}:00` : meetingTime) : '09:00:00';
      const parsed = new Date(`${meetingDate}T${timePart}`);
      isoDate = !isNaN(parsed.getTime()) ? parsed.toISOString() : new Date().toISOString();
    } catch {
      isoDate = new Date().toISOString();
    }

    const initialRollCall = Array.isArray(rollCall) && rollCall.length > 0
      ? validateRollCallInput(rollCall).rollCall
      : buildDefaultRollCall({
          projects: projectList,
          leadInvestigator: (leadInvestigator || projectList.map((p) => p.leadInvestigator).filter(Boolean).join(', ')).trim(),
          studyLeaderCollege: projectList[0]?.studyLeaderCollege || studyLeaderCollege,
          studyLeaderDepartment: projectList[0]?.studyLeaderDepartment || studyLeaderDepartment,
          projectTitle: effectiveTitle.trim(),
          attendees: Array.isArray(attendees) ? attendees : [],
        });

    const meta = {
      contractId: projectList[0]?.contractId || contractId,
      contractNumber: projectList[0]?.contractNumber || contractNumber || 'PSC-2026',
      proposalId: projectList[0]?.proposalId || proposalId,
      proposalCode: projectList[0]?.proposalCode || proposalCode || 'WMSU-RES-2026',
      projectTitle: effectiveTitle.trim(),
      leadInvestigator: (leadInvestigator || projectList.map((p) => p.leadInvestigator).filter(Boolean).join(', ')).trim(),
      studyLeaderCollege: projectList[0]?.studyLeaderCollege || studyLeaderCollege,
      studyLeaderDepartment: projectList[0]?.studyLeaderDepartment || studyLeaderDepartment,
      projects: projectList,
      meetingTitle: meetingTitle.trim(),
      meetingDate,
      meetingTime,
      venue: venue.trim(),
      attendees: Array.isArray(attendees) && attendees.length > 0
        ? attendees
        : initialRollCall.map((r) => (r.name ? `${r.role} (${r.name})` : r.role)),
      rollCall: initialRollCall,
      agenda: (agenda || '').trim(),
      resolutionsSummary: typeof resolutionsSummary === 'string' ? resolutionsSummary.trim() : '',
      notes: typeof notes === 'string' ? notes.trim() : '',
      minutesPdf: minutesPdf || null,
      specialOrderStatus: normalizeSpecialOrderStatus(specialOrderStatus),
      specialOrderNumber: (specialOrderNumber || '').trim(),
      specialOrderDate: meetingDate,
      status: resolveMeetingStatusFromSo(
        specialOrderStatus,
        status,
        Boolean(minutesPdf && minutesPdf.name),
        summarizeRollCall(initialRollCall).present
      ),
      updatedAt: new Date().toISOString(),
    };

    const { data, error } = await db.from('project_implementations').upsert({
      detailed_proposal_id: detailedProposalId,
      inception_meeting_date: isoDate,
      status: meta.status,
      special_order_file_url: JSON.stringify(meta),
    }, { onConflict: 'detailed_proposal_id' }).select(`
      id,
      detailed_proposal_id,
      inception_meeting_date,
      special_order_file_url,
      status,
      created_at,
      detailed_proposals (
        id,
        concept_proposal_id,
        concept_proposals (
          id,
          title,
          proponent_id,
          users (
            id,
            first_name,
            last_name,
            department_id,
            departments (name)
          )
        )
      )
    `).single();

    if (error) throw fail(503, `Failed to save inception meeting: ${error.message}`);

    res.status(201).json({ success: true, data: formatMeeting(data) });
  } catch (err) {
    next(err);
  }
};

router.post('/', createMeetingHandler);
router.post('/meetings', createMeetingHandler);

// ----------------------------------------------------------------------------
// PUT /api/scheduling/:id / PUT /api/scheduling/meetings/:id - Update meeting
// ----------------------------------------------------------------------------
const updateMeetingHandler = async (req, res, next) => {
  try {
    const db = req.schedulingDb;
    const { id } = req.params;
    if (!uuidRegex.test(id)) throw fail(400, 'Invalid meeting ID format.');

    const {
      projects,
      meetingTitle,
      meetingDate,
      meetingTime,
      venue,
      attendees,
      rollCall,
      agenda,
      resolutionsSummary,
      notes,
      minutesPdf,
      specialOrderStatus,
      specialOrderNumber,
      status,
      completedDate,
    } = req.body;

    const { data: existing, error: fetchErr } = await db.from('project_implementations')
      .select('id,special_order_file_url,status,inception_meeting_date').eq('id', id).maybeSingle();
    if (fetchErr) throw fail(503, `Fetch error: ${fetchErr.message}`);
    if (!existing) throw fail(404, 'Inception meeting not found.');

    let meta = {};
    try { meta = JSON.parse(existing.special_order_file_url || '{}'); } catch { meta = {}; }

    if (meetingDate) {
      // An unchanged past date is allowed so an old meeting's other fields can still be edited.
      const previousDate = meta.meetingDate
        || (existing.inception_meeting_date ? String(existing.inception_meeting_date).split('T')[0] : null);
      const dateCheck = validateMeetingDate(meetingDate, { previousDate });
      if (!dateCheck.ok) throw fail(400, dateCheck.message);
    }

    if (Array.isArray(projects) && projects.length > 0) {
      meta.projects = projects;
      meta.projectTitle = projects.map((p) => p.projectTitle).filter(Boolean).join('; ');
      meta.leadInvestigator = projects.map((p) => p.leadInvestigator).filter(Boolean).join(', ');
      meta.contractId = projects[0]?.contractId || meta.contractId;
      meta.contractNumber = projects[0]?.contractNumber || meta.contractNumber;
      meta.proposalId = projects[0]?.proposalId || meta.proposalId;
      meta.proposalCode = projects[0]?.proposalCode || meta.proposalCode;
      meta.studyLeaderCollege = projects[0]?.studyLeaderCollege || meta.studyLeaderCollege;
      meta.studyLeaderDepartment = projects[0]?.studyLeaderDepartment || meta.studyLeaderDepartment;
    }

    if (meetingTitle) meta.meetingTitle = meetingTitle.trim();
    if (meetingDate) meta.meetingDate = meetingDate;
    if (meetingTime) meta.meetingTime = meetingTime;
    if (venue) meta.venue = venue.trim();
    if (Array.isArray(attendees) && attendees.length > 0) meta.attendees = attendees;
    if (Array.isArray(rollCall)) {
      const validated = validateRollCallInput(rollCall);
      if (!validated.ok) throw fail(400, validated.errors[0]);
      meta.rollCall = validated.rollCall;
      meta.attendees = validated.rollCall.map((r) => (r.name ? `${r.role} (${r.name})` : r.role));
      if (req.body.rosterLoggedAt !== undefined) {
        meta.rosterLoggedAt = req.body.rosterLoggedAt;
      }
    }
    if (agenda !== undefined && agenda !== '') meta.agenda = agenda.trim();
    if (resolutionsSummary !== undefined) meta.resolutionsSummary = String(resolutionsSummary).trim();
    if (notes !== undefined) meta.notes = String(notes).trim();
    if (minutesPdf !== undefined) meta.minutesPdf = minutesPdf;
    if (specialOrderStatus) meta.specialOrderStatus = normalizeSpecialOrderStatus(specialOrderStatus);
    if (specialOrderNumber !== undefined) meta.specialOrderNumber = specialOrderNumber.trim();
    if (status) meta.status = status;
    if (completedDate !== undefined) meta.completedDate = completedDate;
    const resolvedMetaStatus = resolveMeetingStatusFromSo(
      meta.specialOrderStatus,
      meta.status || existing.status,
      Boolean(meta.minutesPdf && meta.minutesPdf.name),
      summarizeRollCall(buildDefaultRollCall(meta)).present
    );
    meta.status = resolvedMetaStatus;
    meta.updatedAt = new Date().toISOString();

    const updates = {
      status: resolvedMetaStatus,
      special_order_file_url: JSON.stringify(meta),
    };
    if (meetingDate && meetingTime) {
      try {
        const timePart = meetingTime ? (meetingTime.includes(':') && meetingTime.length === 5 ? `${meetingTime}:00` : meetingTime) : '09:00:00';
        const parsed = new Date(`${meetingDate}T${timePart}`);
        if (!isNaN(parsed.getTime())) {
          updates.inception_meeting_date = parsed.toISOString();
        }
      } catch {
        // preserve existing
      }
    }

    const { data: updated, error: updateErr } = await db.from('project_implementations')
      .update(updates)
      .eq('id', id)
      .select(`
        id,
        detailed_proposal_id,
        inception_meeting_date,
        special_order_file_url,
        status,
        created_at,
        detailed_proposals (
          id,
          concept_proposal_id,
          concept_proposals (
            id,
            title,
            proponent_id,
            users (
              id,
              first_name,
              last_name,
              department_id,
              departments (name)
            )
          )
        )
      `)
      .single();

    if (updateErr) throw fail(503, `Failed to update meeting: ${updateErr.message}`);

    res.json({ success: true, data: formatMeeting(updated) });
  } catch (err) {
    next(err);
  }
};

router.put('/:id', updateMeetingHandler);
router.put('/meetings/:id', updateMeetingHandler);

// ----------------------------------------------------------------------------
// PATCH /api/scheduling/:id/roster / PATCH /api/scheduling/meetings/:id/roster
// Log attendee roll-call for Inception Meeting
// ----------------------------------------------------------------------------
const updateRosterHandler = async (req, res, next) => {
  try {
    const db = req.schedulingDb;
    const { id } = req.params;
    const { rollCall, notes, resolutionsSummary } = req.body || {};
    if (!uuidRegex.test(id)) throw fail(400, 'Invalid meeting ID format.');

    const validation = validateRollCallInput(rollCall);
    if (!validation.ok) throw fail(400, validation.errors[0]);

    const { data: existing, error: fetchErr } = await db.from('project_implementations')
      .select('id,special_order_file_url,status').eq('id', id).maybeSingle();
    if (fetchErr || !existing) throw fail(404, 'Inception meeting not found.');

    let meta = {};
    try { meta = JSON.parse(existing.special_order_file_url || '{}'); } catch { meta = {}; }

    const now = new Date().toISOString();
    const cleanedRoster = buildDefaultRollCall({
      ...meta,
      rollCall: validation.rollCall,
    });
    const summary = summarizeRollCall(cleanedRoster);
    meta.rollCall = cleanedRoster;
    meta.attendees = cleanedRoster.map((r) => (r.name ? `${r.role} (${r.name})` : r.role));
    meta.rosterLoggedAt = now;
    if (notes !== undefined) meta.notes = String(notes || '').trim();
    if (resolutionsSummary !== undefined) meta.resolutionsSummary = String(resolutionsSummary || '').trim();
    meta.updatedAt = now;

    // If all attendees were reset to pending / 0 present while meeting was marked completed, revert to scheduled
    let nextStatus = existing.status;
    if (existing.status === 'completed' && summary.present === 0) {
      nextStatus = 'scheduled';
      meta.status = 'scheduled';
      meta.completedDate = '';
    }

    const { data: updated, error: updateErr } = await db.from('project_implementations')
      .update({
        status: nextStatus,
        special_order_file_url: JSON.stringify(meta),
      })
      .eq('id', id)
      .select(`
        id,
        detailed_proposal_id,
        inception_meeting_date,
        special_order_file_url,
        status,
        created_at,
        detailed_proposals (
          id,
          concept_proposal_id,
          concept_proposals (
            id,
            title,
            proponent_id,
            users (
              id,
              first_name,
              last_name,
              department_id,
              departments (name)
            )
          )
        )
      `)
      .single();

    if (updateErr) throw fail(503, `Failed to save attendee roll-call: ${updateErr.message}`);

    res.json({ success: true, data: formatMeeting(updated) });
  } catch (err) {
    next(err);
  }
};

router.patch('/:id/roster', updateRosterHandler);
router.patch('/meetings/:id/roster', updateRosterHandler);

// ----------------------------------------------------------------------------
// POST & PUT /api/scheduling/:id/minutes / /api/scheduling/meetings/:id/minutes
// Upload official minutes/resolutions of the Inception Meeting
// ----------------------------------------------------------------------------
const saveMinutesHandler = async (req, res, next) => {
  try {
    const db = req.schedulingDb;
    const { id } = req.params;
    if (!uuidRegex.test(id)) throw fail(400, 'Invalid meeting ID format.');

    const { data: existing, error: fetchErr } = await db.from('project_implementations')
      .select('id,special_order_file_url,status').eq('id', id).maybeSingle();
    if (fetchErr || !existing) throw fail(404, 'Inception meeting not found.');

    let meta = {};
    try { meta = JSON.parse(existing.special_order_file_url || '{}'); } catch { meta = {}; }

    let parsedMinutesPdf = req.body?.minutesPdf;
    if (typeof parsedMinutesPdf === 'string' && parsedMinutesPdf.trim()) {
      try { parsedMinutesPdf = JSON.parse(parsedMinutesPdf); } catch { parsedMinutesPdf = null; }
    }

    let parsedRollCall = req.body?.rollCall;
    if (typeof parsedRollCall === 'string' && parsedRollCall.trim()) {
      try { parsedRollCall = JSON.parse(parsedRollCall); } catch { parsedRollCall = null; }
    }

    const validation = validateMinutesInput({
      file: req.file,
      minutesPdf: parsedMinutesPdf,
      existingMinutesPdf: meta.minutesPdf,
      resolutionsSummary: req.body?.resolutionsSummary ?? meta.resolutionsSummary,
      notes: req.body?.notes ?? meta.notes,
    });
    if (!validation.ok) throw fail(400, validation.errors[0]);

    const now = new Date().toISOString();

    if (req.file) {
      const fileUrl = await storeMinutesDocument(db, id, req.file);
      meta.minutesPdf = {
        name: req.file.originalname || 'Inception_Meeting_Minutes.pdf',
        size: req.file.size || 0,
        uploadedAt: now,
        fileUrl,
      };
      meta.minutesUploadedAt = now;
    } else if (parsedMinutesPdf && typeof parsedMinutesPdf === 'object' && parsedMinutesPdf.name) {
      const resolvedFileUrl = parsedMinutesPdf.fileUrl || meta.minutesPdf?.fileUrl || undefined;
      meta.minutesPdf = {
        name: String(parsedMinutesPdf.name).trim(),
        size: Number(parsedMinutesPdf.size) || meta.minutesPdf?.size || 0,
        uploadedAt: now,
        fileUrl: resolvedFileUrl,
        dataUrl: resolvedFileUrl ? undefined : (parsedMinutesPdf.dataUrl || undefined),
      };
      meta.minutesUploadedAt = now;
    } else if (meta.minutesPdf && meta.minutesPdf.name) {
      meta.minutesUploadedAt = now;
    }

    if (req.body?.resolutionsSummary !== undefined) {
      meta.resolutionsSummary = validation.resolutionsSummary;
    }
    if (req.body?.notes !== undefined) {
      meta.notes = validation.notes;
    }
    if (Array.isArray(parsedRollCall) && parsedRollCall.length > 0) {
      const rcCheck = validateRollCallInput(parsedRollCall);
      if (!rcCheck.ok) throw fail(400, rcCheck.errors[0]);
      const cleanedRoster = buildDefaultRollCall({
        ...meta,
        rollCall: rcCheck.rollCall,
      });
      meta.rollCall = cleanedRoster;
      meta.attendees = cleanedRoster.map((r) => (r.name ? `${r.role} (${r.name})` : r.role));
      meta.rosterLoggedAt = meta.rosterLoggedAt || now;
    }

    const markCompleted = req.body?.markCompleted === true || req.body?.markCompleted === 'true' || req.body?.status === 'completed';
    if (markCompleted) {
      const currentSummary = summarizeRollCall(buildDefaultRollCall(meta));
      if (currentSummary.present === 0) {
        throw fail(400, 'At least one attendee must be marked Present before completing the Inception Meeting.');
      }
      if (!meta.minutesPdf || !meta.minutesPdf.name) {
        throw fail(400, 'Official minutes document must be uploaded before completing the Inception Meeting.');
      }
    }
    const nextStatus = markCompleted ? 'completed' : existing.status;
    if (markCompleted) {
      meta.status = 'completed';
      meta.completedDate = req.body?.completedDate || now.split('T')[0];
    }
    meta.updatedAt = now;

    const { data: updated, error: updateErr } = await db.from('project_implementations')
      .update({
        status: nextStatus,
        special_order_file_url: JSON.stringify(meta),
      })
      .eq('id', id)
      .select(`
        id,
        detailed_proposal_id,
        inception_meeting_date,
        special_order_file_url,
        status,
        created_at,
        detailed_proposals (
          id,
          concept_proposal_id,
          concept_proposals (
            id,
            title,
            proponent_id,
            users (
              id,
              first_name,
              last_name,
              department_id,
              departments (name)
            )
          )
        )
      `)
      .single();

    if (updateErr) throw fail(503, `Failed to save inception minutes: ${updateErr.message}`);

    res.json({ success: true, data: formatMeeting(updated) });
  } catch (err) {
    next(err);
  }
};

router.post('/:id/minutes', uploadMinutesMiddleware, saveMinutesHandler);
router.post('/meetings/:id/minutes', uploadMinutesMiddleware, saveMinutesHandler);
router.put('/:id/minutes', uploadMinutesMiddleware, saveMinutesHandler);
router.put('/meetings/:id/minutes', uploadMinutesMiddleware, saveMinutesHandler);

// ----------------------------------------------------------------------------
// DELETE /api/scheduling/:id/minutes / DELETE /api/scheduling/meetings/:id/minutes
// Remove uploaded minutes file
// ----------------------------------------------------------------------------
const deleteMinutesHandler = async (req, res, next) => {
  try {
    const db = req.schedulingDb;
    const { id } = req.params;
    if (!uuidRegex.test(id)) throw fail(400, 'Invalid meeting ID format.');

    const { data: existing, error: fetchErr } = await db.from('project_implementations')
      .select('id,special_order_file_url,status').eq('id', id).maybeSingle();
    if (fetchErr || !existing) throw fail(404, 'Inception meeting not found.');

    let meta = {};
    try { meta = JSON.parse(existing.special_order_file_url || '{}'); } catch { meta = {}; }
    meta.minutesPdf = null;
    meta.minutesUploadedAt = null;
    const nextStatus = existing.status === 'completed' ? 'scheduled' : (existing.status || 'scheduled');
    if (existing.status === 'completed' || meta.status === 'completed') {
      meta.status = 'scheduled';
      meta.completedDate = '';
    }
    meta.updatedAt = new Date().toISOString();

    const { data: updated, error: updateErr } = await db.from('project_implementations')
      .update({
        status: nextStatus,
        special_order_file_url: JSON.stringify(meta),
      })
      .eq('id', id)
      .select(`
        id,
        detailed_proposal_id,
        inception_meeting_date,
        special_order_file_url,
        status,
        created_at,
        detailed_proposals (
          id,
          concept_proposal_id,
          concept_proposals (
            id,
            title,
            proponent_id,
            users (
              id,
              first_name,
              last_name,
              department_id,
              departments (name)
            )
          )
        )
      `)
      .single();

    if (updateErr) throw fail(503, `Failed to remove minutes file: ${updateErr.message}`);

    res.json({ success: true, data: formatMeeting(updated) });
  } catch (err) {
    next(err);
  }
};

router.delete('/:id/minutes', deleteMinutesHandler);
router.delete('/meetings/:id/minutes', deleteMinutesHandler);

// ----------------------------------------------------------------------------
// PATCH /api/scheduling/:id/status / PATCH /api/scheduling/meetings/:id/status - Update meeting status
// ----------------------------------------------------------------------------
const updateStatusHandler = async (req, res, next) => {
  try {
    const db = req.schedulingDb;
    const { id } = req.params;
    const { status, completedDate } = req.body;
    if (!uuidRegex.test(id)) throw fail(400, 'Invalid meeting ID format.');
    if (!status) throw fail(400, 'Status is required.');

    const { data: existing, error: fetchErr } = await db.from('project_implementations')
      .select('special_order_file_url').eq('id', id).maybeSingle();
    if (fetchErr || !existing) throw fail(404, 'Inception meeting not found.');

    let meta = {};
    try { meta = JSON.parse(existing.special_order_file_url || '{}'); } catch { meta = {}; }

    if (status === 'completed') {
      const currentSummary = summarizeRollCall(buildDefaultRollCall(meta));
      if (currentSummary.present === 0) {
        throw fail(400, 'Please mark at least one attendee as Present and save the roll-call roster before completing the meeting.');
      }
      if (!meta.minutesPdf || !meta.minutesPdf.name) {
        throw fail(400, 'Please upload the official minutes and resolutions document before marking the meeting as Completed.');
      }
    }

    meta.status = status;
    if (completedDate) meta.completedDate = completedDate;
    meta.updatedAt = new Date().toISOString();

    const { data: updated, error: updateErr } = await db.from('project_implementations')
      .update({
        status,
        special_order_file_url: JSON.stringify(meta),
      })
      .eq('id', id)
      .select(`
        id,
        detailed_proposal_id,
        inception_meeting_date,
        special_order_file_url,
        status,
        created_at,
        detailed_proposals (
          id,
          concept_proposal_id,
          concept_proposals (
            id,
            title,
            proponent_id,
            users (
              id,
              first_name,
              last_name,
              department_id,
              departments (name)
            )
          )
        )
      `)
      .single();

    if (updateErr) throw fail(503, `Failed to update status: ${updateErr.message}`);

    res.json({ success: true, data: formatMeeting(updated) });
  } catch (err) {
    next(err);
  }
};

router.patch('/:id/status', updateStatusHandler);
router.patch('/meetings/:id/status', updateStatusHandler);

// ----------------------------------------------------------------------------
// PATCH /api/scheduling/:id/special-order / PATCH /api/scheduling/meetings/:id/special-order - Update Special Order status & ref number
// ----------------------------------------------------------------------------
const updateSpecialOrderHandler = async (req, res, next) => {
  try {
    const db = req.schedulingDb;
    const { id } = req.params;
    const { specialOrderStatus, specialOrderNumber } = req.body;
    if (!uuidRegex.test(id)) throw fail(400, 'Invalid meeting ID format.');

    const { data: existing, error: fetchErr } = await db.from('project_implementations')
      .select('special_order_file_url,status').eq('id', id).maybeSingle();
    if (fetchErr || !existing) throw fail(404, 'Inception meeting not found.');

    let meta = {};
    try { meta = JSON.parse(existing.special_order_file_url || '{}'); } catch { meta = {}; }

    if (specialOrderStatus) meta.specialOrderStatus = normalizeSpecialOrderStatus(specialOrderStatus);
    if (specialOrderNumber !== undefined) meta.specialOrderNumber = specialOrderNumber.trim();
    const resolvedSoMeetingStatus = resolveMeetingStatusFromSo(
      meta.specialOrderStatus,
      meta.status || existing.status,
      Boolean(meta.minutesPdf && meta.minutesPdf.name),
      summarizeRollCall(buildDefaultRollCall(meta)).present
    );
    meta.status = resolvedSoMeetingStatus;
    meta.updatedAt = new Date().toISOString();

    const { data: updated, error: updateErr } = await db.from('project_implementations')
      .update({
        status: resolvedSoMeetingStatus,
        special_order_file_url: JSON.stringify(meta),
      })
      .eq('id', id)
      .select(`
        id,
        detailed_proposal_id,
        inception_meeting_date,
        special_order_file_url,
        status,
        created_at,
        detailed_proposals (
          id,
          concept_proposal_id,
          concept_proposals (
            id,
            title,
            proponent_id,
            users (
              id,
              first_name,
              last_name,
              department_id,
              departments (name)
            )
          )
        )
      `)
      .single();

    if (updateErr) throw fail(503, `Failed to update Special Order info: ${updateErr.message}`);

    res.json({ success: true, data: formatMeeting(updated) });
  } catch (err) {
    next(err);
  }
};

router.patch('/:id/special-order', updateSpecialOrderHandler);
router.patch('/meetings/:id/special-order', updateSpecialOrderHandler);

// ----------------------------------------------------------------------------
// DELETE /api/scheduling/:id / DELETE /api/scheduling/meetings/:id - Delete meeting
// ----------------------------------------------------------------------------
const deleteMeetingHandler = async (req, res, next) => {
  try {
    const db = req.schedulingDb;
    const { id } = req.params;
    if (!uuidRegex.test(id)) throw fail(400, 'Invalid meeting ID format.');

    const { error } = await db.from('project_implementations').delete().eq('id', id);
    if (error) throw fail(503, `Failed to delete meeting: ${error.message}`);

    res.json({ success: true, message: 'Inception meeting record deleted.' });
  } catch (err) {
    next(err);
  }
};

router.delete('/:id', deleteMeetingHandler);
router.delete('/meetings/:id', deleteMeetingHandler);

module.exports = router;
