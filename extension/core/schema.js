/**
 * Analysis schema, validation and normalization.
 *
 * Guarantees that every consumer — popup, report, trust profile, diff engine —
 * receives the same shape, no matter which provider produced it or whether the
 * local heuristic analyzer was used.
 *
 * A normalized analysis looks like:
 *   {
 *     meta:      { url, title, host, docType, version, effectiveDate,
 *                  contentHash, analyzedAt, provider, providerLabel, engine },
 *     summary:   string,
 *     careAbout: [{ title, detail, severity }],
 *     risk:      { level: 'Low'|'Medium'|'High', score: 0..100, rationale },
 *     categories:{ <leafId>: { present, severity, detail, evidence: [] } },
 *     clauses:   [{ id, category, clauseText, plainEnglish, whyItMatters,
 *                   userImpact, severity, evidence: [] }],
 *     keyPoints: string[],
 *     redFlags:  string[],
 *     retention: { duration, deletionConditions },
 *   }
 */

import {
  SCHEMA_VERSION, MAX_CLAUSES, clampText, normalizeWhitespace, uniq, sanitizeStoredUrl,
} from './util.js';
import { CATEGORY_IDS, isCategoryId, emptyCategories } from './taxonomy.js';
import { contentHash, detectVersion, detectEffectiveDate, detectDocType, fingerprintAlgorithm } from './hash.js';
import { verifyEvidenceSpan } from './evidence.js';

export const RISK_LEVELS = Object.freeze(['Low', 'Medium', 'High']);
export const SEVERITIES = Object.freeze(['High', 'Medium', 'Low']);

const MAX_SUMMARY_CHARS = 6000;
const MAX_CLAUSE_CHARS = 600;
const MAX_DETAIL_CHARS = 600;
const MAX_LIST_ITEMS = 40;
const MAX_EVIDENCE = 4;

export function asString(value, max) {
  if (typeof value === 'string') return clampText(value, max);
  if (typeof value === 'number' || typeof value === 'boolean') return clampText(String(value), max);
  return '';
}

export function asStringArray(value, max, maxChars) {
  if (!Array.isArray(value)) return [];
  return uniq(value.map((item) => asString(item, maxChars)).filter(Boolean)).slice(0, max);
}

export function asSeverity(value, fallback = 'Low') {
  if (typeof value !== 'string') return fallback;
  const match = value.trim().toLowerCase();
  if (match === 'high' || match === 'critical' || match === 'severe') return 'High';
  if (match === 'medium' || match === 'moderate') return 'Medium';
  if (match === 'low' || match === 'minor' || match === 'info') return 'Low';
  return fallback;
}

export function asRiskLevel(value) {
  if (typeof value === 'string') {
    const match = value.trim().toLowerCase();
    const found = RISK_LEVELS.find((level) => level.toLowerCase() === match);
    if (found) return found;
  }
  return 'Medium';
}

export function asScore(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  if (num >= 0 && num <= 1) return Math.round(num * 100);
  if (num > 1 && num <= 100) return Math.round(num);
  return null;
}

function asTimestamp(value) {
  const num = Number(value);
  if (Number.isFinite(num) && num > 0) return Math.round(num);
  return Date.now();
}

/** Derives a 0-100 risk score from the level when the model omitted one. */
export function deriveScore(level) {
  if (level === 'High') return 75;
  if (level === 'Medium') return 45;
  return 15;
}


export function emptyAnalysis(overrides = {}) {
  const meta = {
    url: '',
    requestedUrl: '',
    finalUrl: '',
    canonicalUrl: null,
    title: '',
    host: '',
    retrievedAt: null,
    language: '',
    jurisdiction: null,
    jurisdictionConfidence: null,
    extractionMethod: 'unknown',
    extractionVersion: 'unknown',
    docType: 'other',
    version: null,
    effectiveDate: null,
    contentHash: '',
    analyzedAt: Date.now(),
    provider: 'none',
    providerLabel: 'None',
    engine: 'none',
    contentChars: 0,
    fingerprintAlgorithm: 'sha-256',
    ...overrides,
  };
  return {
    schemaVersion: SCHEMA_VERSION,
    extraction: { complete: true, analyzedChars: 0, sourceChars: 0, omittedChars: 0, reason: null },
    meta,
    summary: '',
    careAbout: [],
    risk: { level: 'Medium', score: 45, rationale: '' },
    categories: emptyCategories(),
    clauses: [],
    keyPoints: [],
    redFlags: [],
    retention: { duration: null, deletionConditions: null },
  };
}

function normalizeEvidence(rawEvidence, sourceText, preserveStored = false) {
  if (!Array.isArray(rawEvidence)) return [];
  const out = [];
  for (const item of rawEvidence.slice(0, MAX_EVIDENCE)) {
    const quote = typeof item === 'string' ? item : item?.quote;
    if (typeof quote !== 'string' || !quote.trim()) continue;
    const verified = sourceText ? verifyEvidenceSpan(sourceText, {
      quote,
      start: typeof item === 'object' ? item.start : undefined,
      end: typeof item === 'object' ? item.end : undefined,
    }) : null;
    if (sourceText && !verified?.valid) continue;
    const storedValid = preserveStored && typeof item === 'object'
      && Number.isInteger(item.start) && Number.isInteger(item.end) && item.end > item.start
      && /^[a-f0-9]{64}$/i.test(item.sourceHash ?? '')
      && String(item.quality ?? '').includes('analyzed-text');
    out.push(verified?.valid
      ? { quote: verified.quote, start: verified.start, end: verified.end, sourceHash: verified.sourceHash, quality: verified.quality }
      : storedValid
        ? { quote: asString(quote, 300), start: item.start, end: item.end, sourceHash: item.sourceHash, quality: item.quality }
      : { quote: asString(quote, 300), start: null, end: null, sourceHash: '', quality: 'unverified' });
  }
  return out;
}

function normalizeCategories(raw, sourceText, preserveStored) {
  const out = emptyCategories();
  if (!raw || typeof raw !== 'object') return out;

  const consider = (id, entry) => {
    if (!isCategoryId(id) || !entry || typeof entry !== 'object') return;
    const evidence = normalizeEvidence(entry.evidence, sourceText, preserveStored);
    const detail = asString(entry.detail, MAX_DETAIL_CHARS);
    const present = entry.present === true
      || (entry.present === undefined && Boolean(detail || evidence.length));
    if (!present) return;
    out[id] = {
      present: true,
      severity: asSeverity(entry.severity, 'Low'),
      detail,
      evidence,
    };
  };

  // Accepts both { personal_data: {...} } and [ { id, ... } ] shapes.
  for (const [id, entry] of Object.entries(raw)) {
    if (id === 'categories' && entry && typeof entry === 'object' && !Array.isArray(entry)) {
      for (const [innerId, inner] of Object.entries(entry)) consider(innerId, inner);
    } else {
      consider(id, entry);
    }
  }
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (entry && typeof entry === 'object') consider(entry.id || entry.category, entry);
    }
  }
  return out;
}

function normalizeClauses(raw, sourceText, preserveStored) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const clauseText = asString(entry.clauseText ?? entry.text ?? entry.clause, MAX_CLAUSE_CHARS);
    if (!clauseText) continue;
    out.push({
      id: asString(entry.id, 60) || `clause-${out.length + 1}`,
      category: isCategoryId(entry.category) ? entry.category : null,
      clauseText,
      plainEnglish: asString(entry.plainEnglish, MAX_DETAIL_CHARS),
      whyItMatters: asString(entry.whyItMatters, MAX_DETAIL_CHARS),
      userImpact: asString(entry.userImpact, MAX_DETAIL_CHARS),
      severity: asSeverity(entry.severity, 'Low'),
      evidence: normalizeEvidence(entry.evidence, sourceText, preserveStored),
    });
    if (out.length >= MAX_CLAUSES) break;
  }
  return out;
}

function normalizeCareAbout(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    if (!entry) continue;
    if (typeof entry === 'string') {
      const text = asString(entry, MAX_DETAIL_CHARS);
      if (text) out.push({ title: text, detail: '', severity: 'Low' });
      continue;
    }
    if (typeof entry !== 'object') continue;
    const title = asString(entry.title, 200);
    const detail = asString(entry.detail, MAX_DETAIL_CHARS);
    if (!title && !detail) continue;
    out.push({ title: title || detail, detail, severity: asSeverity(entry.severity, 'Low') });
    if (out.length >= MAX_LIST_ITEMS) break;
  }
  return out;
}

function normalizeRetention(raw) {
  if (!raw || typeof raw !== 'object') return { duration: null, deletionConditions: null };
  return {
    duration: asString(raw.duration, 300) || null,
    deletionConditions: asString(raw.deletionConditions ?? raw.deletion, 400) || null,
  };
}

/**
 * Coerces an arbitrary model response into a valid, complete analysis.
 * Never throws — a malformed field degrades to a safe default so a
 * partially-broken provider response can still show the user something.
 */
export function normalizeAnalysis(raw, context = {}) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const storedMeta = context.preserveStoredEvidence && source.meta && typeof source.meta === 'object'
    ? source.meta
    : {};
  const base = emptyAnalysis();

  const url = asString(context.url ?? source.url, 2048);
  const title = asString(context.title ?? source.title, 500);
  const text = context.text ?? source.text ?? '';

  base.meta = {
    ...base.meta,
    url,
    requestedUrl: sanitizeStoredUrl(context.requestedUrl ?? storedMeta.requestedUrl ?? url),
    finalUrl: sanitizeStoredUrl(context.finalUrl ?? storedMeta.finalUrl ?? url),
    canonicalUrl: sanitizeStoredUrl(context.canonicalUrl ?? storedMeta.canonicalUrl) || null,
    title,
    host: context.host || base.meta.host,
    retrievedAt: normalizeUtcTimestamp(context.retrievedAt ?? storedMeta.retrievedAt),
    language: asString(context.language ?? storedMeta.language, 35),
    jurisdiction: asString(context.jurisdiction ?? storedMeta.jurisdiction, 80) || null,
    jurisdictionConfidence: normalizeConfidence(context.jurisdictionConfidence ?? storedMeta.jurisdictionConfidence),
    extractionMethod: asString(context.extractionMethod ?? storedMeta.extractionMethod, 80) || 'unknown',
    extractionVersion: asString(context.extractionVersion ?? storedMeta.extractionVersion, 40) || 'unknown',
    docType: context.docType || source.docType || detectDocType(url, title, text),
    version: context.version ?? source.version ?? detectVersion(text),
    effectiveDate: context.effectiveDate ?? source.effectiveDate ?? detectEffectiveDate(text),
    contentHash: context.contentHash || source.contentHash || (text ? contentHash(text) : ''),
    analyzedAt: Number.isFinite(Number(context.analyzedAt ?? source.analyzedAt))
      ? Math.round(Number(context.analyzedAt ?? source.analyzedAt))
      : Date.now(),
    provider: context.provider || source.provider || 'unknown',
    providerLabel: context.providerLabel || source.providerLabel || 'Unknown provider',
    engine: context.engine || source.engine || 'remote',
    contentChars: text.length,
    analyzerVersion: '2.1.0',
    fingerprintAlgorithm: fingerprintAlgorithm(context.contentHash || source.contentHash || base.meta.contentHash),
  };

  const extraction = context.extraction ?? source.extraction ?? base.extraction;
  base.extraction = extraction && typeof extraction === 'object'
    ? {
      complete: extraction.complete === true,
      analyzedChars: Math.max(0, Math.min(text.length || Number(extraction.analyzedChars) || 0, Number(extraction.analyzedChars) || text.length)),
      sourceChars: Math.max(0, Number(extraction.sourceChars) || text.length),
      omittedChars: Math.max(0, Number(extraction.omittedChars) || 0),
      reason: asString(extraction.reason, 100) || null,
    }
    : { complete: true, analyzedChars: text.length, sourceChars: text.length, omittedChars: 0, reason: null };

  base.summary = asString(source.summary, MAX_SUMMARY_CHARS);
  base.careAbout = normalizeCareAbout(source.careAbout);
  base.categories = normalizeCategories(source.categories, text, context.preserveStoredEvidence === true);
  base.clauses = normalizeClauses(source.clauses, text, context.preserveStoredEvidence === true);
  // Accept both camelCase (v2) and snake_case (v1 / model-drift) spellings.
  base.keyPoints = asStringArray(source.keyPoints ?? source.key_points, MAX_LIST_ITEMS, 400);
  base.redFlags = asStringArray(source.redFlags ?? source.red_flags, MAX_LIST_ITEMS, 400);
  base.retention = normalizeRetention(source.retention);

  const rawRisk = source.risk && typeof source.risk === 'object' ? source.risk : source;
  const level = asRiskLevel(rawRisk.level ?? rawRisk.risk_level ?? source.risk_level);
  base.risk = {
    level,
    score: asScore(rawRisk.score) ?? deriveScore(level),
    rationale: asString(rawRisk.rationale, 800),
  };

  // Mirror a category's detail into retention when the model left it unset.
  if (!base.retention.duration && base.categories.retention_duration?.present) {
    base.retention.duration = base.categories.retention_duration.detail
      || 'Stated but not quantified';
  }
  if (!base.retention.deletionConditions && base.categories.deletion_conditions?.present) {
    base.retention.deletionConditions = base.categories.deletion_conditions.detail
      || 'Stated but not specific';
  }

  return base;
}

function normalizeUtcTimestamp(value) {
  const timestamp = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(timestamp) && timestamp > 0 && timestamp <= Date.now() + 60_000
    ? new Date(timestamp).toISOString()
    : null;
}

function normalizeConfidence(value) {
  const confidence = Number(value);
  return Number.isFinite(confidence) && confidence >= 0 && confidence <= 1 ? confidence : null;
}

/**
 * Backwards-compatible bridge: converts a v1 flat analysis
 * ({summary, key_points, risk_level, red_flags}) into the v2 schema so
 * pre-existing history entries stay usable after an upgrade.
 */
export function migrateLegacyAnalysis(raw, context = {}) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.schemaVersion === SCHEMA_VERSION) {
    const migrated = normalizeAnalysis(raw, { ...context, preserveStoredEvidence: true });
    if (!context.contentHash && typeof raw.meta?.contentHash === 'string') {
      migrated.meta.contentHash = raw.meta.contentHash;
      migrated.meta.fingerprintAlgorithm = fingerprintAlgorithm(raw.meta.contentHash);
    }
    return migrated;
  }
  return normalizeAnalysis({
    summary: raw.summary,
    keyPoints: raw.key_points,
    redFlags: raw.red_flags,
    risk: { level: raw.risk_level },
  }, context);
}

export function isValidAnalysis(value) {
  return Boolean(
    value
    && typeof value === 'object'
    && value.schemaVersion === SCHEMA_VERSION
    && typeof value.summary === 'string'
    && Array.isArray(value.clauses)
    && Array.isArray(value.redFlags)
    && value.risk
    && RISK_LEVELS.includes(value.risk.level)
    && value.categories
    && value.extraction
    && typeof value.extraction.complete === 'boolean'
    && CATEGORY_IDS.every((id) => value.categories[id] && typeof value.categories[id] === 'object'),
  );
}

export function isLegacyAnalysis(value) {
  return Boolean(
    value
    && typeof value === 'object'
    && value.schemaVersion !== SCHEMA_VERSION
    && (Array.isArray(value.key_points) || Array.isArray(value.red_flags)),
  );
}

export function analysisWordCount(analysis) {
  return normalizeWhitespace(analysis?.summary ?? '').split(/\s+/).filter(Boolean).length;
}
