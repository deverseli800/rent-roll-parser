import type { GenericRentRollUnit } from '../types';
import { deriveBedBath } from '../utils/bedBath';

export interface ApartmentId {
  building: string | null;
  unitNumber: string;
}

export interface PdfRow extends ApartmentId {
  bedrooms: number | null;
  monthlyRent: number | null;
  page: number | null;
}

interface ExtractedRow {
  bedrooms: number | null;
  labelBedrooms: number | null;
  monthlyRent: number | null;
}

export interface PdfRowFinding extends ApartmentId {
  issues: string[];
  extracted: ExtractedRow[];
  observed: PdfRow[];
  recheck: PdfRow[];
}

export interface PdfRowReview {
  status: 'matched' | 'review' | 'unavailable';
  findings: PdfRowFinding[];
  /** A failed recheck must not erase the first disagreement. */
  recheckFailed?: boolean;
}

export function apartmentKey(id: ApartmentId): string {
  // Follow the duplicate check's case and whitespace rules. Keep leading
  // zeros, punctuation and suffixes. The tuple avoids separator collisions.
  return JSON.stringify([id.building?.trim().toUpperCase() || null, id.unitNumber.trim().toUpperCase()]);
}

export function isApartment(unit: GenericRentRollUnit): boolean {
  return unit.category !== 'commercial' && unit.category !== 'non_unit_income' && unit.includeInUnitCount !== false;
}

/** Keep both sides of a discrepancy, including all candidates for duplicate IDs. */
export function comparePdfRows(units: GenericRentRollUnit[], rows: PdfRow[]): PdfRowFinding[] {
  const groups = new Map<string, PdfRowFinding>();
  function group(id: ApartmentId) {
    const key = apartmentKey(id);
    let entry = groups.get(key);
    if (!entry) {
      entry = {
        building: id.building, unitNumber: id.unitNumber,
        issues: [], extracted: [], observed: [], recheck: [],
      };
      groups.set(key, entry);
    }
    return entry;
  }

  for (const unit of units) {
    if (!isApartment(unit)) continue;
    const id = { building: unit.building ?? null, unitNumber: unit.unitNumber };
    group(id).extracted.push({
      bedrooms: unit.bedrooms ?? deriveBedBath(unit.sourceColumns, null).bedrooms,
      // Compare the displayed type separately. A correct dedicated count can
      // coexist with a shifted label that puts the rent in the wrong group.
      labelBedrooms: deriveBedBath(null, unit.unitType).bedrooms,
      monthlyRent: unit.monthlyRent,
    });
  }
  for (const row of rows) group(row).observed.push(row);

  const findings: PdfRowFinding[] = [];
  for (const entry of groups.values()) {
    const { issues, extracted, observed } = entry;
    if (!entry.unitNumber.trim()) issues.push('Missing apartment ID');
    if (extracted.length !== 1) issues.push(extracted.length ? 'Duplicate in extraction' : 'Missing from extraction');
    if (observed.length !== 1) issues.push(observed.length ? 'Duplicate in PDF reading' : 'Missing from PDF reading');
    if (!issues.length) {
      const unit = extracted[0];
      const row = observed[0];
      if (row.bedrooms === null || (unit.bedrooms === null && unit.labelBedrooms === null)) {
        issues.push('Bedroom count unverified');
      } else {
        if (unit.bedrooms !== null && unit.bedrooms !== row.bedrooms) issues.push('Bedroom count differs');
        if (unit.labelBedrooms !== null && unit.labelBedrooms !== row.bedrooms) issues.push('Unit type differs');
      }
      if (unit.monthlyRent == null || row.monthlyRent === null) {
        issues.push('Monthly rent unverified');
      } else if (Math.round(unit.monthlyRent * 100) !== Math.round(row.monthlyRent * 100)) {
        issues.push('Monthly rent differs');
      }
    }
    if (issues.length) findings.push(entry);
  }
  return findings;
}
