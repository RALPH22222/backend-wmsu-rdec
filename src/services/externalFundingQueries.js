const { fullName } = require('./pipelineQueries');

const fail = (status, message) => Object.assign(new Error(message), { status });
const documentColumns = { manuscript: 'manuscript_path', 'request-form': 'request_form_path', 'approval-letter': 'approval_letter_path' };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const one = (value) => Array.isArray(value) ? value[0] : value;

async function listReceivedExternalFundingRequests(db) {
  const { data, error } = await db.from('external_funding_requests').select(`
    id, title, reference, manuscript_path, manuscript_name, cleared_at, cleared_by, clearance_note, detail:detailed_proposals(id), proponent_id, request_form_name, approval_letter_name, status, submitted_at,
    proponent:users!external_funding_requests_proponent_id_fkey(first_name, middle_name, last_name, suffix, email, departments:department_id(name))
  `).order('submitted_at', { ascending: false, nullsFirst: false }).order('id', { ascending: false });
  if (error) throw error;

  return (data ?? []).map((row) => {
    const person = one(row.proponent);
    return {
      id: row.id, title: row.title, reference: row.reference, manuscriptName: row.manuscript_name, clearedAt: row.cleared_at, clearedBy: row.cleared_by, clearanceNote: row.clearance_note, detailedProposalId: one(row.detail)?.id || null, complete: Boolean(row.title && row.manuscript_path),
      proponent: {
        id: row.proponent_id,
        name: fullName(person) || 'Unknown proponent',
        email: person?.email || '',
        department: one(person?.departments)?.name || '',
      },
      requestFormName: row.request_form_name,
      approvalLetterName: row.approval_letter_name,
      status: row.status,
      submittedAt: row.submitted_at,
    };
  });
}

async function getExternalFundingDocumentUrl(db, requestId, kind) {
  if (!uuid.test(requestId)) throw fail(400, 'Invalid request ID.');
  if (!Object.hasOwn(documentColumns, kind)) throw fail(400, 'Invalid document type.');
  const column = documentColumns[kind];
  const { data, error } = await db.from('external_funding_requests').select(column).eq('id', requestId).maybeSingle();
  if (error) throw error;
  if (!data?.[column]) throw fail(404, 'Request document not found.');

  const signed = await db.storage.from('proposals').createSignedUrl(data[column], 60 * 60);
  if (signed.error || !signed.data?.signedUrl) throw fail(503, 'Unable to open this document. Please try again.');
  return signed.data.signedUrl;
}

module.exports = { listReceivedExternalFundingRequests, getExternalFundingDocumentUrl };
