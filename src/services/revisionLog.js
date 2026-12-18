const { blindCodeFor } = require('./pipelineRules');
const { ITEM_LABEL } = require('./documentCheckRules');
const { manilaDate } = require('./actionSheetDocx');

// RPDU-internal revision history. System entries are derived at read time from the pipeline rows; RPDU's own remarks and
// manual entries live in revision_history_entries. Never expose any of this through proponent or evaluator endpoints.

const MAX_REMARKS = 2000;
const MIN_MANUAL_REMARKS = 3;
const MAX_LABEL = 40;
const fail = (status, message) => Object.assign(new Error(message), { status });
const one = (value) => (Array.isArray(value) ? value[0] : value) || null;

const OUTCOME_LABELS = Object.freeze({
  APPROVED: 'Approved', REJECTED: 'Rejected', REVISION_REQUESTED: 'Revision requested', FORWARDED_TO_REO: 'Forwarded to the REO',
});
const KIND_LABELS = Object.freeze({
  ACTION_SHEET: 'Post-approval Action Sheet',
  WORK_PLAN: 'Post-approval Work Plan',
  TECHNICAL_CERTIFICATE: 'Post-approval Certificate of Technical Review',
});
const KIND_SHORT = Object.freeze({
  ACTION_SHEET: 'Action Sheet',
  WORK_PLAN: 'Work Plan',
  TECHNICAL_CERTIFICATE: 'Technical Certificate',
});
const STAGE_LABELS = Object.freeze({ AIHR: 'Manuscript updated after AIHR' });

const dateOnly = (iso) => {
  if (typeof iso !== 'string' || !iso) return null;
  return /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso : (Number.isFinite(Date.parse(iso)) ? manilaDate(new Date(iso)) : null);
};
const stamp = (iso) => (iso && Number.isFinite(Date.parse(iso)) ? Date.parse(iso) : 0);
const nameOf = (names, id) => (id && names?.[id]) || null;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// Detail lines are read by people (page and .docx export), so the Manila date is spelled out, e.g. "Nov 17, 2026".
const dayLabel = (iso) => {
  const day = dateOnly(iso);
  if (!day) return 'unknown date';
  const [year, month, date] = day.split('-').map(Number);
  return `${MONTHS[month - 1]} ${date}, ${year}`;
};
const fileList = (...pairs) => pairs.filter(([, url]) => typeof url === 'string' && url).map(([label, fileUrl]) => ({ label, fileUrl }));

const returnLine = (names, { returnedAt, returnedBy, note, items }) => {
  const by = nameOf(names, returnedBy);
  const labels = (Array.isArray(items) ? items : []).filter(Boolean).map((item) => ITEM_LABEL[item] || item);
  return `Returned for correction${labels.length ? `: ${labels.join(', ')}` : ''}${by ? ` · by ${by}` : ''} · ${dayLabel(returnedAt)}${note ? ` — ${note}` : ''}`;
};

/** Every return of a revision, oldest first: the ended ones from return_history, then the one still open. */
const returnDetails = (names, revision, past) => {
  const details = [];
  for (const item of past) {
    details.push(returnLine(names, item));
    const by = nameOf(names, item.closedBy);
    details.push(item.outcome === 'WITHDRAWN' ? `Return withdrawn${by ? ` by ${by}` : ''} · ${dayLabel(item.closedAt)}` : `Corrected by the proponent · ${dayLabel(item.closedAt)}`);
  }
  // Corrections made before return_history existed left only corrected_at.
  if (revision.corrected_at && !past.some((item) => item.outcome === 'CORRECTED')) details.push(`Corrected by the proponent · ${dayLabel(revision.corrected_at)}`);
  if (revision.returned_at) details.push(returnLine(names, { returnedAt: revision.returned_at, returnedBy: revision.returned_by, note: revision.return_note, items: revision.return_items }));
  return details;
};
const replacedFiles = (past) => past.flatMap((item) => Object.entries(item.files || {}).map(([key, url]) => [`${ITEM_LABEL[key] || 'File'} (replaced ${dayLabel(item.closedAt)})`, url]));

/**
 * Entries derived from the pipeline rows. Plain rows in, entries out; `names` maps user id -> display name.
 * Each has a stable refKey and `at` (ISO instant) used only for ordering.
 */
const buildSystemEntries = ({ proposal, versions = [], revisions = [], postDocs = [], summaries = [], names = {} } = {}) => {
  const entries = [];
  entries.push({
    refKey: 'submission', kind: 'SUBMISSION', at: proposal?.submitted_at || null, defaultLabel: 'Version 1.0',
    title: 'Original submission', details: [], files: fileList(['Manuscript', proposal?.detailed_file_url]),
  });
  for (const version of versions) {
    if (!version?.id) continue;
    entries.push({
      refKey: `manuscript:${version.id}`, kind: 'MANUSCRIPT', at: version.submitted_at || null,
      defaultLabel: Number.isFinite(Number(version.version_number)) ? `Manuscript v${version.version_number}` : 'Manuscript update',
      title: STAGE_LABELS[version.stage] || 'Manuscript updated', details: [], files: fileList(['Manuscript', version.file_url]),
    });
  }
  for (const revision of revisions) {
    if (!revision?.id) continue;
    const details = [];
    const past = Array.isArray(revision.return_history) ? revision.return_history : [];
    if (revision.proponent_notes) details.push(`Proponent notes: ${revision.proponent_notes}`);
    if (revision.checked_at) {
      const by = nameOf(names, revision.checked_by);
      details.push(`Cross-checked${by ? ` by ${by}` : ''} · ${dayLabel(revision.checked_at)}${revision.check_note ? ` — ${revision.check_note}` : ''}`);
    }
    details.push(...returnDetails(names, revision, past));
    entries.push({
      refKey: `revision:${revision.id}`, kind: 'REVISION', at: revision.submitted_at || null,
      defaultLabel: `Revision ${revision.revision_number}`, title: `Revision ${revision.revision_number} submitted`, details,
      files: fileList(['Revised manuscript', revision.revised_file_url], ['Action Sheet', revision.action_sheet_file_url], ['Revision History', revision.revision_history_file_url], ...replacedFiles(past)),
    });
  }
  for (const doc of postDocs) {
    if (!doc?.id) continue;
    const details = [];
    const state = doc.status === 'CHECKED' ? 'Checked' : doc.status === 'RETURNED' ? 'Returned' : 'Submitted';
    const by = nameOf(names, doc.checked_by);
    details.push(doc.checked_at
      ? `${state}${by ? ` by ${by}` : ''} · ${dayLabel(doc.checked_at)}${doc.check_note ? ` — ${doc.check_note}` : ''}`
      : state);
    const uploader = nameOf(names, doc.uploaded_by);
    if (uploader) details.push(`Uploaded by ${uploader}`);
    entries.push({
      refKey: `post-approval:${doc.id}`, kind: 'POST_APPROVAL', at: doc.uploaded_at || null,
      defaultLabel: `${KIND_SHORT[doc.kind] || 'Post-approval'} v${doc.version}`,
      title: `${KIND_LABELS[doc.kind] || 'Post-approval document'} · v${doc.version}`, details,
      files: fileList([KIND_LABELS[doc.kind] || 'Document', doc.file_url]),
    });
  }
  for (const summary of summaries) {
    if (!summary?.published_at) continue;
    entries.push({
      refKey: `outcome:${summary.round}`, kind: 'OUTCOME', at: summary.published_at, defaultLabel: `Round ${summary.round}`,
      title: `Round ${summary.round} outcome: ${OUTCOME_LABELS[summary.outcome] || String(summary.outcome || 'Published').replace(/_/g, ' ').toLowerCase()}`,
      details: [], files: [],
    });
  }
  return entries;
};

/** Merge derived entries with RPDU's stored rows into the payload entries, oldest first. */
const mergeLog = ({ systemEntries = [], stored = [], names = {} } = {}) => {
  const byRef = new Map(stored.filter((row) => row.ref_key).map((row) => [row.ref_key, row]));
  const withNote = (row) => ({
    remarks: row?.remarks || '',
    remarksBy: row && (row.updated_by || row.created_by) ? nameOf(names, row.updated_by || row.created_by) : null,
    remarksAt: row ? (row.updated_at || row.created_at || null) : null,
  });
  const rows = [];
  for (const entry of systemEntries) {
    const row = byRef.get(entry.refKey) || null;
    const label = row?.version_label || entry.defaultLabel;
    rows.push({
      sort: stamp(entry.at),
      entry: {
        key: entry.refKey, refKey: entry.refKey, entryId: row?.id || null, kind: entry.kind, versionLabel: label,
        date: dateOnly(entry.at), title: entry.title,
        details: entry.details, files: entry.files,
        ...withNote(row),
        editable: { remarks: true, versionLabel: true, date: false, deletable: false },
      },
    });
  }
  for (const row of stored.filter((item) => !item.ref_key)) {
    rows.push({
      sort: row.entry_date ? Date.parse(`${row.entry_date}T12:00:00+08:00`) : stamp(row.created_at),
      entry: {
        key: `manual:${row.id}`, refKey: null, entryId: row.id, kind: 'MANUAL', versionLabel: row.version_label || '',
        date: row.entry_date || dateOnly(row.created_at), title: 'Manual entry', details: [], files: [],
        ...withNote(row),
        editable: { remarks: true, versionLabel: true, date: true, deletable: true },
      },
    });
  }
  // Oldest first; a stable tie-break keeps the system order (submission before its revisions).
  return rows.map((row, index) => ({ ...row, index })).sort((a, b) => a.sort - b.sort || a.index - b.index).map((row) => row.entry);
};

const isIsoDate = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};

/**
 * Validates the POST body. Returns { ok, value: { mode: 'manual'|'remark', ... } } or { ok:false, errors }.
 * `validRefKeys` is the set of system refKeys that exist for this proposal.
 */
const validateCreateInput = (body, { validRefKeys = new Set(), today = manilaDate() } = {}) => {
  const input = body && typeof body === 'object' ? body : {};
  const errors = [];
  const remarks = typeof input.remarks === 'string' ? input.remarks.trim() : '';
  const rawLabel = typeof input.versionLabel === 'string' ? input.versionLabel.trim() : '';
  if (input.versionLabel != null && typeof input.versionLabel !== 'string') errors.push('Version label must be text');
  if (rawLabel.length > MAX_LABEL) errors.push(`Version label must be at most ${MAX_LABEL} characters`);
  if (remarks.length > MAX_REMARKS) errors.push(`Remarks must be at most ${MAX_REMARKS} characters`);

  if (input.refKey != null && input.refKey !== '') {
    if (typeof input.refKey !== 'string' || !validRefKeys.has(input.refKey)) errors.push('Unknown record to attach remarks to');
    if (errors.length) return { ok: false, errors };
    return { ok: true, value: { mode: 'remark', refKey: input.refKey, remarks, versionLabel: rawLabel } };
  }
  if (!isIsoDate(input.entryDate)) errors.push('Date must be a valid YYYY-MM-DD date');
  else if (input.entryDate > today) errors.push('Date cannot be in the future');
  if (remarks.length < MIN_MANUAL_REMARKS) errors.push(`Remarks must be at least ${MIN_MANUAL_REMARKS} characters`);
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: { mode: 'manual', entryDate: input.entryDate, remarks, versionLabel: rawLabel } };
};

/** Validates a PUT body against the stored row being edited. Fields that are absent are left alone. */
const validateUpdateInput = (body, row, { today = manilaDate() } = {}) => {
  const input = body && typeof body === 'object' ? body : {};
  const errors = [];
  const patch = {};
  const manual = !row?.ref_key;
  if (input.remarks !== undefined) {
    if (typeof input.remarks !== 'string') errors.push('Remarks must be text');
    else {
      const remarks = input.remarks.trim();
      if (remarks.length > MAX_REMARKS) errors.push(`Remarks must be at most ${MAX_REMARKS} characters`);
      if (manual && remarks.length < MIN_MANUAL_REMARKS) errors.push(`Remarks must be at least ${MIN_MANUAL_REMARKS} characters`);
      patch.remarks = remarks;
    }
  }
  if (input.versionLabel !== undefined) {
    if (input.versionLabel !== null && typeof input.versionLabel !== 'string') errors.push('Version label must be text');
    else {
      const label = (input.versionLabel || '').trim();
      if (label.length > MAX_LABEL) errors.push(`Version label must be at most ${MAX_LABEL} characters`);
      patch.version_label = label || null;
    }
  }
  if (input.entryDate !== undefined) {
    if (!manual) errors.push('The date of a system entry cannot be changed');
    else if (!isIsoDate(input.entryDate)) errors.push('Date must be a valid YYYY-MM-DD date');
    else if (input.entryDate > today) errors.push('Date cannot be in the future');
    else patch.entry_date = input.entryDate;
  }
  if (!errors.length && Object.keys(patch).length === 0) errors.push('Nothing to update');
  return errors.length ? { ok: false, errors } : { ok: true, value: patch };
};

// ---- database ---------------------------------------------------------------

const run = async (query, what) => {
  const { data, error } = await query;
  if (error) throw fail(error.code === '23505' ? 409 : 503, `Unable to ${what}: ${error.message}`);
  return data;
};
const fullName = (person) => (person ? [person.first_name, person.middle_name, person.last_name, person.suffix].filter(Boolean).join(' ') : '');

const loadRows = async (db, proposalId) => {
  const proposal = await run(db.from('detailed_proposals').select('id, submitted_at, detailed_file_url, concept:concept_proposals!detailed_proposals_concept_proposal_id_fkey(title), external:external_funding_requests!detailed_proposals_external_funding_request_id_fkey(title)').eq('id', proposalId).maybeSingle(), 'read the proposal');
  if (!proposal) throw fail(404, 'Proposal not found.');
  const [versions, revisions, postDocs, summaries, stored] = await Promise.all([
    run(db.from('proposal_manuscript_versions').select('id, version_number, stage, file_url, submitted_at, submitted_by').eq('detailed_proposal_id', proposalId), 'read manuscript versions'),
    run(db.from('proposal_revisions').select('id, revision_number, revised_file_url, action_sheet_file_url, revision_history_file_url, proponent_notes, submitted_at, checked_by, checked_at, check_note, returned_at, returned_by, return_note, return_items, return_history, corrected_at').eq('detailed_proposal_id', proposalId), 'read revisions'),
    run(db.from('post_approval_documents').select('id, kind, version, file_url, uploaded_by, uploaded_at, status, checked_by, checked_at, check_note').eq('detailed_proposal_id', proposalId), 'read post-approval documents'),
    run(db.from('round_summaries').select('round, outcome, published_at').eq('detailed_proposal_id', proposalId), 'read round summaries'),
    run(db.from('revision_history_entries').select('id, ref_key, version_label, entry_date, remarks, created_by, created_at, updated_by, updated_at').eq('detailed_proposal_id', proposalId), 'read the revision history'),
  ]);
  const ids = [...new Set([
    ...revisions.flatMap((r) => [r.checked_by, r.returned_by, ...(r.return_history || []).flatMap((item) => [item.returnedBy, item.closedBy])]), ...postDocs.flatMap((d) => [d.checked_by, d.uploaded_by]),
    ...stored.flatMap((s) => [s.created_by, s.updated_by]),
  ].filter(Boolean))];
  const users = ids.length ? await run(db.from('users').select('id, first_name, middle_name, last_name, suffix').in('id', ids), 'read names') : [];
  const names = Object.fromEntries(users.map((user) => [user.id, fullName(user)]));
  return { proposal, versions, revisions, postDocs, summaries: summaries || [], stored, names };
};

/** The payload for GET. `files[].fileUrl` is the raw storage URL: the route re-signs it, then `finalizePayload` renames it to `url`. */
const getLog = async (db, proposalId) => {
  const rows = await loadRows(db, proposalId);
  const systemEntries = buildSystemEntries(rows);
  const entries = mergeLog({ systemEntries, stored: rows.stored, names: rows.names });
  return {
    code: blindCodeFor(rows.proposal),
    title: one(rows.proposal.concept)?.title || one(rows.proposal.external)?.title || 'Untitled proposal',
    entries,
    counts: { revisions: rows.revisions.length, manual: rows.stored.filter((row) => !row.ref_key).length },
    validRefKeys: systemEntries.map((entry) => entry.refKey),
  };
};

/** After refreshDocumentUrls: file `fileUrl` -> `url`, and drop the internal validRefKeys list. */
const finalizePayload = (payload) => {
  const { validRefKeys, ...rest } = payload; // eslint-disable-line no-unused-vars
  return { ...rest, entries: rest.entries.map((entry) => ({ ...entry, files: entry.files.map(({ label, fileUrl }) => ({ label, url: fileUrl })) })) };
};

const upsertRemark = async (db, proposalId, userId, { refKey, remarks, versionLabel }) => {
  const find = () => run(db.from('revision_history_entries').select('id, remarks, version_label').eq('detailed_proposal_id', proposalId).eq('ref_key', refKey).maybeSingle(), 'read the remark');
  const clear = !remarks && !versionLabel;
  const existing = await find();
  const write = async (row) => {
    if (clear) return run(db.from('revision_history_entries').delete().eq('id', row.id), 'clear the remark');
    return run(db.from('revision_history_entries').update({ remarks, version_label: versionLabel || null, updated_by: userId, updated_at: new Date().toISOString() }).eq('id', row.id), 'save the remark');
  };
  if (existing) return write(existing);
  if (clear) return null;
  const { error } = await db.from('revision_history_entries').insert({ detailed_proposal_id: proposalId, ref_key: refKey, remarks, version_label: versionLabel || null, created_by: userId, updated_by: userId });
  if (!error) return null;
  if (error.code !== '23505') throw fail(503, `Unable to save the remark: ${error.message}`);
  const raced = await find(); // a concurrent request created it first; update that row instead
  if (!raced) throw fail(409, 'The remark changed while saving. Try again.');
  return write(raced);
};

const createManual = async (db, proposalId, userId, { entryDate, remarks, versionLabel }) => {
  await run(db.from('revision_history_entries').insert({ detailed_proposal_id: proposalId, ref_key: null, version_label: versionLabel || null, entry_date: entryDate, remarks, created_by: userId, updated_by: userId }), 'add the entry');
};

const findStored = async (db, proposalId, entryId) => {
  const row = await run(db.from('revision_history_entries').select('id, ref_key, version_label, entry_date, remarks').eq('id', entryId).eq('detailed_proposal_id', proposalId).maybeSingle(), 'read the entry');
  if (!row) throw fail(404, 'Entry not found.');
  return row;
};

const updateStored = async (db, proposalId, userId, entryId, patch) => {
  await run(db.from('revision_history_entries').update({ ...patch, updated_by: userId, updated_at: new Date().toISOString() }).eq('id', entryId).eq('detailed_proposal_id', proposalId), 'save the entry');
};

const deleteManual = async (db, proposalId, entryId) => {
  await run(db.from('revision_history_entries').delete().eq('id', entryId).eq('detailed_proposal_id', proposalId), 'delete the entry');
};

module.exports = {
  MAX_REMARKS, MIN_MANUAL_REMARKS, MAX_LABEL, buildSystemEntries, mergeLog, validateCreateInput, validateUpdateInput, isIsoDate,
  getLog, finalizePayload, upsertRemark, createManual, findStored, updateStored, deleteManual,
};
