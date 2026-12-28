import { extractStructured, MODELS, type AIUsage } from '../parsers/aiClient';
import type { GenericRentRollUnit } from '../types';

/**
 * Model fallback for unit types the deterministic bed/bath derivation could
 * not read.
 *
 * `deriveBedBath` (utils/bedBath.ts) is the first and preferred answer: it is
 * free, identical on every path, and covers the common spellings. But it is a
 * list of spellings, and a document that writes its unit type some other way
 * used to end up with the type captured correctly and `bedrooms` blank — a
 * value any reader of the row could have supplied. This asks a model for
 * exactly those leftovers instead of giving up.
 *
 * The unit of work is the distinct unit-type VALUE, not the row, so a roll of
 * any size is one small call — and a roll whose types all derived
 * deterministically costs no call at all.
 *
 * It only ever FILLS a null. A deterministically derived value is never
 * overwritten, and `unitType` / `sourceColumns` are not touched (capture is
 * verbatim; this is derivation layered on top).
 *
 * The model sees each unread value next to rows that carry it, verbatim with
 * every captured column, and the document's full unit-type vocabulary — the
 * same view a person would use. It must say what its answer rests on, and
 * `gateBedBathProposal` only lets a count through when the document states it
 * or the type name fixes it. An opaque floorplan code stays null: a blank is
 * recoverable by a consumer, a guessed bedroom count is not distinguishable
 * from a real one.
 */

const EVIDENCE_KINDS = [
  'count_stated', // the unit type, or another column of the row, states the count (digits or words)
  'type_name',    // a conventional dwelling-type name that fixes the count
  'unsure',       // the rows don't state it
] as const;

/** Distinct unread values sent in one call; beyond this the rest stay null. */
const MAX_VALUES = 150;
/** Rows shown verbatim per unread value. */
const ROWS_PER_VALUE = 2;

function isCount(n: unknown, step: number): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 10 && Number.isInteger(n / step);
}

/**
 * Whether a proposed count may be written. Bedrooms are whole numbers,
 * bathrooms come in halves; either needs a ground other than "unsure".
 */
export function gateBedBathProposal(
  proposal: { bedrooms: number | null; bathrooms: number | null; evidence: readonly string[] }
): { bedrooms: number | null; bathrooms: number | null } {
  const grounded =
    proposal.evidence.some(e => e === 'count_stated' || e === 'type_name') &&
    !proposal.evidence.includes('unsure');
  if (!grounded) return { bedrooms: null, bathrooms: null };
  return {
    bedrooms: isCount(proposal.bedrooms, 1) ? proposal.bedrooms : null,
    bathrooms: isCount(proposal.bathrooms, 0.5) ? proposal.bathrooms : null,
  };
}

function typeOf(u: GenericRentRollUnit): string | null {
  const s = u.unitType === null || u.unitType === undefined ? '' : String(u.unitType).trim();
  return s || null;
}

/** Dwelling rows whose unit type is present but yielded no bedroom count. */
export function collectUnreadUnitTypes(units: GenericRentRollUnit[]): Map<string, GenericRentRollUnit[]> {
  const unread = new Map<string, GenericRentRollUnit[]>();
  for (const u of units) {
    // Stores and parking lines have no bedrooms to find.
    if (u.category === 'commercial' || u.category === 'non_unit_income') continue;
    const type = typeOf(u);
    if (!type || (u.bedrooms !== null && u.bedrooms !== undefined)) continue;
    unread.set(type, [...(unread.get(type) ?? []), u]);
  }
  return unread;
}

/** One row as the document prints it: unit id, then every captured column. */
function renderRow(u: GenericRentRollUnit): string {
  const cols = [`unit type: ${typeOf(u)}`];
  if (u.unitSqft !== null && u.unitSqft !== undefined) cols.push(`sqft: ${u.unitSqft}`);
  for (const c of (u.sourceColumns ?? []).slice(0, 24)) {
    if (c?.header && c.value !== null && c.value !== undefined && String(c.value).trim()) {
      cols.push(`${c.header}: ${String(c.value).trim().slice(0, 60)}`);
    }
  }
  return `${u.unitNumber} | ${cols.join(' | ')}`;
}

const SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['types'],
  properties: {
    types: {
      type: 'array',
      description: 'One entry per unit type given, using the unitType string verbatim.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['unitType', 'bedrooms', 'bathrooms', 'evidence'],
        properties: {
          unitType: { type: 'string', description: 'The unit type, copied verbatim from the input list' },
          bedrooms: { type: ['number', 'null'], description: 'Bedroom count; 0 for a studio; null when not stated' },
          bathrooms: { type: ['number', 'null'], description: 'Bathroom count, halves allowed; null when not stated' },
          evidence: {
            type: 'array',
            description: 'Every ground you relied on',
            items: { type: 'string', enum: [...EVIDENCE_KINDS] },
          },
        },
      },
    },
  },
};

const PROMPT = `You are reading the unit types of ONE multifamily rent roll to recover each one's bedroom and bathroom count. A deterministic parser already read the types it recognised; the ones below are the types it could not read. Each is shown with rows that carry it, exactly as the document prints them, followed by every unit type the document uses.

For each unit type give:
  bedrooms   the number of bedrooms (0 for a studio-style unit), or null
  bathrooms  the number of bathrooms, or null

Report every ground you relied on:
  count_stated  the unit type, or another column of its rows, states the count, in digits or in words
  type_name     the unit type is a conventional name for a kind of dwelling that fixes the count
  unsure        the rows do not state it

Read each type the way the document's own columns and other unit types suggest. Answer null and unsure when the type is an opaque floorplan or plan code that does not itself state a count: do not infer a count from square footage, rent, or the unit number. A count of total rooms is not a bedroom count. Give bedrooms and bathrooms independently — one may be stated while the other is not.

Return one entry per unit type, with the unitType copied verbatim.`;

/**
 * Fill `bedrooms` / `bathrooms` on units whose unit type the deterministic
 * derivation could not read. Mutates `units` in place.
 *
 * Fails open: nothing to ask, a failed call, an omitted type or an ungrounded
 * answer all leave the fields null, exactly as before this existed.
 */
export async function resolveUnreadBedBath(
  units: GenericRentRollUnit[],
  usages: AIUsage[]
): Promise<{ asked: string[]; resolved: { unitType: string; bedrooms: number | null; bathrooms: number | null; units: number }[] }> {
  const unread = collectUnreadUnitTypes(units);
  if (unread.size === 0) return { asked: [], resolved: [] };

  // Most-used types first, so a cap drops the long tail rather than the bulk.
  const asked = [...unread.keys()]
    .sort((a, b) => unread.get(b)!.length - unread.get(a)!.length)
    .slice(0, MAX_VALUES);

  const listing = asked
    .map(type => {
      const rows = unread.get(type)!;
      return `- unitType ${JSON.stringify(type)} — ${rows.length} row${rows.length === 1 ? '' : 's'}\n${rows.slice(0, ROWS_PER_VALUE).map(u => `    ${renderRow(u)}`).join('\n')}`;
    })
    .join('\n');

  const vocabulary = new Map<string, { count: number; unit: GenericRentRollUnit }>();
  for (const u of units) {
    const type = typeOf(u);
    if (!type) continue;
    const v = vocabulary.get(type) ?? { count: 0, unit: u };
    v.count++;
    vocabulary.set(type, v);
  }
  const allTypes = [...vocabulary.entries()]
    .slice(0, 200)
    .map(([type, v]) => {
      const read = v.unit.bedrooms !== null && v.unit.bedrooms !== undefined
        ? ` — already read as ${v.unit.bedrooms} bed${v.unit.bathrooms !== null && v.unit.bathrooms !== undefined ? ` / ${v.unit.bathrooms} bath` : ''}`
        : '';
      return `    ${JSON.stringify(type)} (${v.count})${read}`;
    })
    .join('\n');

  let answers = new Map<string, { bedrooms: number | null; bathrooms: number | null }>();
  // One retry, matching the other per-document classifiers: the call is small
  // and the observed failures are transient.
  for (let attempt = 1; attempt <= 2 && answers.size === 0; attempt++) {
    try {
      const { data, usage } = await extractStructured<{
        types: { unitType: string; bedrooms: number | null; bathrooms: number | null; evidence: string[] }[];
      }>({
        model: MODELS.fast,
        content: [{
          type: 'text',
          text: `${PROMPT}\n\nUNIT TYPES TO READ (${asked.length}):\n${listing}\n\nEVERY UNIT TYPE IN THE DOCUMENT (${units.length} rows):\n${allTypes}`,
        }],
        schema: SCHEMA,
        maxTokens: 16000,
      });
      usages.push(usage);
      if (process.env.BEDBATH_DEBUG) console.warn('[bedBathResolver] raw:', JSON.stringify(data.types));
      answers = new Map(
        (data.types ?? [])
          .filter(t => t?.unitType && unread.has(t.unitType) && Array.isArray(t.evidence))
          .map(t => [t.unitType, gateBedBathProposal(t)])
      );
    } catch (e) {
      console.warn(
        `[bedBathResolver] attempt ${attempt} failed${attempt === 2 ? ', leaving bed/bath blank' : ', retrying'}:`,
        e instanceof Error ? e.message : e
      );
    }
  }

  const resolved: { unitType: string; bedrooms: number | null; bathrooms: number | null; units: number }[] = [];
  for (const [type, answer] of answers) {
    if (answer.bedrooms === null && answer.bathrooms === null) continue;
    const rows = unread.get(type)!;
    for (const u of rows) {
      if (answer.bedrooms !== null) u.bedrooms = answer.bedrooms;
      // Only where the deterministic pass left it empty.
      if (answer.bathrooms !== null && (u.bathrooms === null || u.bathrooms === undefined)) u.bathrooms = answer.bathrooms;
    }
    resolved.push({ unitType: type, ...answer, units: rows.length });
  }
  return { asked, resolved };
}
