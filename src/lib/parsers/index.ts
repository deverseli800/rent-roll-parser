import { parseExcelV2 } from './excelV2';
import { parsePDFV2 } from './pdfV2';
import { parsePDFParallel } from './pdfParallel';
import { detectTextLayer, type TextLayer } from './pdfTextLayer';
import { reviewUnitCategories } from '../utils/categoryClassifier';
import { resolveUnreadBedBath } from '../utils/bedBathResolver';
import { estimateCostUSD } from '../utils/aiCost';
import type { AIUsage } from './aiClient';
import type { GenericRentRollUnit, StatedSummaryStats } from '../types';

export interface ParseResult {
  units: GenericRentRollUnit[];
  statedUnitCount: number | null;
  statedSummaryStats: StatedSummaryStats | null;
  propertyName: string | null;
  sourceType: 'excel' | 'pdf';
  sourceFormat: string;
  pageCount: number | null;
  // How the data was read — input to buildProvenance (utils/provenance.ts),
  // which adds the verification outcome to decide whether a person must check.
  readMode: 'deterministic' | 'ai_text' | 'ai_vision';
  textLayer: TextLayer | null;
  // Verification issues the KEPT result still carried after the whole model ladder
  unresolvedIssues: string[];
  // AI usage tracking
  modelUsed: string;
  inputTokens: number;
  outputTokens: number;
  // Cache-aware estimated API cost across all calls (null if unpriceable)
  costUSD: number | null;
}

/**
 * Parse a rent roll file (Excel or PDF)
 */
export async function parseRentRoll(
  buffer: Buffer,
  fileName: string,
  report?: import('./extractionCore').ProgressReporter
): Promise<ParseResult> {
  const extension = fileName.toLowerCase().split('.').pop();
  const parsed = await parseByType(buffer, extension, report);

  // Category review runs HERE, outside the per-format parsers, because the two
  // paths arrive with unequal answers: the full-AI path classifies each row from
  // the document's own use labels, while the fast path only has a keyword prior
  // over the unit id (excelFastPath.ts `classifyCategory`), which cannot read a
  // convention like a non-applicable bed/bath field. Reviewing after extraction
  // gives every path the same second look, from the extracted rows rather than a
  // sampled window of the sheet. It is also inside parseRentRoll on purpose:
  // the eval harness calls this function, so the corpus grades this behaviour
  // instead of the prior alone (the charge classifier sits outside and is
  // therefore invisible to the eval — see its CALLERS note).
  const reviewUsages: AIUsage[] = [];
  try {
    const { reviewed, changed, declined } = await reviewUnitCategories(parsed.units, reviewUsages);
    if (reviewed > 0) {
      const summary = changed.length > 0
        ? `corrected ${changed.map(c => `${c.units.join('/')} ${c.from} → ${c.to} (${c.evidence.join('+')})`).join('; ')}`
        : 'no corrections';
      report?.('validating', 'reviewing unit categories', {
        kind: 'info',
        message: `Reviewed ${reviewed} ambiguous row shape${reviewed === 1 ? '' : 's'} for residential/commercial classification — ${summary}${declined.length > 0 ? `; declined ${declined.length} ungrounded proposal${declined.length === 1 ? '' : 's'}` : ''}`,
      });
    }
  } catch (e) {
    // Never let the review fail a parse: the parser's labels remain valid.
    console.warn('[parseRentRoll] category review failed, keeping parser labels:', e instanceof Error ? e.message : e);
  }
  // Bed/bath fallback. Bedrooms are derived in code from the captured unit type
  // (utils/bedBath.ts); a unit type written in a way that code does not read
  // used to leave them blank. Ask a model about just those distinct values.
  // After the category review so stores and parking lines are already excluded,
  // and inside parseRentRoll for the same reason the review is: every path and
  // the eval get it.
  try {
    const { asked, resolved } = await resolveUnreadBedBath(parsed.units, reviewUsages);
    if (asked.length > 0) {
      const summary = resolved.length > 0
        ? resolved
            .slice(0, 6)
            .map(r => `"${r.unitType}" → ${[r.bedrooms !== null ? `${r.bedrooms} bed` : null, r.bathrooms !== null ? `${r.bathrooms} bath` : null].filter(Boolean).join(' / ')}`)
            .join('; ') + (resolved.length > 6 ? ` (+${resolved.length - 6} more)` : '')
        : 'none state a count';
      report?.('validating', 'reading unit types', {
        kind: 'info',
        message: `Asked the model to read ${asked.length} unit type${asked.length === 1 ? '' : 's'} the bedroom/bathroom parser did not recognise — ${summary}`,
      });
    }
  } catch (e) {
    console.warn('[parseRentRoll] bed/bath fallback failed, leaving them blank:', e instanceof Error ? e.message : e);
  }
  if (reviewUsages.length > 0) {
    const extra = reviewUsages.reduce(
      (a, u) => ({ input: a.input + u.inputTokens, output: a.output + u.outputTokens }),
      { input: 0, output: 0 }
    );
    const extraCost = estimateCostUSD(reviewUsages);
    parsed.inputTokens += extra.input;
    parsed.outputTokens += extra.output;
    parsed.costUSD = parsed.costUSD === null ? extraCost : parsed.costUSD + (extraCost ?? 0);
  }
  return parsed;
}

async function parseByType(
  buffer: Buffer,
  extension: string | undefined,
  report?: import('./extractionCore').ProgressReporter
): Promise<ParseResult> {
  if (extension === 'xlsx' || extension === 'xls' || extension === 'xlsm') {
    const result = await parseExcelV2(buffer, report);
    return {
      units: result.units,
      statedUnitCount: result.statedUnitCount,
      statedSummaryStats: result.statedSummaryStats,
      propertyName: result.propertyName,
      sourceType: 'excel',
      sourceFormat: result.format,
      pageCount: null,
      readMode: result.readMode,
      textLayer: null,
      unresolvedIssues: result.unresolvedIssues,
      modelUsed: result.modelUsed,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      costUSD: result.costUSD,
    };
  }

  if (extension === 'pdf') {
    // Multi-page PDFs are extracted page-by-page in parallel (minutes -> tens
    // of seconds); single-page PDFs, and any the splitter rejects, go through
    // the whole-document path.
    const result = (await parsePDFParallel(buffer, report)) ?? (await parsePDFV2(buffer, report));
    return {
      units: result.units,
      statedUnitCount: result.statedUnitCount,
      statedSummaryStats: result.statedSummaryStats,
      propertyName: result.propertyName,
      sourceType: 'pdf',
      sourceFormat: result.format,
      pageCount: result.pageCount,
      // Every PDF is sent to the model as page images (alongside its text, if
      // it has any), so the read is vision either way; textLayer records
      // whether the model had anything BUT pixels to go on.
      readMode: 'ai_vision',
      textLayer: await detectTextLayer(buffer),
      unresolvedIssues: result.unresolvedIssues,
      modelUsed: result.modelUsed,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      costUSD: result.costUSD,
    };
  }

  throw new Error(`Unsupported file type: ${extension}`);
}

export { parseExcel } from './excel';
export { parsePDF } from './pdf';
