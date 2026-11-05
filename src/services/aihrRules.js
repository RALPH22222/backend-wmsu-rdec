// Pure AIHR / en banc rules: no I/O, no Supabase. Mirrors wmsu-rdec/src/lib/aihrMeta.ts vocabulary.
const { localDate } = require('../utils/callWindow');
const VERDICTS = Object.freeze(['CONDITIONALLY_APPROVED', 'FAIL']);
const FUNDING_CLASSIFICATIONS = Object.freeze(['INSTITUTIONAL', 'OUTSOURCE']);
const OUTCOMES = Object.freeze(['APPROVED_FOR_IMPLEMENTATION', 'NOT_APPROVED']);
const STAGES = Object.freeze({
  AWAITING_DETAILED: 'AWAITING_DETAILED',
  AWAITING_AIHR: 'AWAITING_AIHR',
  AIHR_FAILED: 'AIHR_FAILED',
  OUTSOURCED: 'OUTSOURCED',
  QUEUED_FOR_EN_BANC: 'QUEUED_FOR_EN_BANC',
  NOT_APPROVED: 'NOT_APPROVED',
  CLEARED: 'CLEARED',
  DETAILED_SUBMITTED: 'DETAILED_SUBMITTED',
});
const QUALIFYING_SCORE = 70; // WMSU-RPDU-GU-001.00: at least 70 of 100 points to be considered for funding
const MAX_SCORE = 100;
const MAX_REMARKS = 5000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Detailed proposals are collected after screening, before AIHR (manual 3.4).
 */
const stageFor = ({ screeningDecision, verdict, outcome, fundingClassification, detailedSubmitted, technicalStarted }) => {
  if (screeningDecision !== 'PASS') return null;
  if (verdict === 'CONDITIONALLY_APPROVED' && fundingClassification === 'OUTSOURCE') return STAGES.OUTSOURCED;
  if (technicalStarted) return STAGES.DETAILED_SUBMITTED;
  if (!detailedSubmitted && !verdict) return STAGES.AWAITING_DETAILED;
  if (!verdict) return STAGES.AWAITING_AIHR;
  if (verdict === 'FAIL') return STAGES.AIHR_FAILED;
  if (verdict === 'CONDITIONALLY_APPROVED') {
    if (!outcome) return STAGES.QUEUED_FOR_EN_BANC;
    if (outcome === 'NOT_APPROVED') return STAGES.NOT_APPROVED;
  }
  return STAGES.CLEARED;
};

const isClearedForDetailedSubmission = ({ screeningDecision, verdict, outcome }) =>
  screeningDecision === 'PASS' && verdict !== 'FAIL' && outcome !== 'NOT_APPROVED';

const isClearedForTechnicalReview = ({ screeningDecision, verdict, outcome, fundingClassification }) =>
  screeningDecision === 'PASS' && fundingClassification !== 'OUTSOURCE' && (verdict === 'PASS' ||
    (verdict === 'CONDITIONALLY_APPROVED' && fundingClassification === 'INSTITUTIONAL' && outcome === 'APPROVED_FOR_IMPLEMENTATION'));

const canManageInvitation = ({ screeningDecision, hasDecision, detailedSubmitted, technicalStarted }) => {
  if (screeningDecision !== 'PASS') return { ok: false, reason: 'Only concepts that passed preliminary screening can be logged' };
  if (technicalStarted) return { ok: false, reason: 'Technical review has already started' };
  if (!detailedSubmitted) return { ok: false, reason: 'Collect the detailed proposal before AIHR' };
  if (hasDecision) return { ok: false, reason: 'Withdraw the en banc decision before changing the verdict' };
  return { ok: true };
};

const invitationGate = (invitation, now = new Date()) => {
  if (!invitation || !Array.isArray(invitation.recipients) || !invitation.recipients.length ||
    !invitation.recipients.every((recipient) => recipient.status === 'sent' && recipient.sentAt && recipient.messageId)) {
    return { ok: false, reason: 'Send the AIHR invitation to every listed recipient before recording a verdict.' };
  }
  if (!invitation.event_date || !isValidDate(invitation.event_date)) return { ok: false, reason: 'The AIHR invitation needs a valid event date.' };
  if (invitation.event_date > localDate(now)) return { ok: false, reason: `Verdicts open on ${invitation.event_date} (Manila time), the scheduled AIHR date.` };
  return { ok: true };
};

const canLogVerdict = (facts, now = new Date()) => {
  const gate = canManageInvitation(facts);
  return gate.ok ? invitationGate(facts.invitation, now) : gate;
};

const canInviteProponent = (facts) => facts.verdict
  ? { ok: false, reason: 'The AIHR result is already recorded.' }
  : canManageInvitation(facts);

const canDeliberate = ({ verdict, fundingClassification, detailedSubmitted, technicalStarted }) => {
  if (verdict !== 'CONDITIONALLY_APPROVED') return { ok: false, reason: 'Only conditionally approved proposals go to en banc deliberation' };
  if (fundingClassification === 'OUTSOURCE') return { ok: false, reason: 'Outsourced proposals end in the university workflow' };
  if (technicalStarted) return { ok: false, reason: 'Technical review has already started' };
  if (!detailedSubmitted) return { ok: false, reason: 'Collect the detailed proposal before deliberation' };
  return { ok: true };
};

/** '' / null → null; non-numeric → NaN; otherwise the number. */
const parseScore = (raw) => {
  if (raw == null || String(raw).trim() === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : NaN;
};

const isBlank = (raw) => raw == null || (typeof raw === 'string' && raw.trim() === '');
const isValidDate = (raw) => isBlank(raw) || (typeof raw === 'string' && DATE_RE.test(raw) && !Number.isNaN(Date.parse(raw)) && new Date(raw).toISOString().slice(0, 10) === raw);
const trimmed = (value) => (typeof value === 'string' ? value.trim() : '');

const validateVerdictInput = ({ verdict, fundingClassification, score, presentedOn, remarks, hasFile }) => {
  const errors = [];
  if (!VERDICTS.includes(verdict)) errors.push('Choose an AIHR verdict');
  if (verdict === 'CONDITIONALLY_APPROVED' && !FUNDING_CLASSIFICATIONS.includes(fundingClassification)) errors.push('Choose Institutional or Outsource for a conditionally approved proposal');
  if (verdict === 'FAIL' && fundingClassification) errors.push('Failed proposals cannot have a funding classification');
  const parsed = parseScore(score);
  if (Number.isNaN(parsed) || (parsed !== null && (parsed < 0 || parsed > MAX_SCORE))) errors.push('Score must be a number from 0 to 100');
  if (!isValidDate(presentedOn)) errors.push('Presentation date must be a valid date (YYYY-MM-DD)');
  if (trimmed(remarks).length > MAX_REMARKS) errors.push('Remarks must be at most 5000 characters');
  if (!hasFile) errors.push('Attach the AIHR result summary (WMSU-RPDU-FR-003.00)');
  let warning = null;
  if (errors.length === 0 && parsed !== null) {
    if (verdict !== 'FAIL' && parsed < QUALIFYING_SCORE) warning = 'Score is below the 70-point qualifying mark of WMSU-RPDU-GU-001.00';
    else if (verdict === 'FAIL' && parsed >= QUALIFYING_SCORE) warning = 'Score meets the 70-point qualifying mark but the verdict is Fail';
  }
  return { ok: errors.length === 0, errors, warning, score: Number.isNaN(parsed) ? null : parsed };
};

const validateDeliberationInput = ({ outcome, note, deliberatedOn }) => {
  const errors = [];
  if (!OUTCOMES.includes(outcome)) errors.push('Choose an en banc outcome');
  if (trimmed(note).length > MAX_REMARKS) errors.push('Note must be at most 5000 characters');
  if (!isValidDate(deliberatedOn)) errors.push('Deliberation date must be a valid date (YYYY-MM-DD)');
  return { ok: errors.length === 0, errors };
};

module.exports = {
  canManageInvitation, canInviteProponent, invitationGate,
  isValidDate,
  VERDICTS, FUNDING_CLASSIFICATIONS, OUTCOMES, STAGES, QUALIFYING_SCORE, MAX_SCORE, MAX_REMARKS,
  stageFor, isClearedForDetailedSubmission, isClearedForTechnicalReview, canLogVerdict, canDeliberate, validateVerdictInput, validateDeliberationInput,
};
