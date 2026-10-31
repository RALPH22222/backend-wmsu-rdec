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
 * (supporting multiple projects in a joint meeting) when no structured rollCall has been saved yet,
 * and deduplicates attendees who belong to multiple projects.
 */
const buildDefaultRollCall = (meeting = {}) => {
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

  const leaderProjectMap = new Map();
  projects.forEach((proj) => {
    const leader = cleanStr(proj?.leadInvestigator);
    if (!leader) return;
    const key = leader.toLowerCase();
    const title = cleanStr(proj?.projectTitle);
    const college = cleanStr(proj?.studyLeaderCollege || proj?.studyLeaderDepartment);
    const code = cleanStr(proj?.proposalCode);
    if (!leaderProjectMap.has(key)) {
      leaderProjectMap.set(key, {
        name: leader,
        college,
        code,
        titles: title ? [title] : [],
      });
    } else {
      const existing = leaderProjectMap.get(key);
      if (title && !existing.titles.includes(title)) {
        existing.titles.push(title);
      }
      if (!existing.college && college) {
        existing.college = college;
      }
    }
  });

  const getLeaderRoleLabel = (nameKey, fallbackTitle = '') => {
    const info = leaderProjectMap.get(nameKey);
    if (info) {
      if (info.titles.length > 1) {
        return `Study Leader (${info.titles.length} Projects)`;
      }
      if (info.titles.length === 1) {
        return `Study Leader — ${info.titles[0]}`;
      }
    }
    return fallbackTitle ? `Study Leader — ${fallbackTitle}` : 'Study Leader';
  };

  if (Array.isArray(meeting.rollCall) && meeting.rollCall.length > 0) {
    const deduplicated = [];
    const seenByName = new Map();

    meeting.rollCall
      .filter((entry) => !LEGACY_MOCK_IDS.has(cleanStr(entry?.id)))
      .forEach((entry, idx) => {
        const name = cleanStr(entry?.name) || cleanStr(entry?.role) || `Participant ${idx + 1}`;
        const nameKey = name.toLowerCase();
        const rawRole = cleanStr(entry?.role) || 'Study Leader';
        const isStudyLeaderRole = rawRole.toLowerCase().startsWith('study leader');
        const role = (!entry?.isCustom && isStudyLeaderRole && leaderProjectMap.has(nameKey))
          ? getLeaderRoleLabel(nameKey)
          : rawRole;
        const affiliation = cleanStr(entry?.affiliation) || leaderProjectMap.get(nameKey)?.college || '';
        const status = ATTENDANCE_STATUSES.includes(entry?.status) ? entry.status : 'pending';
        let timeIn = status === 'present' ? cleanStr(entry?.timeIn) : '';
        if (status === 'present' && timeIn === '01:30' && cleanStr(meeting.meetingTime) === '09:30') {
          timeIn = '09:30';
        }
        const remarks = cleanStr(entry?.remarks);
        const isCustom = Boolean(entry?.isCustom);

        if (seenByName.has(nameKey)) {
          const existingIdx = seenByName.get(nameKey);
          const current = deduplicated[existingIdx];
          if (current.status === 'pending' && status !== 'pending') {
            current.status = status;
          }
          if (current.status === 'present' && !current.timeIn && timeIn) {
            current.timeIn = timeIn;
          }
          if (!current.remarks && remarks) {
            current.remarks = remarks;
          }
          if (!current.affiliation && affiliation) {
            current.affiliation = affiliation;
          }
          if (isStudyLeaderRole && !leaderProjectMap.has(nameKey) && !current.role.includes('Projects')) {
            current.role = 'Study Leader (Multiple Projects)';
          }
          return;
        }

        seenByName.set(nameKey, deduplicated.length);
        deduplicated.push({
          id: cleanStr(entry?.id) || `rc-${deduplicated.length + 1}`,
          name,
          role,
          affiliation,
          status,
          timeIn,
          remarks,
          isCustom,
        });
      });

    if (deduplicated.length > 0) return deduplicated;
  }

  const roster = [];
  const seenNames = new Set();
  const addEntry = ({ id, name, role, affiliation, isCustom = false }) => {
    const cleanName = cleanStr(name);
    if (!cleanName) return;
    const nameKey = cleanName.toLowerCase();
    if (seenNames.has(nameKey)) return;
    seenNames.add(nameKey);
    roster.push({
      id: id || `rc-${roster.length + 1}`,
      name: cleanName,
      role: cleanStr(role) || 'Participant',
      affiliation: cleanStr(affiliation),
      status: 'pending',
      timeIn: '',
      remarks: '',
      isCustom,
    });
  };

  projects.forEach((proj, idx) => {
    const leader = cleanStr(proj?.leadInvestigator);
    const title = cleanStr(proj?.projectTitle);
    const college = cleanStr(proj?.studyLeaderCollege || proj?.studyLeaderDepartment);
    if (leader) {
      const nameKey = leader.toLowerCase();
      addEntry({
        id: `rc-leader-${idx + 1}`,
        name: leader,
        role: getLeaderRoleLabel(nameKey, title),
        affiliation: college || cleanStr(proj?.proposalCode),
        isCustom: false,
      });
    }
    if (Array.isArray(proj?.coResearchers)) {
      proj.coResearchers.forEach((cr, cIdx) => {
        if (cleanStr(cr?.name)) {
          addEntry({
            id: `rc-coresearcher-${idx + 1}-${cIdx + 1}`,
            name: cleanStr(cr.name),
            role: 'Co-Researcher',
            affiliation: cleanStr(cr.college || cr.department || college),
            isCustom: false,
          });
        }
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
  const seenByName = new Map();

  rollCall.forEach((item, index) => {
    const name = cleanStr(item?.name);
    const role = cleanStr(item?.role) || 'Participant';
    const affiliation = cleanStr(item?.affiliation);
    const status = cleanStr(item?.status) || 'pending';
    const validStatus = ATTENDANCE_STATUSES.includes(status) ? status : 'pending';
    const timeIn = validStatus === 'present' ? cleanStr(item?.timeIn) : '';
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

    const nameKey = name.toLowerCase();
    if (nameKey && seenByName.has(nameKey)) {
      const existingIdx = seenByName.get(nameKey);
      const current = normalized[existingIdx];
      if (current.status === 'pending' && validStatus !== 'pending') {
        current.status = validStatus;
      }
      if (current.status === 'present' && !current.timeIn && timeIn) {
        current.timeIn = timeIn;
      }
      if (!current.remarks && remarks) {
        current.remarks = remarks.slice(0, MAX_REMARKS_LENGTH);
      }
      if (!current.affiliation && affiliation) {
        current.affiliation = affiliation;
      }
      return;
    }

    if (nameKey) {
      seenByName.set(nameKey, normalized.length);
    }

    normalized.push({
      id: cleanStr(item?.id) || `rc-${normalized.length + 1}`,
      name,
      role,
      affiliation,
      status: validStatus,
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
    const extOk = ALLOWED_MINUTES_EXTENSIONS.includes(ext);
    const mimeOk =
      !file.mimetype ||
      ALLOWED_MINUTES_MIMES.includes(file.mimetype) ||
      (extOk && (file.mimetype === 'application/octet-stream' || file.mimetype === 'application/x-zip-compressed'));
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

const MANILA_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Manila',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Today's calendar date in Manila as YYYY-MM-DD. */
const manilaToday = (now = new Date()) => MANILA_DATE.format(now);

/**
 * A meeting may be scheduled for today or later in Manila. When editing, an unchanged date that
 * has already passed is accepted so the other fields of an old meeting can still be saved.
 * Returns { ok: true } or { ok: false, message }.
 */
const validateMeetingDate = (meetingDate, { previousDate = null, now = new Date() } = {}) => {
  const date = typeof meetingDate === 'string' ? meetingDate.trim().slice(0, 10) : '';
  if (!ISO_DATE.test(date)) {
    return { ok: false, message: 'Meeting date must be a valid date (YYYY-MM-DD).' };
  }
  if (date >= manilaToday(now)) return { ok: true };
  const previous = typeof previousDate === 'string' ? previousDate.trim().slice(0, 10) : '';
  if (previous && previous === date) return { ok: true };
  return { ok: false, message: 'Choose today or a later date: the meeting date has already passed.' };
};

module.exports = {
  manilaToday,
  validateMeetingDate,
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
