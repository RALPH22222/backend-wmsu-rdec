const { test } = require('node:test');
const assert = require('node:assert/strict');
const period = require('../src/services/projectPeriod');

test('projectPeriodEnd is start + N calendar months - 1 day, month-end clamped', () => {
  assert.equal(period.projectPeriodEnd('2027-01-05', 12), '2028-01-04');
  assert.equal(period.projectPeriodEnd('2027-01-31', 1), '2027-02-27');
  assert.equal(period.projectPeriodEnd('2028-01-31', 1), '2028-02-28');
  assert.equal(period.projectPeriodEnd('2027-03-01', 1), '2027-03-31');
  assert.equal(period.projectPeriodEnd('2027-12-15', 60), '2032-12-14');
});

test('addMonthsClamped clamps to the last day of the target month', () => {
  assert.equal(period.addMonthsClamped('2027-01-31', 1), '2027-02-28');
  assert.equal(period.addMonthsClamped('2028-01-31', 1), '2028-02-29');
  assert.equal(period.addMonthsClamped('2027-11-30', 3), '2028-02-29');
  assert.equal(period.addMonthsClamped('2027-01-05', 12), '2028-01-05');
});

test('isIsoDate accepts only real YYYY-MM-DD calendar dates', () => {
  assert.equal(period.isIsoDate('2027-02-28'), true);
  assert.equal(period.isIsoDate('2028-02-29'), true);
  assert.equal(period.isIsoDate('2027-02-29'), false);
  assert.equal(period.isIsoDate('2027-02-30'), false);
  assert.equal(period.isIsoDate('2027-13-01'), false);
  assert.equal(period.isIsoDate('2027-1-5'), false);
  assert.equal(period.isIsoDate('bad'), false);
  assert.equal(period.isIsoDate(null), false);
  assert.equal(period.isIsoDate(20270105), false);
});

test('duration bounds are 1 and 60 months', () => {
  assert.equal(period.MIN_DURATION_MONTHS, 1);
  assert.equal(period.MAX_DURATION_MONTHS, 60);
});
