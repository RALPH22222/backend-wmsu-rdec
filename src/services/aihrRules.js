// Pure AIHR / en banc rules: no I/O, no Supabase. Mirrors wmsu-rdec/src/lib/aihrMeta.ts vocabulary.
const VERDICTS = Object.freeze(['PASS', 'CONDITIONALLY_APPROVED', 'FAIL']);
const OUTCOMES = Object.freeze(['APPROVED_FOR_IMPLEMENTATION', 'NOT_APPROVED']);
const STAGES = Object.freeze({
  AWAITING_AIHR: 'AWAITING_AIHR',
  AIHR_FAILED: 'AIHR_FAILED',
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
 * Where a PASS-screened concept stands between screening and detailed submission; null when it never passed screening.
 * A submitted detailed proposal wins over the AIHR state: once the pipeline has started (including legacy rows with no
 * verdict), the stage is DETAILED_SUBMITTED whatever the verdict or outcome.
 */
const stageFor = ({ screeningDecision, verdict, outcome, detailedSubmitted }) => {
  if (screeningDecision !== 'PASS') return null;
  if (detailedSubmitted) return STAGES.DETAILED_SUBMITTED;
  if (!verdict) return STAGES.AWAITING_AIHR;
  if (verdict === 'FAIL') return STAGES.AIHR_FAILED;
  if (verdict === 'CONDITIONALLY_APPROVED') {
    if (!outcome) return STAGES.QUEUED_FOR_EN_BANC;
    if (outcome === 'NOT_APPROVED') return STAGES.NOT_APPROVED;
  }
  return STAGES.CLEARED;
};

const isClearedForDetailedSubmission = (args) => {
  const stage = stageFor(args);
  return stage === STAGES.CLEARED || stage === STAGES.DETAILED_SUBMITTED;
};

const canLogVerdict = ({ screeningDecision, hasDecision, detailedSubmitted }) => {
  if (screeningDecision !== 'PASS') return { ok: false, reason: 'Only concepts that passed preliminary screening can be logged' };
  if (detailedSubmitted) return { ok: false, reason: 'The detailed proposal has already been submitted' };
  if (hasDecision) return { ok: false, reason: 'Withdraw the en banc decision before changing the verdict' };
  return { ok: true };
};

const canDeliberate = ({ verdict, detailedSubmitted }) => {
  if (verdict !== 'CONDITIONALLY_APPROVED') return { ok: false, reason: 'Only conditionally approved proposals go to en banc deliberation' };
  if (detailedSubmitted) return { ok: false, reason: 'The detailed proposal has already been submitted' };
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

const validateVerdictInput = ({ verdict, score, presentedOn, remarks, hasFile }) => {
  const errors = [];
  if (!VERDICTS.includes(verdict)) errors.push('Choose an AIHR verdict');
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
  VERDICTS, OUTCOMES, STAGES, QUALIFYING_SCORE, MAX_SCORE, MAX_REMARKS,
  stageFor, isClearedForDetailedSubmission, canLogVerdict, canDeliberate, validateVerdictInput, validateDeliberationInput,
};
