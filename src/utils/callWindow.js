 const TIME_ZONE = 'Asia/Manila';

const localDate = (value) => new Date(value).toLocaleDateString('en-CA', { timeZone: TIME_ZONE });
const localTime = (value) => new Date(value).toLocaleTimeString('en-GB', {
  timeZone: TIME_ZONE, hour: '2-digit', minute: '2-digit', hour12: false,
});
const dayStart = (value = Date.now()) => new Date(`${localDate(value)}T00:00:00+08:00`).toISOString();

const getCallWindow = (row, now = Date.now()) => {
  const rawStatus = String(row.status || '').toUpperCase();
  const start = Date.parse(row.start_date);
  const end = Date.parse(row.end_date);
  const today = localDate(now);
  const startDay = Number.isFinite(start) ? localDate(start) : '';
  const endDay = Number.isFinite(end) ? localDate(end) : '';
  const published = ['OPEN', 'ACTIVE'].includes(rawStatus);
  const scheduledOpen = published && startDay > today;
  const status = published && (scheduledOpen || endDay < today || !Number.isFinite(start) || !Number.isFinite(end)) ? 'CLOSED' : rawStatus;
  return { status, rawStatus, scheduledOpen, windowStartAt: row.start_date, windowEndAt: row.end_date };
};

const parseReopenDates = (newStartDate, newEndDate, now = Date.now()) => {
  const valid = (date) => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)
    && Number.isFinite(Date.parse(`${date}T00:00:00+08:00`))
    && localDate(`${date}T00:00:00+08:00`) === date;
  if (!valid(newStartDate) || !valid(newEndDate)) {
    throw new Error('A valid new start date and submission deadline are required.');
  }
  if (newStartDate < localDate(now)) throw new Error('The new start date cannot be in the past.');
  if (newEndDate < newStartDate) throw new Error('The new submission deadline cannot be before the new start date.');
  return {
    start_date: new Date(`${newStartDate}T00:00:00+08:00`).toISOString(),
    end_date: new Date(`${newEndDate}T23:59:59.999+08:00`).toISOString(),
  };
};

module.exports = { getCallWindow, parseReopenDates, localDate, localTime, dayStart };
