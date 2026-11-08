const queries = require('./aihrQueries');
const { isValidDate } = require('./aihrRules');
const fail = (status, message) => Object.assign(new Error(message), { status });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STATUSES = ['PENDING', 'PRESENT', 'ABSENT', 'EXCUSED'];

function validateAttendance(body) {
  if (!body?.presentedOn || !isValidDate(body.presentedOn)) throw fail(400, 'Enter a valid presentation date.');
  if (!Array.isArray(body.participants) || body.participants.length > 200) throw fail(400, 'Attendance must contain at most 200 participants.');
  const ids = new Set();
  const participants = body.participants.map((row) => {
    if (!row || !UUID.test(row.id) || ids.has(row.id)) throw fail(400, 'Each participant needs a unique row ID.');
    ids.add(row.id);
    const result = { id: row.id };
    for (const [key, max, required] of [['name', 200, true], ['role', 120, true], ['affiliation', 255, false], ['note', 2000, false]]) {
      if (typeof row[key] !== 'string' || (required && !row[key].trim()) || row[key].length > max || row[key].includes('\0')) throw fail(400, `Participant ${key} is required or exceeds ${max} characters.`);
      result[key] = row[key].trim();
    }
    if (!STATUSES.includes(row.status)) throw fail(400, 'Choose pending, present, absent, or excused attendance.');
    return { ...result, status: row.status };
  });
  return { presented_on: body.presentedOn, participants };
}

async function readAttendance(db, conceptId) {
  const { data, error } = await db.from('aihr_presentations').select('*').eq('concept_proposal_id', conceptId).maybeSingle();
  if (error) throw fail(503, 'Unable to read attendance. Retry.');
  if (!data) return null;
  const first = Array.isArray(data.participants) ? data.participants[0] : null;
  return {
    ...data,
    status: first?.status || 'PENDING',
    attendee_name: first?.name || null,
    attendee_role: first?.role || null,
  };
}

async function saveAttendance(db, conceptId, actorId, body) {
  const concept = await queries.loadAihrConcept(db, conceptId);
  if (!concept) throw fail(404, 'Screened proposal not found.');

  let input;
  if (body?.status && STATUSES.includes(String(body.status).toUpperCase())) {
    const status = String(body.status).toUpperCase();
    const presentedOn = body.presentedOn || concept.invitation?.event_date;
    if (!presentedOn || !isValidDate(presentedOn)) {
      throw fail(400, 'An AIHR invitation with an event date is required before recording attendance.');
    }
    const approvedProxy = (concept.invitation?.proxy_requests || []).find((p) => p.status === 'APPROVED' && (p.invitation_round || 1) === (concept.invitation?.round_number || 1));
    const attendeeName = approvedProxy
      ? `${approvedProxy.proxy_name} (${approvedProxy.proxy_position})`
      : (concept.proponent?.name || 'Proponent');
    const attendeeRole = approvedProxy ? 'PROXY' : 'PROPONENT';
    const attendeeId = approvedProxy?.id || concept.proponent?.id || '00000000-0000-4000-8000-000000000001';

    input = {
      presented_on: presentedOn,
      participants: [{
        id: attendeeId,
        name: attendeeName,
        role: attendeeRole,
        affiliation: concept.proponent?.department || '',
        note: approvedProxy ? `Approved proxy for ${concept.proponent?.name || 'proponent'}` : '',
        status,
      }],
    };
  } else {
    input = validateAttendance(body);
  }

  const values = { ...input, updated_by: actorId, updated_at: new Date().toISOString() };
  const existing = await db.from('aihr_presentations').select('updated_at').eq('concept_proposal_id', conceptId).maybeSingle();
  if (existing.error) throw fail(503, 'Unable to check existing attendance.');

  let result;
  if (existing.data) {
    let query = db.from('aihr_presentations').update(values).eq('concept_proposal_id', conceptId);
    if (body?.expectedUpdatedAt) {
      query = query.eq('updated_at', body.expectedUpdatedAt);
    }
    result = await query.select('*').maybeSingle();
  } else {
    result = await db.from('aihr_presentations').insert({ ...values, concept_proposal_id: conceptId }).select('*').single();
  }

  if (result.error || !result.data) {
    throw fail(
      result.error ? (['23505', '23514', '40P01'].includes(result.error.code) ? 409 : 503) : 409,
      result.error?.code === '23514' ? result.error.message : 'Attendance changed or could not be saved. Reload before retrying.'
    );
  }

  const first = Array.isArray(result.data.participants) ? result.data.participants[0] : null;
  return {
    ...result.data,
    status: first?.status || 'PENDING',
    attendee_name: first?.name || null,
    attendee_role: first?.role || null,
  };
}

module.exports = { validateAttendance, readAttendance, saveAttendance };
