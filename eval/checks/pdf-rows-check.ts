/** Standalone offline check. All apartments, labels and amounts are invented. */
import assert from 'node:assert/strict';
import type { GenericRentRollUnit } from '../../src/lib/types';
import { calculateSummaryStats } from '../../src/lib/utils/summaryStats';
import { comparePdfRows } from '../../src/lib/validation/pdfRows';
import { runVerificationChecks } from '../../src/lib/validation/verification';

type Row = Parameters<typeof comparePdfRows>[1][number];

function apartment(row: Row, unitType: string | null): GenericRentRollUnit {
  return {
    unitNumber: row.unitNumber, building: row.building, unitType, bedrooms: null,
    monthlyRent: row.monthlyRent, unitSqft: 670, status: 'occupied', category: 'residential',
    includeInUnitCount: true, tenantName: null, leaseStatus: null, moveInDate: null,
    moveOutDate: null, leaseStartDate: null, leaseEndDate: null,
  };
}

function expectIds(units: GenericRentRollUnit[], rows: Row[], expected: string[]) {
  const findings = comparePdfRows(units, rows);
  assert.deepEqual(findings.map(f => f.unitNumber).sort(), expected);
  for (const finding of findings) assert.ok(finding.issues.length > 0);
}

// Two pairs of labels trade places. The count for every bedroom class stays
// the same and every rent is correct, but four apartments are misclassified.
const rows: Row[] = [
  { unitNumber: 'Q-71', building: null, bedrooms: 1, monthlyRent: 120.15, page: 1 },
  { unitNumber: 'Q-72', building: null, bedrooms: 2, monthlyRent: 120.16, page: 1 },
  { unitNumber: 'Q-73', building: null, bedrooms: 1, monthlyRent: 311.50, page: 1 },
  { unitNumber: 'Q-74', building: null, bedrooms: 3, monthlyRent: 496.00, page: 2 },
  { unitNumber: 'Q-75', building: null, bedrooms: 0, monthlyRent: 611.25, page: 2 },
];
const labels = ['2BR', '1BR', '3BR', '1BR', 'Studio'];
const units = rows.map((row, i) => apartment(row, labels[i]));
const stats = calculateSummaryStats(units);
const stated = {
  totalUnits: 5, occupiedUnits: 5, vacantUnits: 0, occupancyRate: 100,
  totalMonthlyRent: 1659.06, totalSqft: 3350,
};
const checks = runVerificationChecks(units, 5, stated, stats);
assert.ok(checks.total > 0);
assert.equal(checks.passed, checks.total);
expectIds(units, rows, ['Q-71', 'Q-72', 'Q-73', 'Q-74']);

for (const status of ['review', 'unavailable'] as const) {
  const summary = runVerificationChecks(units, 5, stated, stats, {
    status, findings: status === 'review' ? comparePdfRows(units, rows) : [],
  });
  assert.equal(summary.failed, 1);
  assert.notEqual(summary.confidence, 'high');
}

// Exchange the rents by one cent each, then isolate conflicting bedroom evidence.
const [a, b] = rows;
const one = apartment(a, '1BR');
const two = apartment(b, '2BR');
expectIds([one, two], [b, a], []);
expectIds([one, two], [
  { ...a, monthlyRent: b.monthlyRent }, { ...b, monthlyRent: a.monthlyRent },
], ['Q-71', 'Q-72']);
expectIds([{ ...units[0], bedrooms: a.bedrooms }], [a], ['Q-71']);

// Building makes the identity unique. A duplicate within one building is ambiguous.
const east = { ...a, building: 'EAST' };
const west = { ...b, unitNumber: a.unitNumber, building: 'WEST' };
const repeated = [apartment(east, '1BR'), apartment(west, '2BR')];
expectIds(repeated, [west, east], []);
const duplicate = comparePdfRows(repeated, [east, west, east]);
assert.deepEqual(duplicate.map(f => [f.building, f.unitNumber]), [['EAST', 'Q-71']]);
expectIds([one, one], [a], ['Q-71']);
expectIds([one], [b], ['Q-71', 'Q-72']);

// An explicit zero is evidence. An unreadable value cannot confirm it.
const studio = { ...rows[4], monthlyRent: 0 };
const zero = apartment(studio, 'Studio');
expectIds([zero], [studio], []);
expectIds([zero], [{ ...studio, bedrooms: null }], ['Q-75']);
expectIds([zero], [{ ...studio, monthlyRent: null }], ['Q-75']);
expectIds([one, { ...two, category: 'commercial' },
  { ...zero, category: 'non_unit_income', includeInUnitCount: false }], [a], []);

console.log('PDF row checks passed.');
