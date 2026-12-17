import { parseRentRoll } from '../parsers';
import { validateExtraction } from '../validation/validators';
import { runVerificationChecks } from '../validation/verification';
import { explainMismatches } from '../validation/explainer';
import { buildProvenance } from '../utils/provenance';
import { calculateSummaryStats } from '../utils/summaryStats';
import { classifyChargeCodes, collectChargeCodes } from '../utils/chargeClassifier';
import { updateServerExtraction } from './extractionStore';
import type { AIUsage } from '../parsers/aiClient';
import type { ProgressReporter } from '../parsers/extractionCore';
import { estimateCostUSD } from '../utils/aiCost';
import type { ProgressEvent } from '../types';

// Timeline safety cap — a pathological document can't grow the record unboundedly.
const MAX_EVENTS = 100;

/**
 * Background extraction job. Runs in the Next.js server process after
 * /api/upload has already responded; writes progress and the final result to
 * the server-side store, which the client polls via GET /api/extraction/[id].
 */
export function startExtractionJob(id: string, buffer: Buffer, fileName: string): void {
  // Fire and forget — deliberately not awaited by the upload route.
  void runJob(id, buffer, fileName);
}

async function runJob(id: string, buffer: Buffer, fileName: string): Promise<void> {
  const startTime = Date.now();

  // Throttle heartbeat writes to one per second, but always write stage
  // changes and timeline events (users watch these live).
  let lastWrite = 0;
  let lastStage = '';
  let lastDetail: string | null = null;
  const events: ProgressEvent[] = [];
  const report: ProgressReporter = (stage, detail, event) => {
    const now = Date.now();
    if (event && events.length < MAX_EVENTS) {
      events.push({ kind: event.kind, message: event.message, at: new Date().toISOString() });
    }
    // A stated-summary preview arrived (quick first AI pass) — write the
    // document's own totals to the record immediately so the UI can show them
    // while the full unit extraction is still running.
    if (event?.preview) {
      updateServerExtraction(id, {
        propertyName: event.preview.propertyName,
        statedUnitCount: event.preview.statedUnitCount,
        statedSummaryStats: event.preview.statedSummaryStats,
      });
    }
    if (!event && stage === lastStage && now - lastWrite < 1000) return;
    lastWrite = now;
    lastStage = stage;
    if (detail !== undefined) lastDetail = detail;
    updateServerExtraction(id, {
      progress: {
        stage,
        // Events often come without a detail (they ARE the news) — keep the
        // last activity line rather than blanking it.
        detail: detail ?? lastDetail,
        updatedAt: new Date().toISOString(),
        events: [...events],
      },
    });
  };

  try {
    const result = await parseRentRoll(buffer, fileName, report);

    report('validating', 'computing summary stats and validation checks', {
      kind: 'info',
      message: `Extraction complete — ${result.units.length} units. Running validation and verification checks`,
    });
    // Categorize this document's own charge-code vocabulary before aggregating:
    // one small call over the DISTINCT codes, which no fixed keyword list can
    // cover across property-management systems.
    const postUsages: AIUsage[] = [];
    const codes = collectChargeCodes(result.units);
    if (codes.length > 0) {
      report('validating', 'categorizing charge codes', {
        kind: 'info',
        message: `Categorizing ${codes.length} distinct charge code${codes.length === 1 ? '' : 's'} found across ${result.units.length} units`,
      });
      const { classified, changed } = await classifyChargeCodes(result.units, postUsages);
      if (changed.length > 0) {
        report('validating', 'categorizing charge codes', {
          kind: 'info',
          message: `Charge codes categorized (${classified}/${codes.length}); corrected ${changed.map(c => `${c.code} → ${c.to}`).join(', ')}`,
        });
      }
    }
    const calculatedStats = calculateSummaryStats(result.units);
    const issues = validateExtraction(
      result.units,
      result.statedUnitCount,
      result.statedSummaryStats,
      calculatedStats
    );
    const verificationSummary = runVerificationChecks(
      result.units,
      result.statedUnitCount,
      result.statedSummaryStats,
      calculatedStats
    );

    const failedChecks = verificationSummary.checks.filter(c => c.status === 'failed');
    lastWrite = 0;
    report('explaining', failedChecks.length > 0
      ? `analyzing ${failedChecks.length} failed verification check${failedChecks.length === 1 ? '' : 's'}`
      : 'finalizing',
      failedChecks.length > 0
        ? {
            kind: 'verify_fail',
            message: `${failedChecks.length} verification check${failedChecks.length === 1 ? '' : 's'} failed (${failedChecks.map(c => c.name).join(', ')}) — asking AI to explain the mismatch`,
          }
        : {
            kind: 'verify_pass',
            message: `All ${verificationSummary.passed} verifiable checks passed — ${verificationSummary.confidence} confidence`,
          });
    const explanationSummary = await explainMismatches(
      result.units,
      result.statedSummaryStats,
      calculatedStats,
      failedChecks,
      postUsages
    );
    // postUsages covers both post-parse AI calls (charge classification and the
    // mismatch explainer); as before, they land in cost but not the token counts.
    const postCost = estimateCostUSD(postUsages);
    const costUSD = result.costUSD !== null || postCost !== null
      ? (result.costUSD ?? 0) + (postCost ?? 0)
      : null;

    const provenance = buildProvenance({
      readMode: result.readMode,
      textLayer: result.textLayer,
      unresolvedIssues: result.unresolvedIssues,
      verificationSummary,
      validationIssues: issues,
      statedUnitCount: result.statedUnitCount,
      extractedUnitCount: result.units.length,
    });

    updateServerExtraction(id, {
      units: result.units,
      statedUnitCount: result.statedUnitCount,
      statedSummaryStats: result.statedSummaryStats,
      extractedUnitCount: result.units.length,
      countMatch: result.statedUnitCount !== null
        ? result.units.length === result.statedUnitCount
        : null,
      propertyName: result.propertyName,
      sourceFormat: result.sourceFormat,
      pageCount: result.pageCount,
      validationIssues: issues,
      verificationSummary,
      explanationSummary,
      summaryStats: calculatedStats,
      processedAt: new Date().toISOString(),
      processingTimeMs: Date.now() - startTime,
      status: 'review',
      modelUsed: result.modelUsed,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      totalTokens: result.inputTokens + result.outputTokens,
      costUSD,
      progress: null,
      extractionLog: events,
      provenance,
    });
  } catch (error) {
    console.error(`[extraction ${id}] job failed:`, error);
    updateServerExtraction(id, {
      status: 'error',
      error: error instanceof Error ? error.message : 'Unknown parsing error',
      processedAt: new Date().toISOString(),
      processingTimeMs: Date.now() - startTime,
      progress: null,
      extractionLog: events,
    });
  }
}
