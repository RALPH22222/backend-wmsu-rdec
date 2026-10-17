// Pure validation and normalization helpers for Inception Meeting Roster & Minutes.
const path = require('path');

const ATTENDANCE_STATUSES = Object.freeze(['present', 'absent', 'excused', 'pending']);
const ALLOWED_MINUTES_EXTENSIONS = Object.freeze(['.pdf', '.doc', '.docx']);
const ALLOWED_MINUTES_MIMES = Object.freeze([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);
const MAX_MINUTES_FILE_SIZE = 15 * 1024 * 1024; // 15 MB
const MAX_RESOLUTIONS_LENGTH = 10000;
const MAX_REMARKS_LENGTH = 500;

const cleanStr = (val) => (typeof val === 'string' ? val.trim() : '');

const LEGACY_MOCK_IDS = new Set([
  'rc-rpdu-head',
  'rc-rdec-director',
  'rc-college-dean',
  'rc-reo-officer',
]);

/**
 * Builds a default roll-call roster from an inception meeting's projects
 * (supporting multiple projects in a joint meeting) when no structured rollCall has been saved yet.
 */
const buildDefaultRollCall = (meeting = {}) => {
  if (Array.isArray(meeting.rollCall) && meeting.rollCall.length > 0) {
    const cleaned = meeting.rollCall
      .filter((entry) => !LEGACY_MOCK_IDS.has(cleanStr(entry?.id)))
      .map((entry, idx) => ({
        id: cleanStr(entry.id) || `rc-${idx + 1}`,
        name: cleanStr(entry.name) || cleanStr(entry.role) || `Participant ${idx + 1}`,
        role: cleanStr(entry.role) || 'Study Leader',
        affiliation: cleanStr(entry.affiliation) || '',
        status: ATTENDANCE_STATUSES.includes(entry.status) ? entry.status : 'pending',
        timeIn: cleanStr(entry.timeIn) || '',
        remarks: cleanStr(entry.remarks) || '',
        isCustom: Boolean(entry.isCustom),
      }));
    if (cleaned.length > 0) return cleaned;
  }

  const roster = [];
  const seenKeys = new Set();
  const addEntry = ({ id, name, role, affiliation, isCustom = false }) => {
    const key = `${cleanStr(name).toLowerCase()}::${cleanStr(role).toLowerCase()}::${cleanStr(affiliation).toLowerCase()}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    roster.push({
      id: id || `rc-${roster.length + 1}`,
      name: cleanStr(name),
      role: cleanStr(role),
      affiliation: cleanStr(affiliation),
      status: 'pending',
      timeIn: '',
      remarks: '',
      isCustom,
    });
  };

  const projects = Array.isArray(meeting.projects) && meeting.projects.length > 0
    ? meeting.projects
    : (meeting.leadInvestigator || meeting.projectTitle
        ? [{
            leadInvestigator: meeting.leadInvestigator,
            studyLeaderCollege: meeting.studyLeaderCollege,
            studyLeaderDepartment: meeting.studyLeaderDepartment,
            projectTitle: meeting.projectTitle,
            proposalCode: meeting.proposalCode,
          }]
        : []);

  projects.forEach((proj, idx) => {
    const leader = cleanStr(proj.leadInvestigator);
    const title = cleanStr(proj.projectTitle);
    const college = cleanStr(proj.studyLeaderCollege || proj.studyLeaderDepartment);
    if (leader) {
      addEntry({
        id: `rc-leader-${idx + 1}`,
        name: leader,
        role: title ? `Study Leader — ${title}` : 'Study Leader',
        affiliation: college || cleanStr(proj.proposalCode),
        isCustom: false,
      });
    }
  });

  if (Array.isArray(meeting.coResearchers)) {
    meeting.coResearchers.forEach((cr, idx) => {
      if (cleanStr(cr?.name)) {
        addEntry({
          id: `rc-coresearcher-${idx + 1}`,
          name: cleanStr(cr.name),
          role: 'Co-Researcher',
          affiliation: cleanStr(cr.college || cr.department),
          isCustom: false,
        });
      }
    });
  }

  return roster;
};

/**
 * Validates and normalizes a roll-call array submitted by RPDU staff.
 */
const validateRollCallInput = (rollCall) => {
  const errors = [];
  if (!Array.isArray(rollCall)) {
    return { ok: false, errors: ['Attendee roll-call must be an array of roster entries.'], rollCall: [] };
  }
  if (rollCall.length === 0) {
    return { ok: false, errors: ['At least one attendee must be listed in the inception meeting roster.'], rollCall: [] };
  }

  const normalized = [];
  rollCall.forEach((item, index) => {
    const name = cleanStr(item?.name);
    const role = cleanStr(item?.role) || 'Participant';
    const affiliation = cleanStr(item?.affiliation);
    const status = cleanStr(item?.status) || 'pending';
    const timeIn = cleanStr(item?.timeIn);
    const remarks = cleanStr(item?.remarks);

    if (!name) {
      errors.push(`Row ${index + 1}: Attendee name is required.`);
    }
    if (!ATTENDANCE_STATUSES.includes(status)) {
      errors.push(`Row ${index + 1}: Invalid attendance status "${status}".`);
    }
    if (remarks.length > MAX_REMARKS_LENGTH) {
      errors.push(`Row ${index + 1}: Remarks must not exceed ${MAX_REMARKS_LENGTH} characters.`);
    }

    normalized.push({
      id: cleanStr(item?.id) || `rc-${index + 1}`,
      name,
      role,
      affiliation,
      status: ATTENDANCE_STATUSES.includes(status) ? status : 'pending',
      timeIn,
      remarks: remarks.slice(0, MAX_REMARKS_LENGTH),
      isCustom: Boolean(item?.isCustom),
    });
  });

  return {
    ok: errors.length === 0,
    errors,
    rollCall: normalized,
  };
};

/**
 * Summarizes attendance counts for a roll-call array.
 */
const summarizeRollCall = (rollCall = []) => {
  const list = Array.isArray(rollCall) ? rollCall : [];
  let present = 0;
  let excused = 0;
  let absent = 0;
  let pending = 0;

  for (const item of list) {
    if (item?.status === 'present') present += 1;
    else if (item?.status === 'excused') excused += 1;
    else if (item?.status === 'absent') absent += 1;
    else pending += 1;
  }

  return {
    total: list.length,
    present,
    excused,
    absent,
    pending,
    allLogged: list.length > 0 && pending === 0,
  };
};

/**
 * Validates official minutes file and resolutions text.
 */
const validateMinutesInput = ({ file, minutesPdf, existingMinutesPdf, resolutionsSummary, notes }) => {
  const errors = [];
  const summary = cleanStr(resolutionsSummary);
  const cleanNotes = cleanStr(notes);

  if (summary.length > MAX_RESOLUTIONS_LENGTH) {
    errors.push(`Resolutions summary must not exceed ${MAX_RESOLUTIONS_LENGTH} characters.`);
  }
  if (cleanNotes.length > MAX_RESOLUTIONS_LENGTH) {
    errors.push(`Meeting notes must not exceed ${MAX_RESOLUTIONS_LENGTH} characters.`);
  }

  if (file) {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const mimeOk = !file.mimetype || ALLOWED_MINUTES_MIMES.includes(file.mimetype);
    const extOk = ALLOWED_MINUTES_EXTENSIONS.includes(ext);
    if (!extOk || !mimeOk) {
      errors.push('Invalid minutes file format. Only PDF (.pdf) and Word documents (.doc, .docx) are allowed.');
    }
    if (typeof file.size === 'number' && file.size > MAX_MINUTES_FILE_SIZE) {
      errors.push('Minutes file size exceeds the 15 MB limit.');
    }
  } else if (minutesPdf && typeof minutesPdf === 'object') {
    const ext = path.extname(minutesPdf.name || '').toLowerCase();
    if (ext && !ALLOWED_MINUTES_EXTENSIONS.includes(ext)) {
      errors.push('Invalid minutes file format. Only PDF (.pdf) and Word documents (.doc, .docx) are allowed.');
    }
    if (typeof minutesPdf.size === 'number' && minutesPdf.size > MAX_MINUTES_FILE_SIZE) {
      errors.push('Minutes file size exceeds the 15 MB limit.');
    }
  }

  const hasDocument = Boolean(file) || Boolean(minutesPdf?.name) || Boolean(existingMinutesPdf?.name);
  if (!hasDocument && !summary) {
    errors.push('Upload the official minutes document or enter the key resolutions of the Inception Meeting.');
  }

  return {
    ok: errors.length === 0,
    errors,
    resolutionsSummary: summary,
    notes: cleanNotes,
  };
};

module.exports = {
  ATTENDANCE_STATUSES,
  ALLOWED_MINUTES_EXTENSIONS,
  ALLOWED_MINUTES_MIMES,
  MAX_MINUTES_FILE_SIZE,
  MAX_RESOLUTIONS_LENGTH,
  MAX_REMARKS_LENGTH,
  buildDefaultRollCall,
  validateRollCallInput,
  summarizeRollCall,
  validateMinutesInput,
};
