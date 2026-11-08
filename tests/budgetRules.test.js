const { test } = require('node:test');
const assert = require('node:assert/strict');
const rules = require('../src/services/budgetRules');

test('normalizeLibItems recomputes totals and maps categories', () => {
  const { items, total } = rules.normalizeLibItems([
    { id: 'a', classType: 'MOOE', description: 'Supplies', year1: 1000, year2: 0, total: 5000 },
    { id: 'b', classType: 'EO', description: 'Laptop', year1: 20000, year2: 0.005 },
    { id: 'c', classType: 'weird', description: 'x', year1: 1, year2: 1 },
  ]);
  assert.equal(items[0].total, 1000);
  assert.equal(items[1].total, 20000.01);
  assert.equal(items[2].classType, 'MOOE');
  assert.equal(total, 21002.01);
});

test('normalizeLibItems rejects bad amounts and descriptions', () => {
  for (const bad of [[{ id: 'a', classType: 'MOOE', description: 'S', year1: -1, year2: 0 }], [{ id: 'a', classType: 'MOOE', description: 'S', year1: 'abc', year2: 0 }], [{ id: 'a', classType: 'MOOE', description: '', year1: 1, year2: 0 }], 'nope']) {
    assert.throws(() => rules.normalizeLibItems(bad), (e) => e.status === 400);
  }
});

test('normalizeLibItems rejects non-object items and keeps frequencies and isStandard', () => {
  assert.throws(() => rules.normalizeLibItems([null]), (e) => e.status === 400);
  assert.throws(() => rules.normalizeLibItems(['x']), (e) => e.status === 400);
  assert.throws(() => rules.normalizeLibItems([{ id: 'a', classType: 'PS', description: '   ', year1: 1, year2: 0 }]), (e) => e.status === 400);
  const { items } = rules.normalizeLibItems([
    { id: 'p', classType: 'ps', description: 'Honoraria', year1: '1200.456', year2: 0, year1Frequency: '12', isStandard: 1 },
  ]);
  assert.deepEqual(items[0], {
    id: 'p', classType: 'PS', description: 'Honoraria', year1: 1200.46, year2: 0, total: 1200.46, year1Frequency: 12, isStandard: true,
  });
});

test('categoryFor maps PS, MOOE, EO', () => {
  assert.equal(rules.categoryFor('PS'), 'PERSONNEL');
  assert.equal(rules.categoryFor('MOOE'), 'MAINTENANCE');
  assert.equal(rules.categoryFor('EO'), 'EQUIPMENT');
  assert.equal(rules.categoryFor('other'), 'MAINTENANCE');
});

test('resolveCeiling prefers proposed_budget, then the call cap, then 500000', () => {
  assert.equal(rules.resolveCeiling({ proposedBudget: 250000, callMax: 300000 }), 250000);
  assert.equal(rules.resolveCeiling({ proposedBudget: 0, callMax: 300000 }), 300000);
  assert.equal(rules.resolveCeiling({ proposedBudget: null, callMax: null }), 500000);
});

test('checkCeiling, canSaveBudget, canReopenBudget, projectDurationLabel', () => {
  assert.equal(rules.checkCeiling(500000.009, 500000).ok, true);
  assert.equal(rules.checkCeiling(500000.02, 500000).reason, 'Line-item total exceeds the approved ceiling');
  assert.equal(rules.canSaveBudget({ isApproved: true }).reason, 'This budget is accepted. Reopen it before editing');
  assert.equal(rules.canSaveBudget({ isApproved: false }).ok, true);
  assert.equal(rules.canReopenBudget({ isApproved: false, contractNotarized: false }).ok, false);
  assert.equal(rules.canReopenBudget({ isApproved: false, contractNotarized: false }).reason, 'Only an accepted budget can be reopened');
  assert.equal(rules.canReopenBudget({ isApproved: true, contractNotarized: true }).ok, false);
  assert.equal(rules.canReopenBudget({ isApproved: true, contractNotarized: true }).reason, 'The contract is notarized; the budget can no longer change');
  assert.equal(rules.canReopenBudget({ isApproved: true, contractNotarized: false }).ok, true);
  assert.equal(rules.projectDurationLabel(12), '1 Year');
  assert.equal(rules.projectDurationLabel(13), '2 Years');
  assert.equal(rules.projectDurationLabel(null), null);
  assert.equal(rules.projectDurationLabel(0), null);
});

test('metadataRow reproduces the proponent METADATA object', () => {
  assert.deepEqual(rules.metadataRow({}), {
    type: 'METADATA', projectDuration: '1 Year', studyLeader: '', coResearchers: [], projectStaff: [],
    compensationType: 'Honoraria', implementingDepartment: '', title: '',
  });
  assert.deepEqual(rules.metadataRow({ projectDuration: '2 Years', studyLeader: 'Dr. A', coResearchers: ['B'], projectStaff: '  C  ', compensationType: 'Salary', implementingDepartment: 'CCS', title: 'T' }), {
    type: 'METADATA', projectDuration: '2 Years', studyLeader: 'Dr. A', coResearchers: ['B'], projectStaff: ['C'],
    compensationType: 'Salary', implementingDepartment: 'CCS', title: 'T',
  });
  assert.deepEqual(rules.metadataRow({ coResearchers: 'x', projectStaff: '   ' }).coResearchers, []);
  assert.deepEqual(rules.metadataRow({ projectStaff: '   ' }).projectStaff, []);
});
