const rules = require('./documentCheckRules');
const { fullName } = require('./pipelineQueries');
const { storeProposalFile, removeStoredFiles } = require('./pipelineStorage');

const fail = (status, message) => Object.assign(new Error(message), { status });

const PROPOSAL_COLUMNS = 'id, concept_proposal_id, proponent_id, status, current_round, detailed_file_url';
const REVISION_COLUMNS = 'id, detailed_proposal_id, revision_number, revised_file_url, action_sheet_file_url, revision_history_file_url, submitted_at, checked_by, checked_at, check_note, returned_by, returned_at, return_note, return_items, return_history, corrected_at';
const DOCUMENT_COLUMNS = 'id, detailed_proposal_id, kind, version, file_url, uploaded_by, uploaded_at, status, checked_by, checked_at, check_note';

const read = async (query, what) => {
  const { data, error } = await query;
  if (error) throw fail(503, `Unable to read ${what}: ${error.message}`);
  return data;
};
const write = async (query, what) => {
  const { data, error } = await query;
  if (error) throw fail(503, `Unable to save ${what}: ${error.message}`);
  return data;
};

const load = async (db, proposalId) => {
  const proposal = await read(db.from('detailed_proposals').select(PROPOSAL_COLUMNS).eq('id', proposalId).maybeSingle(), 'the proposal');
  if (!proposal) throw fail(404, 'Detailed proposal not found.');
  const [revisions, documents, budget] = await Promise.all([
    read(db.from('proposal_revisions').select(REVISION_COLUMNS).eq('detailed_proposal_id', proposalId).order('revision_number'), 'the revisions'),
    read(db.from('post_approval_documents').select(DOCUMENT_COLUMNS).eq('detailed_proposal_id', proposalId).order('version'), 'the post-approval documents'),
    read(db.from('budget_allocations').select('id').eq('detailed_proposal_id', proposalId).limit(1), 'the budget allocation'),
  ]);
  return { proposal, revisions: revisions || [], documents: documents || [], hasBudget: Boolean(budget?.length) };
};

const loadNames = async (db, ids) => {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const users = await read(db.from('users').select('id, first_name, middle_name, last_name, suffix').in('id', unique), 'the staff names');
  return new Map((users || []).map((u) => [u.id, fullName(u) || 'RPDU staff']));
};

const appendNote = (db, proposal, note, by) =>
  write(db.from('detailed_proposal_status_history').insert({ detailed_proposal_id: proposal.id, status: proposal.status, round: proposal.current_round, note, changed_by: by || null }).select('id').single(), 'the history note');

// `revisionHistoryFileUrl` (not `revisionHistoryUrl`) so refreshDocumentUrls re-signs it.
const filesOf = (r) => ({ manuscriptUrl: r.revised_file_url, actionSheetUrl: r.action_sheet_file_url || null, revisionHistoryFileUrl: r.revision_history_file_url });
const viewOf = (r) => ({ id: r.id, revisionNumber: r.revision_number, checkedAt: r.checked_at, returnedAt: r.returned_at });

/**
 * `return_history` with the open return appended once it ends (CORRECTED or WITHDRAWN). Written in the same update that clears the
 * open return, so it is never lost. RPDU-internal: only revisionLog.js reads it. `files` are the files a correction replaced.
 */
const closeReturn = (r, { outcome, by, at, files = {} }) => [...(Array.isArray(r.return_history) ? r.return_history : []), {
  returnedAt: r.returned_at, returnedBy: r.returned_by || null, note: r.return_note || '', items: rules.normalizeItems(r.return_items),
  outcome, closedAt: at, closedBy: by || null, files,
}];

// ---- RPDU view --------------------------------------------------------------

const rpduPayload = async (db, proposalId) => {
  const { proposal, revisions, documents, hasBudget } = await load(db, proposalId);
  const names = await loadNames(db, [...revisions.flatMap((r) => [r.checked_by, r.returned_by]), ...documents.map((d) => d.checked_by)]);
  const all = revisions.map((r) => ({ id: r.id, revisionNumber: r.revision_number }));

  const revisionRows = revisions.map((r) => {
    const view = viewOf(r);
    return {
      id: r.id, revisionNumber: r.revision_number, submittedAt: r.submitted_at, correctedAt: r.corrected_at || null,
      isLatest: rules.isLatestRevision(all, r.id), files: filesOf(r), state: rules.revisionState(view),
      check: r.checked_at ? { by: names.get(r.checked_by) || null, at: r.checked_at, note: r.check_note || '' } : null,
      returned: r.returned_at ? { by: names.get(r.returned_by) || null, at: r.returned_at, note: r.return_note || '', items: rules.normalizeItems(r.return_items) } : null,
      canReturn: rules.canReturnRevision({ status: proposal.status, revision: view, revisions: all }).ok,
      canWithdrawReturn: rules.canWithdrawReturn({ status: proposal.status, revision: view }).ok,
    };
  }).sort((a, b) => b.revisionNumber - a.revisionNumber);

  const present = (d) => ({
    id: d.id, version: d.version, fileUrl: d.file_url, uploadedAt: d.uploaded_at, status: d.status,
    checkedBy: d.checked_by ? names.get(d.checked_by) || null : null, checkedAt: d.checked_at || null, note: d.check_note || '',
  });
  const postApproval = rules.POST_APPROVAL_KINDS.map((kind) => {
    const ofKind = documents.filter((d) => d.kind === kind).sort((a, b) => b.version - a.version);
    const currentVersion = rules.currentVersionOf(documents, kind);
    const latest = ofKind[0];
    const can = (outcome) => rules.canCheckPostApproval({ status: proposal.status, document: latest, currentVersion, outcome, hasBudget }).ok;
    return {
      kind,
      current: latest ? { ...present(latest), canCheck: can('CHECKED'), canUndo: can('SUBMITTED') } : null,
      history: ofKind.slice(1).map(present),
    };
  });

  const summary = rules.summarize({ revisions: revisionRows, current: postApproval.filter((g) => g.current).map((g) => g.current) });
  return { revisions: revisionRows, postApproval, summary };
};

const returnRevision = async (db, { proposalId, revisionId, actorId, returned, note, items }) => {
  const { proposal, revisions } = await load(db, proposalId);
  const revision = revisions.find((r) => r.id === revisionId);
  if (!revision) throw fail(404, 'Revision not found.');
  const view = viewOf(revision);
  const label = `Revision ${revision.revision_number}`;

  if (returned === false) {
    const gate = rules.canWithdrawReturn({ status: proposal.status, revision: view });
    if (!gate.ok) throw fail(409, gate.reason);
    const updated = await write(db.from('proposal_revisions')
      .update({ returned_by: null, returned_at: null, return_note: null, return_items: [], return_history: closeReturn(revision, { outcome: 'WITHDRAWN', by: actorId, at: new Date().toISOString() }) })
      .eq('id', revisionId).eq('detailed_proposal_id', proposalId).eq('returned_at', revision.returned_at).select('id'), 'the withdrawal');
    if (!updated?.length) throw fail(409, 'The revision changed. Refresh and try again.');
    await appendNote(db, proposal, `${label} return withdrawn`, actorId);
    return rpduPayload(db, proposalId);
  }

  if (returned !== true) throw fail(400, '`returned` must be true or false.');
  const gate = rules.canReturnRevision({ status: proposal.status, revision: view, revisions: revisions.map((r) => ({ id: r.id, revisionNumber: r.revision_number })) });
  if (!gate.ok) throw fail(409, gate.reason);
  const input = rules.validateReturnInput({ note, items });
  if (!input.ok) throw fail(400, input.reason);
  const updated = await write(db.from('proposal_revisions')
    .update({ returned_by: actorId, returned_at: new Date().toISOString(), return_note: input.note, return_items: input.items })
    .eq('id', revisionId).eq('detailed_proposal_id', proposalId).is('returned_at', null).is('checked_at', null).select('id'), 'the return');
  if (!updated?.length) throw fail(409, 'The revision changed. Refresh and try again.');
  await appendNote(db, proposal, `${label} returned for correction: ${rules.itemsLabel(input.items)}`, actorId);
  return rpduPayload(db, proposalId);
};

/** Keeps `technical_clearances` aligned when an uploaded Certificate of Technical Review is approved or undone. */
const syncTechnicalClearance = async (db, { proposal, document, previousStatus, outcome, actorId, checkedAt }) => {
  if (document.kind !== 'TECHNICAL_CERTIFICATE') return;
  if (outcome === 'CHECKED') {
    await write(
      db.from('technical_clearances').upsert(
        {
          detailed_proposal_id: proposal.id,
          clearance_file_url: document.file_url,
          issued_by: actorId,
          issued_at: checkedAt,
        },
        { onConflict: 'detailed_proposal_id' },
      ).select('id'),
      'the technical clearance',
    );
    return;
  }
  if (outcome === 'SUBMITTED' && previousStatus === 'CHECKED') {
    const legacy = proposal.concept_proposal_id
      ? await read(
          db.from('official_letters')
            .select('id, issued_by, issued_at')
            .eq('concept_proposal_id', proposal.concept_proposal_id)
            .eq('template_code', 'WMSU-RPDU-CERT-001.00')
            .maybeSingle(),
          'legacy technical certificates',
        )
      : null;
    if (legacy) {
      await write(
        db.from('technical_clearances')
          .update({ clearance_file_url: `/rpdu/letters?issued=${legacy.id}`, issued_by: legacy.issued_by, issued_at: legacy.issued_at })
          .eq('detailed_proposal_id', proposal.id)
          .select('id'),
        'the technical clearance restore',
      );
    } else {
      await write(
        db.from('technical_clearances').delete().eq('detailed_proposal_id', proposal.id).select('id'),
        'the technical clearance removal',
      );
    }
  }
};

const checkPostApprovalDocument = async (db, { proposalId, documentId, actorId, outcome, note }) => {
  const { proposal, documents, hasBudget } = await load(db, proposalId);
  const document = documents.find((d) => d.id === documentId);
  if (!document) throw fail(404, 'Document not found.');
  const input = rules.validatePostApprovalInput({ outcome, note });
  if (!input.ok) throw fail(400, input.reason);
  const gate = rules.canCheckPostApproval({
    status: proposal.status, document, currentVersion: rules.currentVersionOf(documents, document.kind), outcome: input.outcome, hasBudget,
  });
  if (!gate.ok) throw fail(409, gate.reason);

  const previous = {
    status: document.status,
    checked_by: document.checked_by,
    checked_at: document.checked_at,
    check_note: document.check_note,
  };
  const checkedAt = new Date().toISOString();
  const patch = input.outcome === 'SUBMITTED'
    ? { status: 'SUBMITTED', checked_by: null, checked_at: null, check_note: null }
    : { status: input.outcome, checked_by: actorId, checked_at: checkedAt, check_note: input.note || null };
  const updated = await write(db.from('post_approval_documents').update(patch)
    .eq('id', documentId).eq('detailed_proposal_id', proposalId).eq('status', previous.status).select('id'), 'the document check');
  if (!updated?.length) throw fail(409, 'The document changed. Refresh and try again.');

  try {
    await syncTechnicalClearance(db, { proposal, document, previousStatus: previous.status, outcome: input.outcome, actorId, checkedAt });
  } catch (error) {
    await db.from('post_approval_documents').update(previous).eq('id', documentId).eq('detailed_proposal_id', proposalId).select('id');
    throw error;
  }

  const name = `Post-approval ${rules.KIND_LABEL[document.kind]} (version ${document.version})`;
  const text = input.outcome === 'CHECKED' ? `${name} checked` : input.outcome === 'RETURNED' ? `${name} returned for correction` : `${name} check undone`;
  await appendNote(db, proposal, input.outcome === 'RETURNED' ? `${text}: ${input.note}` : text, actorId);
  return rpduPayload(db, proposalId);
};

// ---- Proponent view -----------------------------------------------------------

const mustOwn = async (db, proposalId, userId) => {
  const proposal = await read(db.from('detailed_proposals').select(PROPOSAL_COLUMNS).eq('id', proposalId).maybeSingle(), 'the proposal');
  if (!proposal || proposal.proponent_id !== userId) throw fail(404, 'Detailed proposal not found.');
  return proposal;
};

const returnedRevisionsFor = async (db, proposalId, userId) => {
  await mustOwn(db, proposalId, userId);
  const rows = await read(db.from('proposal_revisions').select(REVISION_COLUMNS).eq('detailed_proposal_id', proposalId).not('returned_at', 'is', null).order('revision_number'), 'the returned revisions');
  return (rows || []).map((r) => ({
    id: r.id, revisionNumber: r.revision_number, returnedAt: r.returned_at, note: r.return_note || '',
    items: rules.normalizeItems(r.return_items), files: filesOf(r),
  }));
};

const FIELD_FOR_ITEM = { MANUSCRIPT: 'revised_file', ACTION_SHEET: 'action_sheet_file', REVISION_HISTORY: 'revision_history_file' };
const COLUMN_FOR_ITEM = { MANUSCRIPT: 'revised_file_url', ACTION_SHEET: 'action_sheet_file_url', REVISION_HISTORY: 'revision_history_file_url' };
const KIND_FOR_ITEM = { MANUSCRIPT: 'revision', ACTION_SHEET: 'revision-action-sheet', REVISION_HISTORY: 'revision-history' };

const correctRevision = async (db, { proposalId, revisionId, userId, uploaded }) => {
  const proposal = await mustOwn(db, proposalId, userId);
  const revision = await read(db.from('proposal_revisions').select(REVISION_COLUMNS).eq('id', revisionId).eq('detailed_proposal_id', proposalId).maybeSingle(), 'the revision');
  if (!revision) throw fail(404, 'Revision not found.');
  const gate = rules.canCorrectRevision({ status: proposal.status, revision: { returnedAt: revision.returned_at }, proponentId: proposal.proponent_id, userId });
  if (!gate.ok) throw fail(409, gate.reason);

  const byItem = Object.fromEntries(rules.REVISION_ITEMS.map((item) => [item, uploaded?.[FIELD_FOR_ITEM[item]]?.[0] || null]));
  const missing = rules.missingCorrectionItems({ returnedItems: revision.return_items, files: byItem });
  if (missing.length) throw fail(400, `Attach a replacement for: ${rules.itemsLabel(missing)}.`);

  const replaced = rules.REVISION_ITEMS.filter((item) => byItem[item]);
  const stored = {};
  try {
    await Promise.all(replaced.map(async (item) => { stored[item] = await storeProposalFile(db, proposalId, `${KIND_FOR_ITEM[item]}-${revision.revision_number}-corrected`, byItem[item]); }));
  } catch (error) { await removeStoredFiles(db, Object.values(stored)); throw error; }

  const now = new Date().toISOString();
  const replacedFiles = Object.fromEntries(replaced.filter((item) => revision[COLUMN_FOR_ITEM[item]]).map((item) => [item, revision[COLUMN_FOR_ITEM[item]]]));
  const patch = {
    corrected_at: now, returned_by: null, returned_at: null, return_note: null, return_items: [],
    return_history: closeReturn(revision, { outcome: 'CORRECTED', by: userId, at: now, files: replacedFiles }),
  };
  for (const item of replaced) patch[COLUMN_FOR_ITEM[item]] = stored[item];
  let updated;
  try {
    updated = await write(db.from('proposal_revisions').update(patch).eq('id', revisionId).eq('detailed_proposal_id', proposalId).eq('returned_at', revision.returned_at).is('checked_at', null).select('id'), 'the correction');
  } catch (error) { await removeStoredFiles(db, Object.values(stored)); throw error; }
  if (!updated?.length) { await removeStoredFiles(db, Object.values(stored)); throw fail(409, 'This revision changed. Refresh and try again.'); }

  // uploadRevision keeps a revision's manuscript on the revision row, so detailed_file_url rarely equals it;
  // when it does, the proposal's current manuscript moves with the correction.
  const oldManuscript = revision.revised_file_url;
  if (stored.MANUSCRIPT && proposal.detailed_file_url === oldManuscript) {
    const { data: moved, error } = await db.from('detailed_proposals').update({ detailed_file_url: stored.MANUSCRIPT, updated_at: now }).eq('id', proposalId).eq('detailed_file_url', oldManuscript).select('id');
    if (error || !moved?.length) {
      // Restore the returned state so nothing is half-applied.
      const { error: restoreError } = await db.from('proposal_revisions').update({ ...Object.fromEntries(replaced.map((item) => [COLUMN_FOR_ITEM[item], revision[COLUMN_FOR_ITEM[item]]])), corrected_at: revision.corrected_at, returned_by: revision.returned_by, returned_at: revision.returned_at, return_note: revision.return_note, return_items: revision.return_items, return_history: revision.return_history || [] }).eq('id', revisionId);
      if (!restoreError) await removeStoredFiles(db, Object.values(stored)); // otherwise the row still links them
      throw fail(409, `The current manuscript could not be replaced${error ? `: ${error.message}` : ''}. Contact RPDU.`);
    }
  }
  // The replaced files stay in storage: return_history links them for RPDU's internal revision history.

  await appendNote(db, proposal, `Revision ${revision.revision_number} corrected by the proponent`, userId);
  return returnedRevisionsFor(db, proposalId, userId);
};

module.exports = { rpduPayload, returnRevision, checkPostApprovalDocument, returnedRevisionsFor, correctRevision };
