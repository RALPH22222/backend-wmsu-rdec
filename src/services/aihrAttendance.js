const { loadAihrConcept } = require('./aihrQueries');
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
  return data;
}

async function saveAttendance(db, conceptId, actorId, body) {
  const input = validateAttendance(body);
  if (!await loadAihrConcept(db, conceptId)) throw fail(404, 'Screened proposal not found.');
  const values = { ...input, updated_by: actorId, updated_at: new Date().toISOString() };
  const result = body.expectedUpdatedAt
    ? await db.from('aihr_presentations').update(values).eq('concept_proposal_id', conceptId).eq('updated_at', body.expectedUpdatedAt).select('*').maybeSingle()
    : await db.from('aihr_presentations').insert({ ...values, concept_proposal_id: conceptId }).select('*').single();
  if (result.error || !result.data) throw fail(result.error ? (['23505', '23514', '40P01'].includes(result.error.code) ? 409 : 503) : 409, result.error?.code === '23514' ? result.error.message : 'Attendance changed or could not be saved. Reload before retrying.');
  return result.data;
}

module.exports = { validateAttendance, readAttendance, saveAttendance };
