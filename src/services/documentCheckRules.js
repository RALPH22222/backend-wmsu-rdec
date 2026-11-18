// Pure rules for RPDU document checks: returning a revision for correction, the proponent's correction,
// and checking/returning the post-approval documents. No I/O; see documentChecks.js for the data side.

const REVISION_ITEMS = Object.freeze(['MANUSCRIPT', 'ACTION_SHEET', 'REVISION_HISTORY']);
const ITEM_LABEL = Object.freeze({ MANUSCRIPT: 'Revised manuscript', ACTION_SHEET: 'Action Sheet', REVISION_HISTORY: 'Revision History' });
const POST_APPROVAL_KINDS = Object.freeze(['ACTION_SHEET', 'WORK_PLAN', 'TECHNICAL_CERTIFICATE']);
const KIND_LABEL = Object.freeze({
  ACTION_SHEET: 'Action Sheet',
  WORK_PLAN: 'Work Plan',
  TECHNICAL_CERTIFICATE: 'Certificate of Technical Review',
});
const NOTE_MIN = 10;
const NOTE_MAX = 2000;

const NO_RETURN_STATUSES = new Set(['REJECTED', 'FORWARDED_TO_REO', 'OUTSOURCED']);
const POST_APPROVAL_STATUSES = new Set(['APPROVED', 'FORWARDED_TO_REO']);

const ok = (extra = {}) => ({ ok: true, ...extra });
const no = (reason) => ({ ok: false, reason });
const trim = (value) => (typeof value === 'string' ? value.trim() : '');

const validateNote = (note, { required }) => {
  const text = trim(note);
  if (!text) return required ? no(`Add a note of at least ${NOTE_MIN} characters explaining what needs correction.`) : ok({ note: '' });
  if (required && text.length < NOTE_MIN) return no(`The note must be at least ${NOTE_MIN} characters.`);
  if (text.length > NOTE_MAX) return no(`The note must be at most ${NOTE_MAX.toLocaleString('en-US')} characters.`);
  return ok({ note: text });
};

/** Normalises a list of revision items: known values only, de-duplicated, in canonical order. */
const normalizeItems = (items) => {
  const list = Array.isArray(items) ? items : [];
  return REVISION_ITEMS.filter((item) => list.includes(item));
};

const isLatestRevision = (revisions, revisionId) => {
  const latest = (revisions || []).reduce((best, r) => (!best || r.revisionNumber > best.revisionNumber ? r : best), null);
  return Boolean(latest) && latest.id === revisionId;
};

/** revision: { id, revisionNumber, checkedAt, returnedAt }; revisions: every revision of the proposal. */
const canReturnRevision = ({ status, revision, revisions }) => {
  if (!revision) return no('Revision not found.');
  if (NO_RETURN_STATUSES.has(status)) return no('This proposal is closed; revisions can no longer be returned.');
  if (!isLatestRevision(revisions, revision.id)) return no('Only the latest revision can be returned for correction.');
  if (revision.checkedAt) return no('This revision is already cross-checked. Undo the cross-check before returning it.');
  if (revision.returnedAt) return no('This revision has already been returned for correction.');
  return ok();
};

const validateReturnInput = ({ note, items }) => {
  const chosen = normalizeItems(items);
  if (chosen.length === 0) return no('Choose at least one item to return.');
  const text = validateNote(note, { required: true });
  if (!text.ok) return text;
  return ok({ note: text.note, items: chosen });
};

const canWithdrawReturn = ({ status, revision }) => {
  if (!revision) return no('Revision not found.');
  if (NO_RETURN_STATUSES.has(status)) return no('This proposal is closed.');
  if (!revision.returnedAt) return no('This revision is not returned.');
  return ok();
};

/** The proponent may correct only while the return is open. `files` is { MANUSCRIPT, ACTION_SHEET, REVISION_HISTORY } of truthy values. */
const canCorrectRevision = ({ status, revision, proponentId, userId }) => {
  if (!revision || proponentId !== userId) return no('Revision not found.');
  if (NO_RETURN_STATUSES.has(status)) return no('This proposal is closed.');
  if (!revision.returnedAt) return no('This revision has not been returned for correction.');
  return ok();
};

const missingCorrectionItems = ({ returnedItems, files }) =>
  normalizeItems(returnedItems).filter((item) => !files?.[item]);

/** revisionState for display: RETURNED beats CHECKED beats SUBMITTED. */
const revisionState = ({ checkedAt, returnedAt }) => (returnedAt ? 'RETURNED' : checkedAt ? 'CHECKED' : 'SUBMITTED');

const canCheckPostApproval = ({ status, document, currentVersion, outcome, hasBudget = false }) => {
  if (!POST_APPROVAL_STATUSES.has(status)) return no('Post-approval documents can be checked once the proposal is approved.');
  if (!document) return no('Document not found.');
  if (document.version !== currentVersion) return no('Only the latest uploaded version can be checked or returned.');
  if (outcome === 'SUBMITTED') {
    if (document.status === 'SUBMITTED') return no('This document has not been checked or returned.');
    if (document.kind === 'TECHNICAL_CERTIFICATE' && document.status === 'CHECKED') {
      if (status === 'FORWARDED_TO_REO') return no('Cannot undo the certificate approval after forwarding to the REO.');
      if (hasBudget) return no('Cannot undo the certificate approval once a Line-Item Budget exists.');
    }
    return ok();
  }
  if (outcome !== 'CHECKED' && outcome !== 'RETURNED') return no('Outcome must be CHECKED, RETURNED or SUBMITTED.');
  if (document.status !== 'SUBMITTED') return no('This document was already checked or returned. Undo that first.');
  return ok();
};

const validatePostApprovalInput = ({ outcome, note }) => {
  if (!['CHECKED', 'RETURNED', 'SUBMITTED'].includes(outcome)) return no('Outcome must be CHECKED, RETURNED or SUBMITTED.');
  if (outcome === 'SUBMITTED') return ok({ outcome, note: '' });
  const text = validateNote(note, { required: outcome === 'RETURNED' });
  return text.ok ? ok({ outcome, note: text.note }) : text;
};

const currentVersionOf = (documents, kind) =>
  (documents || []).filter((d) => d.kind === kind).reduce((max, d) => Math.max(max, d.version), 0);

const summarize = ({ revisions, current }) => {
  const summary = { pending: 0, returned: 0, checked: 0 };
  for (const state of [...revisions.map((r) => r.state), ...current.map((d) => d.status)]) {
    if (state === 'SUBMITTED') summary.pending += 1;
    else if (state === 'RETURNED') summary.returned += 1;
    else if (state === 'CHECKED') summary.checked += 1;
  }
  return summary;
};

const itemsLabel = (items) => normalizeItems(items).map((item) => ITEM_LABEL[item]).join(', ');

module.exports = {
  REVISION_ITEMS, ITEM_LABEL, POST_APPROVAL_KINDS, KIND_LABEL, NOTE_MIN, NOTE_MAX,
  normalizeItems, validateNote, isLatestRevision, canReturnRevision, validateReturnInput, canWithdrawReturn, canCorrectRevision,
  missingCorrectionItems, revisionState, canCheckPostApproval, validatePostApprovalInput, currentVersionOf, summarize, itemsLabel,
};
