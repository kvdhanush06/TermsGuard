/**
 * Per-document history store with bounded retention.
 *
 * Keeps a per-URL timeline and the diff from the previous version so the UI
 * can show changes without recomputing them. Old entries are pruned according
 * to the configured retention window.
 */

import { migrateLegacyAnalysis } from './schema.js';
import { diffAnalyses } from './diff.js';
import { sanitizeStoredUrl } from './util.js';

export const STORAGE_KEY = 'policyHistory';
export const HISTORY_SCHEMA_VERSION = 2;
export const MAX_VERSIONS_PER_URL = 25;
export const MAX_TRACKED_URLS = 200;

/**
 * Canonical key for a document. Query strings and fragments are stripped
 * because the same policy is often served at several URLs, and tracking each
 * separately would fragment the history and defeat change detection.
 */
export function historyKey(url) {
  return sanitizeStoredUrl(url);
}

function sortVersions(versions) {
  return [...versions].sort((newer, older) => (older.capturedAt ?? 0) - (newer.capturedAt ?? 0));
}

function safeHost(url) {
  try {
    return new URL(url).hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return '';
  }
}

/** Extracts the lightweight fields the timeline UI needs. */
export function toTimelineEntry(entry) {
  return {
    capturedAt: entry.capturedAt,
    analyzedAt: entry.analysis?.meta?.analyzedAt ?? entry.capturedAt,
    version: entry.analysis?.meta?.version ?? null,
    effectiveDate: entry.analysis?.meta?.effectiveDate ?? null,
    hash: entry.analysis?.meta?.contentHash ?? '',
    risk: entry.analysis?.risk?.level ?? 'Medium',
    riskScore: entry.analysis?.risk?.score ?? null,
    docType: entry.analysis?.meta?.docType ?? 'other',
    provider: entry.analysis?.meta?.provider ?? 'unknown',
    engine: entry.analysis?.meta?.engine ?? 'remote',
    changeCount: entry.changeCount ?? 0,
    changeCounts: entry.changeCounts ?? { significant: 0, moderate: 0, minor: 0 },
    isFirst: Boolean(entry.isFirst),
  };
}

/**
 * Records a new observation of a document and returns the stored entry
 * together with the diff against the previously stored version.
 *
 * @param {object} store mutable history store (plain object, see storage.js)
 * @param {object} analysis normalized v2 analysis
 * @param {number} [now]
 */
export function recordVersion(store, analysis, now = Date.now()) {
  const sourceUrl = sanitizeStoredUrl(analysis?.meta?.url);
  const key = historyKey(sourceUrl);
  if (!key || !analysis) return { entry: null, diff: null, isNew: true };
  const safeAnalysis = {
    ...analysis,
    meta: { ...analysis.meta, url: sourceUrl },
  };

  const record = store[key] && Array.isArray(store[key].versions)
    ? { ...store[key], schemaVersion: HISTORY_SCHEMA_VERSION }
    : { schemaVersion: HISTORY_SCHEMA_VERSION, versions: [] };
  record.versions = sortVersions(record.versions);
  const previous = record.versions[0] ?? null;
  const hash = safeAnalysis.meta?.contentHash ?? '';

  // Same fingerprint already stored: nothing new to record.
  if (previous && previous.hash === hash) {
    return {
      entry: previous,
      diff: diffAnalyses(previous.analysis, safeAnalysis),
      isNew: false,
      unchanged: true,
    };
  }

  const diff = previous ? diffAnalyses(previous.analysis, safeAnalysis) : null;

  const entry = {
    capturedAt: now,
    hash,
    url: sourceUrl,
    title: safeAnalysis.meta?.title ?? '',
    version: safeAnalysis.meta?.version ?? null,
    effectiveDate: safeAnalysis.meta?.effectiveDate ?? null,
    analysis: safeAnalysis,
    changeCount: diff?.totalChanges ?? 0,
    changeCounts: diff?.counts ?? { significant: 0, moderate: 0, minor: 0 },
    isFirst: !previous,
  };

  record.versions.unshift(entry);
  record.url = sourceUrl;
  record.title = safeAnalysis.meta?.title ?? '';
  if (record.versions.length > MAX_VERSIONS_PER_URL) {
    record.versions.length = MAX_VERSIONS_PER_URL;
  }

  store[key] = record;
  return { entry, diff, isNew: !previous, unchanged: false };
}

/** All stored versions for a URL, newest first. */
export function getVersions(store, url) {
  const record = store?.[historyKey(url)];
  if (!record || !Array.isArray(record.versions)) return [];
  return sortVersions(record.versions);
}

/** The most recent stored version for a URL, or null. */
export function getLatestVersion(store, url) {
  return getVersions(store, url)[0] ?? null;
}

/** Timeline rows for a URL: version, date, hash, change count. */
export function getTimeline(store, url) {
  return getVersions(store, url).map(toTimelineEntry);
}

/** Full diff between any two stored versions of the same URL. */
export function diffVersions(store, url, olderHash, newerHash) {
  const versions = getVersions(store, url);
  const older = versions.find((entry) => entry.hash === olderHash);
  const newer = versions.find((entry) => entry.hash === newerHash);
  if (!older || !newer) return null;
  return diffAnalyses(older.analysis, newer.analysis);
}

/** Every URL currently tracked, most recently seen first. */
export function listTrackedUrls(store) {
  return Object.entries(store ?? {})
    .map(([key, record]) => ({
      key,
      url: record?.url ?? key,
      title: record?.title ?? '',
      host: safeHost(key),
      versionCount: Array.isArray(record?.versions) ? record.versions.length : 0,
      lastSeen: record?.versions?.[0]?.capturedAt ?? 0,
    }))
    .sort((a, b) => b.lastSeen - a.lastSeen);
}

/**
 * Drops the least recently seen URLs once the store exceeds its cap, so local  * storage cannot grow without bound.
 */
export function pruneStore(store, maxUrls = MAX_TRACKED_URLS, retentionDays = null, now = Date.now()) {
  const cutoff = retentionDays == null
    ? Number.NEGATIVE_INFINITY
    : now - Math.max(1, Math.min(365, Number(retentionDays) || 365)) * 24 * 60 * 60 * 1000;
  const retained = {};
  let expiredVersions = 0;
  for (const [key, record] of Object.entries(store ?? {})) {
    const versions = (record?.versions ?? []).filter((entry) => {
      const keep = Number.isFinite(entry?.capturedAt) && entry.capturedAt >= cutoff;
      if (!keep) expiredVersions += 1;
      return keep;
    });
    if (versions.length) retained[key] = { ...record, versions };
  }
  const retainedKeys = Object.keys(retained);
  if (retainedKeys.length <= maxUrls) return { store: retained, pruned: 0, expiredVersions };
  const mostRecentlySeen = retainedKeys
    .map((key) => ({ key, lastSeen: retained[key]?.versions?.[0]?.capturedAt ?? 0 }))
    .sort((first, second) => second.lastSeen - first.lastSeen);
  const keptKeys = new Set(mostRecentlySeen.slice(0, maxUrls).map(({ key }) => key));
  const prunedStore = {};
  for (const key of retainedKeys) {
    if (keptKeys.has(key)) prunedStore[key] = retained[key];
  }
  return { store: prunedStore, pruned: retainedKeys.length - keptKeys.size, expiredVersions };
}

/**
 * Repairs a store loaded from disk: migrates legacy analyses and drops any
 * entry that cannot be normalized, so a corrupt record can never crash the UI.
 */
export function sanitizeStore(storedStore) {
  const normalizedStore = {};
  if (!storedStore || typeof storedStore !== 'object' || Array.isArray(storedStore)) return normalizedStore;
  for (const [key, storedRecord] of Object.entries(storedStore)) {
    if (!storedRecord || typeof storedRecord !== 'object' || !Array.isArray(storedRecord.versions)) continue;
    const schemaVersion = storedRecord.schemaVersion == null ? 1 : Number(storedRecord.schemaVersion);
    if (!Number.isInteger(schemaVersion) || schemaVersion < 1 || schemaVersion > HISTORY_SCHEMA_VERSION) continue;
    const safeKey = sanitizeStoredUrl(key);
    if (!safeKey) continue;
    const versions = storedRecord.versions
      .map((storedEntry) => {
        const storedAnalysis = storedEntry?.analysis;
        if (!storedAnalysis || typeof storedAnalysis !== 'object') return null;

        // Preserve metadata already derived at analysis time. Re-deriving it
        // here would be wrong: the document text is deliberately not stored,
        // so a hash, version or effective date cannot be recomputed, and
        // silently blanking them would break change detection on every read.
        const meta = storedAnalysis.meta ?? {};
        const safeUrl = sanitizeStoredUrl(storedEntry.url ?? storedAnalysis.meta?.url ?? key) || safeKey;
        const analysis = migrateLegacyAnalysis(storedAnalysis, {
          url: safeUrl,
          title: meta.title ?? storedEntry.title ?? '',
          host: meta.host,
          docType: meta.docType,
          version: meta.version ?? storedEntry.version ?? null,
          effectiveDate: meta.effectiveDate ?? storedEntry.effectiveDate ?? null,
          contentHash: meta.contentHash || storedEntry.hash || '',
          analyzedAt: meta.analyzedAt ?? storedEntry.capturedAt,
          provider: meta.provider,
          providerLabel: meta.providerLabel,
          engine: meta.engine,
        });
        if (!analysis) return null;

        return {
          ...storedEntry,
          analysis,
          hash: analysis.meta?.contentHash || storedEntry.hash || '',
        };
      })
      .filter(Boolean);
    if (versions.length === 0) continue;
    const normalizedVersions = versions.map((entry) => ({
      ...entry,
      url: safeKey,
      analysis: { ...entry.analysis, meta: { ...entry.analysis.meta, url: safeKey } },
    }));
    const existingRecord = normalizedStore[safeKey];
    normalizedStore[safeKey] = {
      ...storedRecord,
      schemaVersion: HISTORY_SCHEMA_VERSION,
      url: safeKey,
      versions: sortVersions([...(existingRecord?.versions ?? []), ...normalizedVersions])
        .slice(0, MAX_VERSIONS_PER_URL),
    };
  }
  return normalizedStore;
}
