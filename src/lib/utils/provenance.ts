import type {
  ExtractionProvenance,
  RentRollExtraction,
  ValidationIssue,
  VerificationSummary,
} from '../types';

export interface ProvenanceInput {
  readMode: ExtractionProvenance['readMode'];
  textLayer: ExtractionProvenance['textLayer'];
  /** Verification issues the kept result still carried after the model ladder. */
  unresolvedIssues: string[];
  verificationSummary: VerificationSummary;
  validationIssues: ValidationIssue[];
  statedUnitCount: number | null;
  extractedUnitCount: number;
}

/**
 * Decide whether a person must look at this extraction before relying on it.
 *
 * `needsReview` is the single field a consumer gates on, and it is set by ANY
 * reason below — err on the side of flagging. Each reason is written for the
 * person who will see it, and says what to check.
 */
export function buildProvenance(i: ProvenanceInput): ExtractionProvenance {
  const reasons: string[] = [];

  if (i.readMode === 'ai_vision') {
    if (i.textLayer === 'absent') {
      reasons.push(
        'Read from page images only (scanned PDF, no text layer). Digits in rents and unit numbers, and column alignment, can be misread — spot-check against the source pages.'
      );
    } else if (i.textLayer === 'partial') {
      reasons.push(
        'Some pages are scanned images with no text layer and were read from the page images — spot-check those pages against the source.'
      );
    } else if (i.textLayer === 'unknown') {
      reasons.push(
        'Could not tell whether this PDF is a scan; if it is, the figures were read from page images — spot-check against the source.'
      );
    }
  }

  const v = i.verificationSummary;
  if (v.confidence !== 'high') {
    reasons.push(`Verification confidence is ${v.confidence}: ${v.confidenceReason}`);
  }
  for (const c of v.checks) {
    if (c.status === 'failed') reasons.push(`Check failed — ${c.name}${c.details ? `: ${c.details}` : ''}`);
  }

  if (i.statedUnitCount !== null && i.statedUnitCount !== i.extractedUnitCount) {
    reasons.push(`Extracted ${i.extractedUnitCount} units but the document states ${i.statedUnitCount}.`);
  }

  const critical = i.validationIssues.filter(x => x.severity === 'critical');
  if (critical.length > 0) {
    reasons.push(`${critical.length} critical validation issue${critical.length === 1 ? '' : 's'}: ${critical.slice(0, 2).map(x => x.message).join('; ')}${critical.length > 2 ? '; …' : ''}`);
  }

  if (i.unresolvedIssues.length > 0) {
    // Whole ladder exhausted and the best result still disagreed with the
    // document, or a page/sheet failed outright.
    const shown = i.unresolvedIssues.slice(0, 2).map(x => x.split(' — ')[0]);
    reasons.push(
      `Extraction still failed self-verification after every model was tried: ${shown.join('; ')}${i.unresolvedIssues.length > 2 ? ` (+${i.unresolvedIssues.length - 2} more)` : ''}`
    );
  }

  return {
    readMode: i.readMode,
    textLayer: i.textLayer,
    needsReview: reasons.length > 0,
    reviewReasons: reasons,
  };
}

/**
 * The stored provenance, or — for a record processed before provenance existed —
 * one derived from what the record does carry. A legacy record has no text-layer
 * check (the source file is not kept), so a scan cannot be identified on it;
 * every other reason applies as normal.
 */
export function provenanceFor(e: RentRollExtraction): ExtractionProvenance | null {
  if (e.provenance) return e.provenance;
  if (!e.verificationSummary) return null;
  const fast = e.sourceType === 'excel' && /:fast\b/.test(e.sourceFormat ?? '') && !/:ai\b/.test(e.sourceFormat ?? '');
  return buildProvenance({
    readMode: e.sourceType === 'pdf' ? 'ai_vision' : fast ? 'deterministic' : 'ai_text',
    textLayer: null,
    unresolvedIssues: [],
    verificationSummary: e.verificationSummary,
    validationIssues: e.validationIssues ?? [],
    statedUnitCount: e.statedUnitCount,
    extractedUnitCount: e.extractedUnitCount,
  });
}
