// Pure Line-Item Budget (LIB) rules: item normalisation, ceiling resolution, and the save/reopen gates. No Supabase, no Express.
const CLASS_TYPES = ['PS', 'MOOE', 'EO'];
const CATEGORY_BY_CLASS = { PS: 'PERSONNEL', MOOE: 'MAINTENANCE', EO: 'EQUIPMENT' };
const DEFAULT_CEILING = 500000;
const CEILING_TOLERANCE = 0.01;

const fail = (message) => Object.assign(new Error(message), { status: 400 });
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

/** A year amount: blank counts as 0; anything else must be a finite number >= 0. */
const parseAmount = (value, label, index) => {
  if (value === undefined || value === null || value === '') return 0;
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < 0) throw fail(`Line item ${index + 1}: ${label} must be a number of 0 or more`);
  return round2(n);
};

const normalizeClassType = (classType) => {
  const upper = String(classType || '').toUpperCase();
  return CLASS_TYPES.includes(upper) ? upper : 'MOOE';
};

/** Validates and normalises LIB items; `total` on each item and overall is always recomputed server-side. */
const normalizeLibItems = (items) => {
  if (!Array.isArray(items)) throw fail('Line items must be a list');
  const normalized = items.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw fail(`Line item ${index + 1} is not valid`);
    const description = typeof item.description === 'string' ? item.description.trim() : '';
    if (!description) throw fail(`Line item ${index + 1} needs a description`);
    const year1 = parseAmount(item.year1, 'Year 1', index);
    const year2 = parseAmount(item.year2, 'Year 2', index);
    return {
      id: item.id,
      classType: normalizeClassType(item.classType),
      description,
      year1,
      year2,
      total: round2(year1 + year2),
      ...(item.year1Frequency !== undefined ? { year1Frequency: Number(item.year1Frequency) } : {}),
      ...(item.year2Frequency !== undefined ? { year2Frequency: Number(item.year2Frequency) } : {}),
      isStandard: Boolean(item.isStandard),
    };
  });
  const total = round2(normalized.reduce((sum, item) => sum + item.total, 0));
  return { items: normalized, total };
};

/** `budget_line_items.category` for a class type (unknown → MAINTENANCE, as MOOE). */
const categoryFor = (classType) => CATEGORY_BY_CLASS[normalizeClassType(classType)];

const positive = (value) => {
  const n = Number(value);
  return value !== null && value !== undefined && Number.isFinite(n) && n > 0 ? n : null;
};

/** Ceiling: the concept's proposed budget, else the call's per-project cap, else 500,000. */
const resolveCeiling = ({ proposedBudget, callMax } = {}) => positive(proposedBudget) ?? positive(callMax) ?? DEFAULT_CEILING;

const checkCeiling = (total, ceiling) =>
  Number(total) > Number(ceiling) + CEILING_TOLERANCE
    ? { ok: false, reason: 'Line-item total exceeds the approved ceiling' }
    : { ok: true };

const canSaveBudget = ({ isApproved } = {}) =>
  isApproved ? { ok: false, reason: 'This budget is accepted. Reopen it before editing' } : { ok: true };

const canReopenBudget = ({ isApproved, contractNotarized } = {}) => {
  if (!isApproved) return { ok: false, reason: 'Only an accepted budget can be reopened' };
  if (contractNotarized) return { ok: false, reason: 'The contract is notarized; the budget can no longer change' };
  return { ok: true };
};

/** The LIB "1 Year / 2 Years" label for a stored project duration in months. */
const projectDurationLabel = (durationMonths) => {
  const n = Number(durationMonths);
  if (durationMonths === null || durationMonths === undefined || !Number.isFinite(n) || n <= 0) return null;
  return n <= 12 ? '1 Year' : '2 Years';
};

/** The METADATA row's JSON object, exactly as the proponent's submitBudgetAllocation builds it. */
const metadataRow = (metadata = {}) => ({
  type: 'METADATA',
  projectDuration: metadata.projectDuration || '1 Year',
  studyLeader: metadata.studyLeader || '',
  coResearchers: Array.isArray(metadata.coResearchers) ? metadata.coResearchers : [],
  projectStaff: Array.isArray(metadata.projectStaff)
    ? metadata.projectStaff
    : (typeof metadata.projectStaff === 'string' && metadata.projectStaff.trim() ? [metadata.projectStaff.trim()] : []),
  compensationType: metadata.compensationType || 'Honoraria',
  implementingDepartment: metadata.implementingDepartment || '',
  title: metadata.title || '',
});

module.exports = {
  normalizeLibItems,
  categoryFor,
  resolveCeiling,
  checkCeiling,
  canSaveBudget,
  canReopenBudget,
  projectDurationLabel,
  metadataRow,
  DEFAULT_CEILING,
};
