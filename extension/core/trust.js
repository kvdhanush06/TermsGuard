/**
 * Website trust profile.
 *
 * Aggregates every analysis TermsGuard holds for one website into a single
 * profile:
 *
 *   Website
 *   +-- Terms
 *   +-- Privacy
 *   +-- Cookies
 *   +-- Trackers
 *   +-- Data collection
 *   +-- Risk areas
 *   +-- Policy history
 *
 * The profile is keyed by host, not by URL, so the Terms page and the Privacy
 * page of the same site roll up into one entity.
 */

import { CATEGORY_GROUPS, CATEGORY_IDS, HIGH_IMPACT_CATEGORY_IDS, categoryLabel } from './taxonomy.js';
import { DOC_TYPES, DOC_TYPE_LABELS } from './hash.js';
import { getTimeline, listTrackedUrls } from './history.js';
import { hostOf } from './util.js';

const SEVERITY_WEIGHT = { High: 3, Medium: 2, Low: 1 };
const RISK_ORDER = { Low: 1, Medium: 2, High: 3 };

/** Document types that map onto a named slot in the trust profile. */
const SLOT_BY_DOC_TYPE = {
  [DOC_TYPES.TERMS]: 'terms',
  [DOC_TYPES.PRIVACY]: 'privacy',
  [DOC_TYPES.COOKIES]: 'cookies',
  [DOC_TYPES.EULA]: 'eula',
  [DOC_TYPES.REFUND]: 'refund',
  [DOC_TYPES.SUBPROCESSOR]: 'subprocessors',
};

const ALL_RIGHTS = ['access', 'delete', 'correct', 'export', 'opt_out'];

/**
 * Builds the trust profile for one host.
 *
 * @param {object} store policy history store
 * @param {string} host e.g. "example.com"
 * @param {object} [trackers] optional cookie/tracker scan result
 */
export function buildTrustProfile(store, host, trackers = null) {
  const normalizedHost = String(host ?? '').toLowerCase().replace(/^www\./, '');
  const records = Object.values(store ?? {}).filter((r) => hostOf(r?.url ?? '') === normalizedHost);

  const documents = {};
  const allCategories = {};
  const allClauses = [];
  const history = [];

  for (const record of records) {
    for (const entry of record.versions ?? []) {
      const analysis = entry.analysis;
      if (!analysis) continue;
      const docType = analysis.meta?.docType ?? 'other';
      const slot = SLOT_BY_DOC_TYPE[docType] ?? 'other';
      const risk = analysis.risk?.level ?? 'Medium';

      // Keep the highest-risk analysis per document slot.
      const existing = documents[slot];
      if (!existing || (RISK_ORDER[risk] ?? 2) > (RISK_ORDER[existing.risk] ?? 2)) {
        documents[slot] = {
          slot,
          docType,
          label: DOC_TYPE_LABELS[docType] ?? 'Legal Document',
          url: analysis.meta?.url ?? entry.url,
          title: analysis.meta?.title ?? '',
          risk,
          riskScore: analysis.risk?.score ?? null,
          summary: analysis.summary ?? '',
          version: analysis.meta?.version ?? null,
          effectiveDate: analysis.meta?.effectiveDate ?? null,
          contentHash: analysis.meta?.contentHash ?? '',
          analyzedAt: analysis.meta?.analyzedAt ?? entry.capturedAt,
          engine: analysis.meta?.engine ?? 'remote',
          extraction: analysis.extraction ?? null,
        };
      }

      history.push({
        url: analysis.meta?.url ?? entry.url,
        docType,
        version: analysis.meta?.version ?? null,
        effectiveDate: analysis.meta?.effectiveDate ?? null,
        hash: analysis.meta?.contentHash ?? '',
        capturedAt: entry.capturedAt,
        changeCount: entry.changeCount ?? 0,
        changeCounts: entry.changeCounts ?? { significant: 0, moderate: 0, minor: 0 },
        risk,
      });

      for (const [id, bucket] of Object.entries(analysis.categories ?? {})) {
        if (!bucket?.present) continue;
        const current = allCategories[id];
        if (!current || (SEVERITY_WEIGHT[bucket.severity] ?? 1) > (SEVERITY_WEIGHT[current.severity] ?? 1)) {
          allCategories[id] = {
            id,
            label: categoryLabel(id),
            severity: bucket.severity,
            detail: bucket.detail,
            evidence: bucket.evidence ?? [],
            docType,
          };
        }
      }

      for (const clause of analysis.clauses ?? []) {
        allClauses.push({ ...clause, docType, sourceUrl: analysis.meta?.url });
      }
    }
  }

  history.sort((a, b) => b.capturedAt - a.capturedAt);
  const presentIds = CATEGORY_IDS.filter((id) => allCategories[id]);
  const riskLevels = Object.values(documents).map((doc) => doc.risk);

  return {
    host: normalizedHost,
    generatedAt: Date.now(),
    documentCount: Object.keys(documents).length,
    versionCount: history.length,
    documents,
    hasTerms: Boolean(documents.terms),
    hasPrivacy: Boolean(documents.privacy),
    hasCookies: Boolean(documents.cookies),
    trackers: normalizeTrackers(trackers),
    categories: allCategories,
    categoryIds: presentIds,
    groups: CATEGORY_GROUPS.map((group) => {
      const hits = group.items.filter((item) => allCategories[item.id]);
      return {
        id: group.id,
        label: group.label,
        description: group.description,
        count: hits.length,
        total: group.items.length,
        items: hits.map((item) => allCategories[item.id]),
      };
    }),
    riskAreas: presentIds
      .filter((id) => allCategories[id].severity === 'High' || HIGH_IMPACT_CATEGORY_IDS.includes(id))
      .map((id) => allCategories[id])
      .sort((a, b) => (SEVERITY_WEIGHT[b.severity] ?? 0) - (SEVERITY_WEIGHT[a.severity] ?? 0)),
    rights: ALL_RIGHTS.filter((id) => allCategories[id])
      .map((id) => ({ id, label: categoryLabel(id), severity: allCategories[id].severity })),
    missingRights: ALL_RIGHTS.filter((id) => !allCategories[id]).map((id) => categoryLabel(id)),
    clauses: allClauses.sort((a, b) => (SEVERITY_WEIGHT[b.severity] ?? 0) - (SEVERITY_WEIGHT[a.severity] ?? 0)),
    history,
    overallRisk: riskLevels.length
      ? riskLevels.reduce((worst, level) => ((RISK_ORDER[level] ?? 2) > (RISK_ORDER[worst] ?? 0) ? level : worst), 'Low')
      : null,
  };
}

function normalizeTrackers(trackers) {
  if (!trackers) return { scanned: false, count: 0, categories: [], vendors: [] };
  return {
    scanned: true,
    count: Number(trackers.count) || (trackers.vendors?.length ?? 0),
    categories: Array.isArray(trackers.categories) ? trackers.categories : [],
    vendors: Array.isArray(trackers.vendors) ? trackers.vendors.slice(0, 50) : [],
  };
}

/** Every host TermsGuard has data for, with a one-line summary. */
export function listTrustProfiles(store) {
  const byHost = new Map();
  for (const item of listTrackedUrls(store)) {
    if (!item.host) continue;
    if (!byHost.has(item.host)) {
      byHost.set(item.host, { host: item.host, lastSeen: 0, documentUrls: 0 });
    }
    const entry = byHost.get(item.host);
    entry.lastSeen = Math.max(entry.lastSeen, item.lastSeen);
    entry.documentUrls += 1;
  }
  return [...byHost.values()].sort((a, b) => b.lastSeen - a.lastSeen);
}

/**
 * Compares a site's trust profile over time, newest version against oldest,
 * so the UI can show "this site became more permissive".
 */
export function trustProfileTrend(store, url) {
  const timeline = getTimeline(store, url);
  if (timeline.length < 2) return null;
  return {
    oldest: timeline[timeline.length - 1],
    newest: timeline[0],
    riskDelta: (RISK_ORDER[timeline[0].risk] ?? 2) - (RISK_ORDER[timeline[timeline.length - 1].risk] ?? 2),
  };
}
