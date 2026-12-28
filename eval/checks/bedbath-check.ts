import { deriveBedBath } from '../../src/lib/utils/bedBath';
import { collectUnreadUnitTypes, gateBedBathProposal } from '../../src/lib/utils/bedBathResolver';
import type { GenericRentRollUnit } from '../../src/lib/types';

let failed = 0;
function check(label: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label.padEnd(46)} -> ${JSON.stringify(got)}${ok ? '' : `  (want ${JSON.stringify(want)})`}`);
}

// Deterministic derivation from a unit type string.
const derive: [string, number | null, number | null][] = [
  ['2BR/1BA', 2, 1],
  ['2/1.00', 2, 1],
  ['Studio', 0, null],
  ['3 Bed 2 Bath', 3, 2],
  // Bare count + "B" is bedrooms, whole-string only.
  ['2B', 2, null],
  ['3 b', 3, null],
  ['2B/1B', 2, 1],
  ['A2B', null, null],
  ['B2', null, null],
  // Not readable in code — these are what the model fallback is for.
  ['Bachelor', null, null],
  ['PLAN-C', null, null],
  // Spelled-out counts, only next to a bed/bath label or as a slash side.
  ['Two Bedroom', 2, null],
  ['TWO-BEDROOM', 2, null],
  ['Three Bed / Two Bath', 3, 2],
  ['Two Bedroom One and a Half Bath', 2, 1.5],
  ['Two/One', 2, 1],
  ['One Barrow', null, null],
  ['Plan Two', null, null],
  ['Someone Bed', null, null],
  // A count inside a floorplan code is not a count.
  ['1443ba01', null, null],
  ['3/--', 3, null],
];
for (const [type, bedrooms, bathrooms] of derive) {
  check(`derive ${JSON.stringify(type)}`, deriveBedBath(null, type), { bedrooms, bathrooms });
}
// A dedicated column beats the unit type.
check('column wins over unit type', deriveBedBath([{ header: 'Beds', value: '3' }], '2B'), { bedrooms: 3, bathrooms: null });

check('spelled-out count column', deriveBedBath([{ header: 'Beds', value: 'Two' }, { header: 'Baths', value: 'One' }], null), { bedrooms: 2, bathrooms: 1 });

// The fallback only asks about dwelling rows with a type and no bedroom count.
const unit = (unitNumber: string, unitType: string | null, extra: Partial<GenericRentRollUnit> = {}) =>
  ({ unitNumber, unitType, ...deriveBedBath(null, unitType), ...extra }) as GenericRentRollUnit;
const unread = collectUnreadUnitTypes([
  unit('1', '2BR'),
  unit('2', 'Bachelor'),
  unit('3', 'Bachelor'),
  unit('4', null),
  unit('5', 'Store', { category: 'commercial' }),
  unit('6', 'Garage', { category: 'non_unit_income' }),
]);
check('unread types', [...unread.entries()].map(([t, us]) => [t, us.length]), [['Bachelor', 2]]);

// The gate: a count needs a ground, and must be a plausible count.
check('grounded count accepted', gateBedBathProposal({ bedrooms: 2, bathrooms: 1.5, evidence: ['count_stated'] }), { bedrooms: 2, bathrooms: 1.5 });
check('type name accepted', gateBedBathProposal({ bedrooms: 0, bathrooms: null, evidence: ['type_name'] }), { bedrooms: 0, bathrooms: null });
check('unsure refused', gateBedBathProposal({ bedrooms: 2, bathrooms: 1, evidence: ['unsure'] }), { bedrooms: null, bathrooms: null });
check('hedged answer refused', gateBedBathProposal({ bedrooms: 2, bathrooms: 1, evidence: ['count_stated', 'unsure'] }), { bedrooms: null, bathrooms: null });
check('no evidence refused', gateBedBathProposal({ bedrooms: 2, bathrooms: 1, evidence: [] }), { bedrooms: null, bathrooms: null });
check('fractional bedrooms dropped', gateBedBathProposal({ bedrooms: 2.5, bathrooms: 1, evidence: ['count_stated'] }), { bedrooms: null, bathrooms: 1 });
check('implausible count dropped', gateBedBathProposal({ bedrooms: 804, bathrooms: -1, evidence: ['count_stated'] }), { bedrooms: null, bathrooms: null });

console.log(failed === 0 ? '\nbed/bath derivation OK' : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
