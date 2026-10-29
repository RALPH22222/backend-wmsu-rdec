const { randomUUID } = require('node:crypto');
const { storeExternalFundingFile } = require('./pipelineStorage');
const fail = (status, message) => Object.assign(new Error(message), { status });

async function saveExternalPacket(db, { actorId, ownerId, requestId, body, files }) {
  let existing;
  if (requestId) {
    let query = db.from('external_funding_requests').select('*').eq('id', requestId);
    if (ownerId) query = query.eq('proponent_id', ownerId);
    const result = await query.maybeSingle();
    if (result.error) throw fail(503, 'Unable to read the external packet.');
    existing = result.data;
    if (!existing) throw fail(404, 'Request not found.');
    if (existing.cleared_at) throw fail(409, 'The packet is locked after Head clearance.');
    if (existing.title && existing.manuscript_path && existing.request_form_path && existing.approval_letter_path) throw fail(409, 'This packet is already complete.');
  }
  const title = typeof body?.title === 'string' ? body.title.trim() : existing?.title || '';
  const reference = typeof body?.reference === 'string' ? body.reference.trim() : existing?.reference || '';
  if (!title || title.length > 255 || reference.length > 255) throw fail(400, 'Enter a proposal title (up to 255 characters) and an optional reference (up to 255 characters).');
  const required = [
    ['manuscript_file', 'manuscript', 'manuscript_path', 'manuscript_name'],
    ['request_form_file', 'request-form', 'request_form_path', 'request_form_name'],
    ['approval_letter_file', 'approval-letter', 'approval_letter_path', 'approval_letter_name'],
  ];
  for (const [field, , column] of required) {
    if (!files?.[field]?.[0] && !existing?.[column]) throw fail(400, 'Upload the manuscript, completed endorsement form, and approval letter.');
    if (existing?.[column] && files?.[field]?.[0]) throw fail(409, 'Legacy completion preserves existing documents. Upload only missing files.');
  }
  const id = existing?.id || randomUUID();
  const uploaded = [];
  const values = { title, reference, updated_by: actorId, updated_at: new Date().toISOString() };
  try {
    for (const [field, kind, column, name] of required) {
      const file = files?.[field]?.[0];
      if (!file) continue;
      const path = await storeExternalFundingFile(db, id, kind, file);
      uploaded.push(path); values[column] = path; values[name] = file.originalname;
      if (kind === 'manuscript') values.manuscript_size = file.size;
    }
    let result;
    if (existing) {
      let query = db.from('external_funding_requests').update(values).eq('id', id).is('cleared_at', null);
      query = existing.updated_at ? query.eq('updated_at', existing.updated_at) : query.is('updated_at', null);
      result = await query.select('*').maybeSingle();
    } else {
      result = await db.from('external_funding_requests').insert({ ...values, id, proponent_id: ownerId, status: 'SUBMITTED' }).select('*').single();
    }
    if (result.error || !result.data) throw fail(result.error ? (result.error.code === '23514' ? 409 : 503) : 409, result.error?.message || 'The packet changed. Reload before retrying.');
    return result.data;
  } catch (error) {
    if (uploaded.length) {
      const cleanup = await db.storage.from('proposals').remove(uploaded);
      if (cleanup.error) console.error('External packet cleanup failed:', cleanup.error.message);
    }
    throw error;
  }
}

module.exports = { saveExternalPacket };
