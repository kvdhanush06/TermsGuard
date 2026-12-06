/**
 * Compare two analyses and describe what changed.
 *
 * Given two normalized analyses, classifies every difference by significance
 * and produces the summary the product shows: "X changes detected, Y
 * significant, Z moderate, W minor".
 *
 * Significance rules:
 *   significant - a user right disappeared, a high-impact data practice was
 *                added, overall risk got worse, or data sharing got materially
 *                broader
 *   moderate    - a data practice appeared or vanished, or the wording changed
 *                substantially without changing the obligation
 *   minor       - cosmetic, reworded, or severity-only movement
 */

import { CATEGORY_IDS, categoryLabel, groupOfCategory, HIGH_IMPACT_CATEGORY_IDS, RIGHT_CATEGORY_IDS } from './taxonomy.js';
import { similarity, tokenSet, sortBySeverity, clampText } from './util.js';
import { sha256Hex } from './hash.js';

export const SIGNIFICANCE = Object.freeze(['significant', 'moderate', 'minor']);
const SEVERITY_WEIGHT = { High: 3, Medium: 2, Low: 1 };

/** Clause pairs below this similarity are considered unrelated. */
const CLAUSE_MATCH_THRESHOLD = 0.55;
const CLAUSE_CATEGORY_CHANGE_THRESHOLD = 0.72;
const MEANING_QUALIFIER = /\b(?:must\s+not|shall\s+not|will\s+not|may\s+not|do\s+not|does\s+not|not\s+required\s+to|not\s+obligated\s+to|only\s+if|unless|except|subject\s+to|where\s+permitted\s+by\s+law|for\s+as\s+long\s+as\s+necessary|reasonable\s+efforts|reasonable\s+measures|at\s+(?:our|its)\s+sole\s+discretion|without\s+notice|with\s+notice|after\s+termination|survives?\s+termination|must|shall|will|may|can|could|might|should|\d+(?:\.\d+)?\s*(?:days?|months?|years?|hours?|%)|\b\d{4}-\d{2}-\d{2}\b|\b(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2},?\s+\d{4}\b|[$€£]\s?\d+(?:[,.]\d{2})?)/gi;

function meaningQualifiers(text) {
  return [...new Set(String(text ?? '').toLowerCase().match(MEANING_QUALIFIER) ?? [])].sort();
}

function qualifiersChanged(before, after) {
  const oldQualifiers = meaningQualifiers(before);
  const newQualifiers = meaningQualifiers(after);
  return oldQualifiers.join('|') !== newQualifiers.join('|');
}

function presentMap(analysis) {
  const map = new Map();
  for (const id of CATEGORY_IDS) {
    const bucket = analysis?.categories?.[id];
    if (bucket?.present) map.set(id, bucket);
  }
  return map;
}

function diffCategories(oldAnalysis, newAnalysis) {
  const before = presentMap(oldAnalysis);
  const after = presentMap(newAnalysis);
  const changes = [];

  for (const id of CATEGORY_IDS) {
    const oldBucket = before.get(id);
    const newBucket = after.get(id);
    const label = categoryLabel(id);
    const group = groupOfCategory(id);
    const groupLabel = group ? group.label : '';

    if (!oldBucket && !newBucket) continue;

    if (!oldBucket && newBucket) {
      let significance = 'moderate';
      if (HIGH_IMPACT_CATEGORY_IDS.includes(id)) significance = 'significant';
      else if (newBucket.severity === 'High') significance = 'significant';
      else if (newBucket.severity === 'Low') significance = 'minor';
      changes.push({
        kind: 'category',
        categoryId: id,
        label,
        groupLabel,
        direction: 'added',
        significance,
        before: null,
        after: newBucket,
        detail: `Newly added under ${groupLabel}: ${newBucket.detail || label}`,
      });
      continue;
    }

    if (oldBucket && !newBucket) {
      let significance = 'moderate';
      // Losing a legal right is always significant.
      if (RIGHT_CATEGORY_IDS.includes(id)) significance = 'significant';
      else if (HIGH_IMPACT_CATEGORY_IDS.includes(id)) significance = 'significant';
      changes.push({
        kind: 'category',
        categoryId: id,
        label,
        groupLabel,
        direction: 'removed',
        significance,
        before: oldBucket,
        after: null,
        detail: RIGHT_CATEGORY_IDS.includes(id)
          ? `Removed: the policy no longer mentions your right to ${label.toLowerCase()}.`
          : `No longer covered under ${groupLabel}: ${label}.`,
      });
      continue;
    }

    // Present in both: escalate when severity rises, downgrade when it falls.
    const oldWeight = SEVERITY_WEIGHT[oldBucket.severity] ?? 1;
    const newWeight = SEVERITY_WEIGHT[newBucket.severity] ?? 1;
    if (newWeight > oldWeight) {
      changes.push({
        kind: 'category',
        categoryId: id,
        label,
        groupLabel,
        direction: 'worsened',
        significance: newWeight - oldWeight >= 2 ? 'significant' : 'moderate',
        before: oldBucket,
        after: newBucket,
        detail: `Severity increased from ${oldBucket.severity} to ${newBucket.severity}.`,
      });
    } else if (newWeight < oldWeight) {
      changes.push({
        kind: 'category',
        categoryId: id,
        label,
        groupLabel,
        direction: 'improved',
        significance: 'minor',
        before: oldBucket,
        after: newBucket,
        detail: `Severity decreased from ${oldBucket.severity} to ${newBucket.severity}.`,
      });
    } else if (oldBucket.detail && newBucket.detail && oldBucket.detail !== newBucket.detail) {
      const drift = similarity(oldBucket.detail, newBucket.detail);
      changes.push({
        kind: 'category',
        categoryId: id,
        label,
        groupLabel,
        direction: 'modified',
        significance: drift < 0.5 ? 'moderate' : 'minor',
        before: oldBucket,
        after: newBucket,
        detail: `Wording changed: ${clampText(newBucket.detail, 200)}`,
      });
    }
  }
  return changes;
}


/**
 * Matches clauses between versions using token-set similarity, so a clause
 * that was merely reworded is treated as modified rather than as one removal
 * plus one addition.
 */
function diffClauses(oldAnalysis, newAnalysis) {
  const before = (oldAnalysis?.clauses ?? []).map((clause) => ({ clause, tokens: tokenSet(clause.clauseText) }));
  const after = (newAnalysis?.clauses ?? []).map((clause) => ({ clause, tokens: tokenSet(clause.clauseText) }));

  const matchedAfter = new Set();
  const changes = [];

  for (const oldEntry of before) {
    let bestIndex = -1;
    let bestScore = 0;
    for (let i = 0; i < after.length; i += 1) {
      if (matchedAfter.has(i)) continue;
      const categoryChanged = oldEntry.clause.category && after[i].clause.category
        && oldEntry.clause.category !== after[i].clause.category;
      const score = similarity(oldEntry.tokens, after[i].tokens);
      if (categoryChanged && score < CLAUSE_CATEGORY_CHANGE_THRESHOLD) continue;
      if (score > bestScore) { bestScore = score; bestIndex = i; }
    }

    if (bestIndex !== -1 && bestScore >= CLAUSE_MATCH_THRESHOLD) {
      matchedAfter.add(bestIndex);
      const newClause = after[bestIndex].clause;
      const oldClause = oldEntry.clause;
      const categoryChanged = oldClause.category !== newClause.category;
      const changedQualifiers = qualifiersChanged(oldClause.clauseText, newClause.clauseText);
      const wordingChanged = bestScore < 0.92;
      const severityChanged = oldClause.severity !== newClause.severity;

      if (severityChanged || wordingChanged || categoryChanged || changedQualifiers) {
        const rising = (SEVERITY_WEIGHT[newClause.severity] ?? 1) > (SEVERITY_WEIGHT[oldClause.severity] ?? 1);
        let significance = severityChanged
          ? (rising ? 'significant' : 'minor')
          : bestScore < 0.75 ? 'moderate' : 'minor';
        if (changedQualifiers && significance === 'minor') significance = 'moderate';
        if (categoryChanged && !wordingChanged && !changedQualifiers && !severityChanged) significance = 'minor';
        const details = [];
        if (severityChanged) details.push(`Severity ${rising ? 'increased' : 'decreased'} from ${oldClause.severity} to ${newClause.severity}.`);
        if (changedQualifiers) details.push('Qualifying language changed (such as a condition, exception, modality, deadline, or amount); review both source passages.');
        if (categoryChanged) details.push(`Classification changed from ${oldClause.category || 'unclassified'} to ${newClause.category || 'unclassified'}; this is an analysis classification change, not by itself a change in the policy's legal effect.`);
        if (wordingChanged && !changedQualifiers && !severityChanged && !categoryChanged) details.push('This clause was reworded.');
        changes.push({
          kind: categoryChanged && !wordingChanged && !changedQualifiers && !severityChanged ? 'classification' : 'clause',
          direction: severityChanged ? (rising ? 'worsened' : 'improved') : categoryChanged ? 'reclassified' : 'modified',
          significance,
          label: newClause.category ? categoryLabel(newClause.category) : 'Clause',
          detail: details.join(' '),
          before: oldClause,
          after: newClause,
        });
      }
      continue;
    }

    // No counterpart at all: the clause was dropped from the new version.
    const oldClause = oldEntry.clause;
    changes.push({
      kind: 'clause',
      direction: 'removed',
      significance: oldClause.severity === 'High' ? 'significant' : 'moderate',
      label: oldClause.category ? categoryLabel(oldClause.category) : 'Clause',
      detail: `Clause removed: "${clampText(oldClause.clauseText, 120)}"`,
      before: oldClause,
      after: null,
    });
  }

  for (let i = 0; i < after.length; i += 1) {
    if (matchedAfter.has(i)) continue;
    const clause = after[i].clause;
    changes.push({
      kind: 'clause',
      direction: 'added',
      significance: clause.severity === 'High' ? 'significant' : clause.severity === 'Medium' ? 'moderate' : 'minor',
      label: clause.category ? categoryLabel(clause.category) : 'Clause',
      detail: `New clause: "${clampText(clause.clauseText, 120)}"`,
      before: null,
      after: clause,
    });
  }
  return changes;
}

function diffRisk(oldAnalysis, newAnalysis) {
  const before = oldAnalysis?.risk;
  const after = newAnalysis?.risk;
  if (!before || !after) return [];
  const order = { Low: 1, Medium: 2, High: 3 };
  const delta = (order[after.level] ?? 2) - (order[before.level] ?? 2);
  if (delta === 0) return [];
  return [{
    kind: 'risk',
    direction: delta > 0 ? 'worsened' : 'improved',
    significance: Math.abs(delta) >= 2 ? 'significant' : 'moderate',
    label: 'Overall risk',
    detail: `Overall risk moved from ${before.level} to ${after.level}.`,
    before,
    after,
  }];
}

function diffRetention(oldAnalysis, newAnalysis) {
  const changes = [];
  const before = oldAnalysis?.retention ?? {};
  const after = newAnalysis?.retention ?? {};
  if (before.duration !== after.duration && (before.duration || after.duration)) {
    changes.push({
      kind: 'retention',
      direction: 'modified',
      significance: 'significant',
      label: 'Retention duration',
      detail: `Retention changed: "${clampText(before.duration ?? 'not stated', 120)}" -> "${clampText(after.duration ?? 'not stated', 120)}"`,
      before: before.duration ?? null,
      after: after.duration ?? null,
    });
  }
  if (before.deletionConditions !== after.deletionConditions && (before.deletionConditions || after.deletionConditions)) {
    changes.push({
      kind: 'retention',
      direction: 'modified',
      significance: 'moderate',
      label: 'Deletion conditions',
      detail: `Deletion conditions changed: "${clampText(before.deletionConditions ?? 'not stated', 120)}" -> "${clampText(after.deletionConditions ?? 'not stated', 120)}"`,
      before: before.deletionConditions ?? null,
      after: after.deletionConditions ?? null,
    });
  }
  return changes;
}

function diffDocumentMetadata(oldAnalysis, newAnalysis) {
  const before = oldAnalysis.meta ?? {};
  const after = newAnalysis.meta ?? {};
  const changes = [];
  for (const [field, label] of [['effectiveDate', 'Effective date'], ['version', 'Policy version'], ['docType', 'Document type']]) {
    if (!before[field] || !after[field] || before[field] === after[field]) continue;
    changes.push({
      kind: 'document',
      direction: 'modified',
      significance: 'minor',
      label,
      detail: `${label} metadata changed from "${clampText(String(before[field]), 80)}" to "${clampText(String(after[field]), 80)}". Verify the source document; this metadata change alone does not establish a change in legal effect.`,
      before: before[field],
      after: after[field],
    });
  }
  return changes;
}

const SIGNIFICANCE_ORDER = { significant: 0, moderate: 1, minor: 2 };

/**
 * Compares two normalized analyses.
 *
 * @param {object} oldAnalysis baseline (older version)
 * @param {object} newAnalysis current version
 * @returns {object} {
 *   changed: boolean,
 *   totalChanges: number,
 *   counts: { significant, moderate, minor },
 *   headline: string,          // e.g. "12 changes detected"
 *   summary: string,           // e.g. "3 significant, 5 moderate, 4 minor"
 *   changes: [...],            // sorted most significant first
 *   riskDelta: number,
 *   worstSignificance: string|null,
 * }
 */
export function diffAnalyses(oldAnalysis, newAnalysis) {
  if (!oldAnalysis || !newAnalysis) {
    return {
      changed: false,
      totalChanges: 0,
      counts: { significant: 0, moderate: 0, minor: 0 },
      headline: 'No comparison available',
      summary: '',
      changes: [],
      riskDelta: 0,
      worstSignificance: null,
    };
  }

  // Identical fingerprint: skip the expensive diff entirely.
  const sameFingerprint = Boolean(
    oldAnalysis.meta?.contentHash
    && oldAnalysis.meta.contentHash === newAnalysis.meta?.contentHash,
  );
  const metadataChanges = diffDocumentMetadata(oldAnalysis, newAnalysis);
  if (sameFingerprint && metadataChanges.length === 0) {
    return {
      changed: false,
      identical: true,
      totalChanges: 0,
      counts: { significant: 0, moderate: 0, minor: 0 },
      headline: 'No changes detected',
      summary: 'The normalized policy text is unchanged from the stored version.',
      changes: [],
      riskDelta: 0,
      worstSignificance: null,
    };
  }

  const changes = sameFingerprint
    ? metadataChanges
    : [
      ...metadataChanges,
      ...diffRisk(oldAnalysis, newAnalysis),
      ...diffRetention(oldAnalysis, newAnalysis),
      ...diffCategories(oldAnalysis, newAnalysis),
      ...diffClauses(oldAnalysis, newAnalysis),
    ];

  // De-duplicate: the same category change can surface from both the category
  // pass and the clause pass.
  const seen = new Set();
  const unique = changes.filter((change) => {
    const key = `${change.kind}|${change.label}|${change.direction}|${change.detail}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  unique.sort((a, b) => (SIGNIFICANCE_ORDER[a.significance] - SIGNIFICANCE_ORDER[b.significance]));

  const counts = { significant: 0, moderate: 0, minor: 0 };
  for (const change of unique) {
    if (Object.hasOwn(counts, change.significance)) counts[change.significance] += 1;
  }

  const total = unique.length;
  for (const change of unique) {
    const beforeEvidence = Array.isArray(change.before?.evidence) ? change.before.evidence : [];
    const afterEvidence = Array.isArray(change.after?.evidence) ? change.after.evidence : [];
    change.sourceEvidence = {
      before: beforeEvidence.slice(0, 4),
      after: afterEvidence.slice(0, 4),
    };
    change.changeId = sha256Hex([
      oldAnalysis.meta?.contentHash ?? '', newAnalysis.meta?.contentHash ?? '',
      change.kind, change.label, change.direction, change.detail,
    ].join('|')).slice(0, 24);
  }
  const order = { Low: 1, Medium: 2, High: 3 };
  const riskDelta = (order[newAnalysis.risk?.level] ?? 2) - (order[oldAnalysis.risk?.level] ?? 2);

  return {
    changed: total > 0,
    identical: false,
    totalChanges: total,
    counts,
    headline: `${total} change${total === 1 ? '' : 's'} detected`,
    summary: `${counts.significant} significant, ${counts.moderate} moderate, ${counts.minor} minor`,
    changes: unique,
    riskDelta,
    worstSignificance: unique.length ? unique[0].significance : null,
  };
}

/** Groups diff changes by significance for sectioned rendering. */
export function groupChangesBySignificance(result) {
  const out = { significant: [], moderate: [], minor: [] };
  for (const change of result?.changes ?? []) {
    if (Object.hasOwn(out, change.significance)) out[change.significance].push(change);
  }
  return out;
}

/** Human-readable one-line notice, used for the change notification. */
export function describeChange(result, siteLabel = 'This website') {
  if (!result?.changed) return `${siteLabel}'s policy is unchanged.`;
  const { counts } = result;
  if (counts.significant > 0) {
    return `${siteLabel}'s privacy policy changed: ${counts.significant} significant change${counts.significant === 1 ? '' : 's'}.`;
  }
  if (counts.moderate > 0) {
    return `${siteLabel}'s privacy policy changed: ${counts.moderate} moderate change${counts.moderate === 1 ? '' : 's'}.`;
  }
  return `${siteLabel}'s privacy policy was updated with minor wording changes.`;
}

