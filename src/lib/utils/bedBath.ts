/**
 * Deterministic bedroom/bathroom derivation.
 *
 * Bedrooms and bathrooms are crucial to residential rent rolls, so they are
 * promoted to first-class fields. The engine ALREADY captures the underlying
 * data on every path — either as dedicated columns in `sourceColumns`
 * ("Bedroom Count", "Baths", "BR"…) or embedded in `unitType` ("1BR/1BA",
 * "2/1.00", "Studio") — so the promotion is a pure, deterministic derivation
 * from that captured data rather than another field for the model to fill (which
 * is what produced inconsistent, sometimes-missing values). Running it at the
 * single `toGenericRentRollUnits` chokepoint gives every path — fast, AI, Excel,
 * PDF, CLI, eval — the same consistent answer.
 *
 * Non-destructive: it never mutates `sourceColumns`. The verbatim bed/bath
 * columns stay captured (the capture contract is untouched); the grid and export
 * simply suppress the now-redundant passthrough column in favour of the typed
 * field, using `isBedBathHeader`.
 */

function lettersOnly(header: string): string {
  return header.toLowerCase().replace(/[^a-z]/g, '');
}

/** A column header that denotes a bedroom count ("Bedroom Count", "Beds", "BR", "# of Bedrooms"). */
export function isBedroomHeader(header: string): boolean {
  const h = lettersOnly(header);
  if (!h) return false;
  if (h.includes('bedroom')) return true; // bedroom(s), bedroomcount, ofbedrooms…
  return ['bed', 'beds', 'br', 'bd', 'bdr', 'bdrm', 'bdrms', 'bedrm'].includes(h);
}

/** A column header that denotes a bathroom count ("Bathroom Count", "Baths", "BA"). */
export function isBathroomHeader(header: string): boolean {
  const h = lettersOnly(header);
  if (!h) return false;
  if (h.includes('bathroom')) return true; // bathroom(s), bathroomcount, ofbathrooms…
  return ['bath', 'baths', 'ba', 'bth', 'bthrm', 'bathrm'].includes(h);
}

/**
 * A single column carrying BOTH counts ("BD/BA", "Bed/Bath", "BR - BA",
 * "Beds & Baths"): two label tokens, a bedroom label then a bathroom label.
 * Its values are slash pairs ("3/2", "3/--", "--/--").
 */
export function isCombinedBedBathHeader(header: string): boolean {
  const parts = header.split(/[\s/\\&+,|-]+/).filter(p => /[a-z]/i.test(p) && lettersOnly(p) !== 'and');
  return parts.length === 2 && isBedroomHeader(parts[0]) && isBathroomHeader(parts[1]);
}

/** True for a bed OR bath count header (or a combined one). "Room Count" (total rooms) is neither. */
export function isBedBathHeader(header: string): boolean {
  return isBedroomHeader(header) || isBathroomHeader(header) || isCombinedBedBathHeader(header);
}

const NUMBER_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };
const WORD_COUNT = `(${Object.keys(NUMBER_WORDS).join('|')})(\\s+and\\s+(?:a|one)[\\s-]half)?`;
const COUNT_LABEL = '(?:br|bd|bdrms?|beds?|bedrooms?|ba|bth|baths?|bathrooms?)';
const WORDS_BEFORE_LABEL = new RegExp(`\\b${WORD_COUNT}[\\s-]*(?=${COUNT_LABEL}\\b)`, 'gi');
const WORDS_ALONE = new RegExp(`^\\s*${WORD_COUNT}\\s*$`, 'i');

/**
 * Rewrite a spelled-out count as digits ("Two Bedroom" -> "2bedroom", "One and
 * a Half Bath" -> "1.5bath"). Only right before a bed/bath label or as the whole
 * value, so a number word in a plan or property name is left alone.
 */
function wordsToDigits(s: string): string {
  const digits = (_: string, word: string, half?: string) => String(NUMBER_WORDS[word.toLowerCase()] + (half ? 0.5 : 0));
  return s.replace(WORDS_BEFORE_LABEL, digits).replace(WORDS_ALONE, digits);
}

/** Parse a count cell: numeric, spelled out ("Two"), or "Studio"/"Efficiency" -> 0. Negatives -> null. */
function parseCount(value: string | null | undefined): number | null {
  if (value == null) return null;
  const s = wordsToDigits(String(value).trim());
  if (!s) return null;
  if (/studio|efficiency|\beff\b|\befcy\b/i.test(s)) return 0;
  const m = s.match(/-?\d+(?:\.\d+)?/);
  if (!m) return null;
  const n = parseFloat(m[0]);
  return isNaN(n) || n < 0 ? null : n;
}

/** A bed or bath count a dwelling could actually have. */
const plausible = (n: number) => n >= 0 && n <= 12;

/** Pull bed/bath out of a combined unitType string ("1BR/1BA", "2/1.00", "Two Bedroom", "Studio"). */
function parseUnitTypeBedBath(unitType: string): { bedrooms: number | null; bathrooms: number | null } {
  const s = wordsToDigits(unitType.toLowerCase());
  let bedrooms: number | null = null;
  let bathrooms: number | null = null;
  if (/\bstudio\b|efficiency/.test(s)) bedrooms = 0;
  // The count must stand alone ("2BR", "1.5 Bath"), not sit inside a
  // floorplan code ("1443ba01"): no digit right before it or right after the
  // label, and a plausible size.
  const br = s.match(/(?<![\d.])(\d+(?:\.\d+)?)\s*(?:br|bed|bd)(?!\d)/);
  if (br && plausible(parseFloat(br[1]))) bedrooms = parseFloat(br[1]);
  const ba = s.match(/(?<![\d.])(\d+(?:\.\d+)?)\s*(?:ba|bath|bth)(?!\d)/);
  if (ba && plausible(parseFloat(ba[1]))) bathrooms = parseFloat(ba[1]);
  // Slash form with no BR/BA tokens ("2/1", "2/1.00", "3/--", "Studio/1"):
  // beds/baths, each side parsed on its own so a placeholder on one side
  // ("--", "n/a") leaves only that count null.
  if (!br && !ba) {
    const slash = s.match(/^\s*([^/]*?)\s*\/\s*([^/]*?)\s*$/);
    if (slash) {
      bedrooms = parseCount(slash[1]);
      bathrooms = parseCount(slash[2]);
    }
  }
  // Bare count + "B" with nothing else ("2B", "3 B"): bedrooms. Whole-string
  // only — a "B" inside a longer floorplan code says nothing about beds.
  if (bedrooms === null && bathrooms === null) {
    const bare = s.match(/^\s*(\d+(?:\.\d+)?)\s*b\s*$/);
    if (bare) bedrooms = parseFloat(bare[1]);
  }
  return { bedrooms, bathrooms };
}

/** The verbatim value of a combined bed/bath column, if the unit has one. */
export function combinedBedBathValue(
  sourceColumns: { header: string; value: string }[] | null | undefined
): string | null {
  const col = (sourceColumns ?? []).find(sc => sc?.header && isCombinedBedBathHeader(sc.header));
  return col?.value != null && String(col.value).trim() ? String(col.value).trim() : null;
}

/**
 * Derive bedrooms/bathrooms for a unit. Dedicated `sourceColumns` win; a
 * combined `unitType` string fills whatever they leave null.
 */
export function deriveBedBath(
  sourceColumns: { header: string; value: string }[] | null | undefined,
  unitType: string | null | undefined
): { bedrooms: number | null; bathrooms: number | null } {
  let bedrooms: number | null = null;
  let bathrooms: number | null = null;
  for (const sc of sourceColumns ?? []) {
    if (!sc || !sc.header) continue;
    if (isCombinedBedBathHeader(sc.header)) {
      const p = parseUnitTypeBedBath(String(sc.value ?? ''));
      if (bedrooms === null) bedrooms = p.bedrooms;
      if (bathrooms === null) bathrooms = p.bathrooms;
      continue;
    }
    if (bedrooms === null && isBedroomHeader(sc.header)) {
      const v = parseCount(sc.value);
      if (v !== null) bedrooms = v;
    }
    if (bathrooms === null && isBathroomHeader(sc.header)) {
      const v = parseCount(sc.value);
      if (v !== null) bathrooms = v;
    }
  }
  if ((bedrooms === null || bathrooms === null) && unitType) {
    const p = parseUnitTypeBedBath(unitType);
    if (bedrooms === null) bedrooms = p.bedrooms;
    if (bathrooms === null) bathrooms = p.bathrooms;
  }
  return { bedrooms, bathrooms };
}
