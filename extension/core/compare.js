/**
 * Comparison mode.
 *
 * Compares two services (A vs B) across the dimensions that matter to a normal
 * user:
 *
 *   data collection | retention | sharing | advertising | AI training | user rights
 *
 * Each dimension produces a verdict (a better / b better / similar) plus the
 * underlying evidence, so the UI never has to infer a winner from raw numbers.
 */

import { CATEGORY_GROUPS, categoryLabel } from './taxonomy.js';
import { DOC_TYPE_LABELS } from './hash.js';
import { hostOf } from './util.js';

const SEVERITY_WEIGHT = { Low: 1, Medium: 2, High: 3 };

const categoryIdsForGroup = (groupId) => CATEGORY_GROUPS
  .find((group) => group.id === groupId)
  .items.map((item) => item.id);

/** The six headline comparison dimensions required by the product spec. */
export const COMPARE_DIMENSIONS = Object.freeze([
  { id: 'data_collection', label: 'Data Collection', categoryIds: categoryIdsForGroup('data_collection') },
  { id: 'retention', label: 'Retention', categoryIds: ['retention_duration', 'deletion_conditions'] },
  { id: 'sharing', label: 'Data Sharing', categoryIds: categoryIdsForGroup('data_sharing') },
  { id: 'advertising', label: 'Advertising', categoryIds: ['advertising', 'personalization', 'analytics', 'profiling'] },
  { id: 'ai_training', label: 'AI Training', categoryIds: ['ai_training'] },
  { id: 'user_rights', label: 'User Rights', categoryIds: categoryIdsForGroup('user_rights') },
]);

/** User rights are inverted: offering more is better. */
const INVERTED = new Set(['user_rights']);

function hasVerifiedEvidence(items) {
  return items.some((item) => (item.evidence ?? []).some((evidence) => (
    evidence && typeof evidence === 'object'
    && Number.isInteger(evidence.start)
    && Number.isInteger(evidence.end)
    && evidence.end > evidence.start
    && /^[a-f0-9]{64}$/i.test(evidence.sourceHash ?? '')
    && String(evidence.quality ?? '').includes('analyzed-text')
  )));
}

/** Normalizes an analysis, trust profile or {analysis} wrapper into a side. */
export function analyzeSide(side) {
  if (side?.analysis?.categories) return analyzeSide(side.analysis);

  if (side?.categories) {
    const extraction = side.extraction ?? side.analysis?.extraction ?? (() => {
      const documents = Object.values(side.documents ?? {});
      const scanned = documents.filter((document) => document.extraction?.complete === true);
      return scanned.length ? {
        complete: true,
        sourceChars: scanned.reduce((sum, document) => sum + Number(document.extraction.sourceChars || 0), 0),
      } : null;
    })();
    const present = Object.entries(side.categories)
      .filter(([id, b]) => b?.present === true || b?.id === id)
      .map(([id, b]) => ({
        id,
        label: categoryLabel(id),
        severity: b.severity ?? 'Low',
        detail: b.detail ?? '',
        evidence: b.evidence ?? [],
        docType: b.docType ?? side.meta?.docType ?? side.docType ?? 'other',
      }));
    const coverageByDocType = {};
    const documents = Object.values(side.documents ?? {});
    if (documents.length) {
      for (const document of documents) {
        const docType = document.docType ?? 'other';
        const typeEvidence = present.filter((item) => item.docType === docType);
        if (document.extraction?.complete === true && Number(document.extraction.sourceChars) > 0
          && hasVerifiedEvidence(typeEvidence)) coverageByDocType[docType] = true;
      }
    } else {
      const docType = side.meta?.docType ?? side.docType ?? 'other';
      if (extraction?.complete === true && Number(extraction.sourceChars) > 0 && hasVerifiedEvidence(present)) {
        coverageByDocType[docType] = true;
      }
    }
    // A bare analysis has no `host` field, so derive the label from meta.url.
    const url = side.url ?? side.meta?.url ?? null;
    return {
      label: side.host || hostOf(url) || side.title || 'Unknown service',
      url,
      risk: side.overallRisk ?? side.risk?.level ?? null,
      known: true,
      coverageKnown: Object.keys(coverageByDocType).length > 0,
      coverageByDocType,
      present,
      extraction,
      clauses: side.clauses ?? [],
    };
  }
  return { label: 'Unknown service', url: null, risk: null, known: false, coverageKnown: false, coverageByDocType: {}, extraction: null, present: [], clauses: [] };
}

function dimensionFor(side, dimension, commonDocTypes) {
  const isInverted = INVERTED.has(dimension.id);
  const items = side.present.filter((item) => dimension.categoryIds.includes(item.id)
    && commonDocTypes.includes(item.docType ?? 'other'));
  const ids = new Set(items.map((item) => item.id));
  const worst = items.reduce((acc, item) => Math.max(acc, SEVERITY_WEIGHT[item.severity] ?? 1), 0);

  return {
    // A side with no data at all is "unknown", not "clean". `present` is false
    // and coverage is 0, but the judge must not award it a win.
    // Absence can be compared only when both sides have complete, evidence-
    // backed scans of at least one same document type. This prevents a terms
    // page on one side from standing in for a privacy policy on the other.
    known: side.known !== false && commonDocTypes.length > 0
      && items.every((item) => hasVerifiedEvidence([item])),
    coverage: isInverted ? ids.size : items.length,
    total: dimension.categoryIds.length,
    items,
    worstSeverity: isInverted ? 0 : worst,
    present: isInverted ? dimension.categoryIds.map((id) => ids.has(id)) : items.length > 0,
  };
}

function summarize(dimensionResult, dimension) {
  const isInverted = INVERTED.has(dimension.id);
  return {
    coverage: dimensionResult.coverage,
    total: dimensionResult.total,
    present: dimensionResult.present,
    worstSeverity: dimensionResult.worstSeverity,
    labels: dimensionResult.items.map((item) => item.label),
    summary: isInverted
      ? `${dimensionResult.coverage} of ${dimensionResult.total} rights offered`
      : (dimensionResult.coverage > 0 ? `${dimensionResult.coverage} practice${dimensionResult.coverage === 1 ? '' : 's'} found` : 'None found'),
  };
}

/**
 * Lower exposure wins, except for rights where more coverage wins.
 * A tolerance of 1 prevents a single severity step from deciding a dimension.
 */
function judge(dimension, resultA, resultB) {
  // If only one side has data, the dimension is undecidable.
  if (!resultA.known || !resultB.known) return 'unknown';

  if (INVERTED.has(dimension.id)) {
    if (resultA.coverage > resultB.coverage) return 'a';
    if (resultB.coverage > resultA.coverage) return 'b';
    return 'similar';
  }
  const scoreA = resultA.coverage * 10 + resultA.worstSeverity;
  const scoreB = resultB.coverage * 10 + resultB.worstSeverity;
  if (Math.abs(scoreA - scoreB) <= 1) return 'similar';
  return scoreA < scoreB ? 'a' : 'b';
}

/**
 * Compares two services across the six dimensions.
 *
 * @param {object} sideA analysis, trust profile, or {analysis}
 * @param {object} sideB same
 */
export function compareServices(sideA, sideB) {
  const a = analyzeSide(sideA);
  const b = analyzeSide(sideB);
  const commonDocTypes = Object.keys(a.coverageByDocType ?? {})
    .filter((type) => b.coverageByDocType?.[type]);

  const dimensions = COMPARE_DIMENSIONS.map((dimension) => {
    const da = dimensionFor(a, dimension, commonDocTypes);
    const db = dimensionFor(b, dimension, commonDocTypes);
    return {
      id: dimension.id,
      label: dimension.label,
      a: summarize(da, dimension),
      b: summarize(db, dimension),
      verdict: judge(dimension, da, db),
    };
  });

  let aWins = 0;
  let bWins = 0;
  let decidable = 0;
  for (const dimension of dimensions) {
    if (dimension.verdict !== 'unknown') decidable += 1;
    if (dimension.verdict === 'a') aWins += 1;
    else if (dimension.verdict === 'b') bWins += 1;
  }

  return {
    a: { label: a.label, url: a.url, risk: a.risk },
    b: { label: b.label, url: b.url, risk: b.risk },
    dimensions,
    overall: decidable === 0 ? 'unknown' : aWins === bWins ? 'tie' : (aWins > bWins ? 'a' : 'b'),
    score: { a: aWins, b: bWins, total: dimensions.length },
  };
}

/** Plain-text export of a comparison, for the copy-summary action. */
export function comparisonToText(comparison) {
  const lines = [
    `TermsGuard comparison: ${comparison.a.label} vs ${comparison.b.label}`,
    '',
  ];
  for (const dimension of comparison.dimensions) {
    const verdict = dimension.verdict === 'unknown'
      ? 'Unknown: not enough complete source evidence'
      : dimension.verdict === 'similar'
      ? 'Similar'
      : dimension.verdict === 'a' ? `${comparison.a.label} better` : `${comparison.b.label} better`;
    lines.push(`${dimension.label}: ${dimension.a.summary} vs ${dimension.b.summary} — ${verdict}`);
  }
  const overall = comparison.overall === 'unknown'
    ? 'Overall: unknown (not enough complete source evidence)'
    : comparison.overall === 'tie'
    ? 'Overall: tie'
    : `Overall: ${comparison.overall === 'a' ? comparison.a.label : comparison.b.label} is more privacy-friendly on these dimensions`;
  lines.push('', overall);
  return lines.join('\n');
}

/** A short comparison-ready descriptor for a stored analysis. */
export function comparisonLabel(analysis) {
  const type = DOC_TYPE_LABELS[analysis?.meta?.docType] ?? 'Legal Document';
  return `${hostOf(analysis?.meta?.url) || 'Site'} ${type.toLowerCase()}`;
}

