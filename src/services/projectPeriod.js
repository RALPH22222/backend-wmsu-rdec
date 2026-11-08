// Pure project-period date math on `YYYY-MM-DD` strings, computed in UTC so the server's local clock never shifts a day.
const MIN_DURATION_MONTHS = 1;
const MAX_DURATION_MONTHS = 60;

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const pad = (n, width = 2) => String(n).padStart(width, '0');
const daysInMonth = (year, monthIndex) => new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
const toIso = (date) => `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;

/** True only for a real calendar date written as YYYY-MM-DD. */
const isIsoDate = (s) => {
  const match = typeof s === 'string' ? ISO_DATE.exec(s) : null;
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month - 1);
};

/** Adds whole calendar months, clamping the day to the target month's last day (Jan 31 + 1 → Feb 28/29). */
const addMonthsClamped = (isoDate, months) => {
  const [year, month, day] = isoDate.split('-').map(Number);
  const target = new Date(Date.UTC(year, month - 1 + months, 1));
  target.setUTCDate(Math.min(day, daysInMonth(target.getUTCFullYear(), target.getUTCMonth())));
  return toIso(target);
};

/** Last day of a project of `months` months starting on `startDate`: start + N months − 1 day. */
const projectPeriodEnd = (startDate, months) => {
  const end = new Date(`${addMonthsClamped(startDate, months)}T00:00:00Z`);
  end.setUTCDate(end.getUTCDate() - 1);
  return toIso(end);
};

module.exports = { isIsoDate, addMonthsClamped, projectPeriodEnd, MIN_DURATION_MONTHS, MAX_DURATION_MONTHS };
