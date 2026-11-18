// Pure rules for the post-approval documents (Proposal Action Sheet FR-007.00, Research Work Plan FR-010.00,
// and externally issued Certificate of Technical Review CERT-001.00) uploaded after the detailed proposal is approved.
// No I/O here; see postApprovalDocuments.js.
const KIND = Object.freeze({ ACTION_SHEET: 'ACTION_SHEET', WORK_PLAN: 'WORK_PLAN', TECHNICAL_CERTIFICATE: 'TECHNICAL_CERTIFICATE' });
const KINDS = Object.freeze([KIND.ACTION_SHEET, KIND.WORK_PLAN, KIND.TECHNICAL_CERTIFICATE]);
const DOC_STATUS = Object.freeze({ SUBMITTED: 'SUBMITTED', CHECKED: 'CHECKED', RETURNED: 'RETURNED' });
const OPEN_PROPOSAL_STATUSES = Object.freeze(['APPROVED', 'FORWARDED_TO_REO']);
const LABEL = Object.freeze({
  ACTION_SHEET: 'Proposal Action Sheet',
  WORK_PLAN: 'Research Work Plan',
  TECHNICAL_CERTIFICATE: 'Certificate of Technical Review',
});
// Only Action Sheet and Work Plan have downloadable system templates; the certificate is issued outside the system.
const TEMPLATE_SLUG = Object.freeze({ 'action-sheet': KIND.ACTION_SHEET, 'work-plan': KIND.WORK_PLAN });
const FIELD_FOR_KIND = Object.freeze({
  ACTION_SHEET: 'action_sheet_file',
  WORK_PLAN: 'work_plan_file',
  TECHNICAL_CERTIFICATE: 'technical_certificate_file',
});

const parseTemplateKind = (slug) => TEMPLATE_SLUG[slug] || null;
const hasTemplateForKind = (kind) => kind === KIND.ACTION_SHEET || kind === KIND.WORK_PLAN;

/** Highest version of a kind among `rows` ({ kind, version, ... }), or null. */
const currentOf = (rows, kind) => (rows || []).filter((row) => row.kind === kind).reduce((best, row) => (!best || row.version > best.version ? row : best), null);
const nextVersion = (rows, kind) => (currentOf(rows, kind)?.version || 0) + 1;

/** Can the proponent add a new version of `kind`? `current` is the highest-version row of that kind (or null). */
const canUploadKind = ({ proposalStatus, current }) => {
  if (!OPEN_PROPOSAL_STATUSES.includes(proposalStatus)) return { ok: false, reason: 'Post-approval documents open once the detailed proposal is approved.' };
  if (current?.status === DOC_STATUS.CHECKED) return { ok: false, reason: 'RPDU already checked this document.' };
  return { ok: true };
};

/** Which of the two kinds are being uploaded in this request, given the multer `files` map. */
const kindsInRequest = (files) => KINDS.filter((kind) => files?.[FIELD_FOR_KIND[kind]]?.[0]);

/** Proposal-level summary for the GET response. `canUpload` is true when at least one kind can still take an upload. */
const summarize = ({ proposalStatus, rows }) => {
  if (!OPEN_PROPOSAL_STATUSES.includes(proposalStatus)) return { canUpload: false, reason: canUploadKind({ proposalStatus, current: null }).reason };
  const gates = KINDS.map((kind) => canUploadKind({ proposalStatus, current: currentOf(rows, kind) }));
  if (gates.some((gate) => gate.ok)) return { canUpload: true };
  return { canUpload: false, reason: 'RPDU already checked all post-approval documents.' };
};

const fileEntry = (row) => ({ id: row.id, version: row.version, fileUrl: row.file_url, uploadedAt: row.uploaded_at, status: row.status });

/** Proponent-facing shape; the checker's identity never leaves the server. Always in KINDS order. */
const toProponentDocuments = ({ proposalStatus, rows }) => {
  const list = rows || [];
  return {
    ...summarize({ proposalStatus, rows: list }),
    documents: KINDS.map((kind) => {
      const ofKind = list.filter((row) => row.kind === kind).sort((a, b) => b.version - a.version);
      const [latest, ...earlier] = ofKind;
      return {
        kind,
        current: latest ? { ...fileEntry(latest), checkedAt: latest.checked_at || null, note: latest.check_note || null } : null,
        history: earlier.map(fileEntry),
      };
    }),
  };
};

module.exports = { KIND, KINDS, DOC_STATUS, OPEN_PROPOSAL_STATUSES, LABEL, FIELD_FOR_KIND, parseTemplateKind, hasTemplateForKind, currentOf, nextVersion, canUploadKind, kindsInRequest, summarize, toProponentDocuments };
