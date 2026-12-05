/**
 * Centralised extension data store.
 *
 * Handles reads and writes for extension state. Raw document text is never
 * persisted — only the extracted analysis, a fingerprint, and a normalized
 * URL make it into storage.
 *
 * Local by default: chrome.storage.local only, with no sync, server, or
 * telemetry. Settings always record which provider ran and whether the run
 * was local, so the UI can answer "who saw this document?".
 *
 * Everything in storage can be removed, and "delete everything" is a single
 * documented call.
 */

import { sanitizeStore, STORAGE_KEY, pruneStore } from './history.js';
import { hostOf, isHttpUrl, sanitizeStoredUrl } from './util.js';

export const SETTINGS_KEY = 'settings';
export const THEME_KEY = 'prefs';

/** Legacy v1 key shape: analyses stored directly under the raw URL; removed by deleteAllData. */
export const LEGACY_URL_PREFIX = 'http';

/** Default user settings. localOnly keeps every document on the device. */
export const DEFAULT_SETTINGS = Object.freeze({
  providerOrder: ['groq'],
  apiKeys: {},
  models: {},
  providerConsents: {},
  localOnly: false,
  notifyOnChange: true,
  notifyOnHighRisk: true,
  autoAnalyze: false,
  highlightPage: true,
  retentionDays: 90,
});

const storageGet = (keys) => new Promise((resolve) => chrome.storage.local.get(keys, resolve));
const storageSet = (items) => new Promise((resolve) => chrome.storage.local.set(items, resolve));
const storageRemove = (keys) => new Promise((resolve) => chrome.storage.local.remove(keys, resolve));

/** Reads settings, merging over defaults and discarding malformed values. */
export async function getSettings() {
  try {
    const stored = await storageGet(SETTINGS_KEY);
    const raw = stored?.[SETTINGS_KEY];
    if (!raw || typeof raw !== 'object') return { ...DEFAULT_SETTINGS };
    return sanitizeSettings(raw);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export async function saveSettings(patch) {
  const next = sanitizeSettings({ ...(await getSettings()), ...patch });
  await storageSet({ [SETTINGS_KEY]: next });
  return next;
}

/** Coerces stored settings into a valid, bounded shape. */
export function sanitizeSettings(raw) {
  const out = { ...DEFAULT_SETTINGS };

  if (Array.isArray(raw.providerOrder)) {
    out.providerOrder = raw.providerOrder.filter((id) => typeof id === 'string').slice(0, 8);
  }
  if (out.providerOrder.length === 0) out.providerOrder = [...DEFAULT_SETTINGS.providerOrder];

  if (raw.apiKeys && typeof raw.apiKeys === 'object') {
    for (const [id, key] of Object.entries(raw.apiKeys)) {
      if (typeof key === 'string' && key.trim()) out.apiKeys[id] = key.trim().slice(0, 300);
    }
  }
  if (raw.models && typeof raw.models === 'object') {
    for (const [id, model] of Object.entries(raw.models)) {
      if (typeof model === 'string' && model.trim()) out.models[id] = model.trim().slice(0, 120);
    }
  }
  if (raw.providerConsents && typeof raw.providerConsents === 'object') {
    for (const id of ['groq', 'openai', 'gemini']) {
      const consent = raw.providerConsents[id];
      const grantedAt = Number(consent?.grantedAt);
      if (consent?.version === 1 && Number.isFinite(grantedAt) && grantedAt > 0 && grantedAt <= Date.now()) {
        out.providerConsents[id] = { version: 1, grantedAt: Math.round(grantedAt) };
      }
    }
  }
  for (const flag of ['localOnly', 'notifyOnChange', 'notifyOnHighRisk', 'autoAnalyze', 'highlightPage']) {
    if (typeof raw[flag] === 'boolean') out[flag] = raw[flag];
  }
  const days = Number(raw.retentionDays);
  if (Number.isFinite(days) && days > 0) out.retentionDays = Math.min(365, Math.round(days));

  return out;
}

/** Reads and repairs the policy history store. */
export async function getHistoryStore() {
  try {
    const stored = await storageGet(STORAGE_KEY);
    const repaired = sanitizeStore(stored?.[STORAGE_KEY]);
    const settings = await getSettings();
    const pruned = pruneStore(repaired, undefined, settings.retentionDays);
    if (JSON.stringify(pruned.store) !== JSON.stringify(stored?.[STORAGE_KEY] ?? {})) {
      await saveHistoryStore(pruned.store);
    }
    return pruned.store;
  } catch {
    return {};
  }
}

export async function saveHistoryStore(store) {
  await storageSet({ [STORAGE_KEY]: store ?? {} });
}

function canonicalPath(url) {
  return sanitizeStoredUrl(url);
}

/** Latest analysis for a URL, or null when the URL was never analyzed. */
export async function getAnalysisForUrl(url) {
  if (!isHttpUrl(url)) return null;
  const store = await getHistoryStore();
  const record = store[canonicalPath(url)];
  return record?.versions?.[0]?.analysis ?? null;
}

/** Every analysis TermsGuard holds, newest first, flattened for pickers. */
export async function getAllAnalyses() {
  const store = await getHistoryStore();
  const out = [];
  for (const record of Object.values(store)) {
    for (const entry of record.versions ?? []) {
      if (!entry.analysis) continue;
      out.push({
        url: sanitizeStoredUrl(entry.analysis.meta?.url ?? record.url),
        title: entry.analysis.meta?.title ?? record.title ?? '',
        host: hostOf(entry.analysis.meta?.url ?? record.url),
        capturedAt: entry.capturedAt,
        risk: entry.analysis.risk?.level ?? 'Medium',
        docType: entry.analysis.meta?.docType ?? 'other',
        analysis: entry.analysis,
      });
    }
  }
  return out.sort((a, b) => b.capturedAt - a.capturedAt);
}

/** Deletes the stored record for a single URL. */
export async function deleteUrl(url) {
  const store = await getHistoryStore();
  const key = canonicalPath(url);
  if (!store[key]) return false;
  delete store[key];
  await saveHistoryStore(store);
  return true;
}

/** A portable local export with credentials stripped from every source URL. */
export async function exportLocalData() {
  const history = await getHistoryStore();
  const settings = await getSettings();
  const safeHistory = {};
  for (const [key, record] of Object.entries(history)) {
    const safeKey = sanitizeStoredUrl(key);
    if (!safeKey) continue;
    safeHistory[safeKey] = {
      ...record,
      url: sanitizeStoredUrl(record.url ?? key),
      versions: record.versions.map((entry) => ({
        ...entry,
        url: sanitizeStoredUrl(entry.url ?? key),
        analysis: entry.analysis ? {
          ...entry.analysis,
          meta: { ...entry.analysis.meta, url: sanitizeStoredUrl(entry.analysis.meta?.url ?? key) },
        } : null,
      })),
    };
  }
  const { apiKeys: _keys, ...safeSettings } = settings;
  return { schemaVersion: 1, exportedAt: Date.now(), history: safeHistory, settings: safeSettings };
}

/**  * Removes every trace of stored data, including the legacy v1 keys
 * that held analyses under raw URLs. Used by "Delete all data" in options.
 */
export async function deleteAllData() {
  const all = await new Promise((resolve) => chrome.storage.local.get(null, resolve));
  const removable = Object.keys(all ?? {}).filter(
    (key) => key === STORAGE_KEY || key === SETTINGS_KEY || key === THEME_KEY || key.startsWith(LEGACY_URL_PREFIX),
  );
  if (removable.length) await storageRemove(removable);
  return removable;
}

/** Approximate size of stored data, for the privacy readout in options. */
export async function getStorageFootprint() {
  const all = await new Promise((resolve) => chrome.storage.local.get(null, resolve));
  let bytes = 0;
  for (const [key, value] of Object.entries(all ?? {})) {
    bytes += key.length + JSON.stringify(value ?? null).length;
  }
  return {
    bytes,
    keys: Object.keys(all ?? {}).length,
    documents: Object.keys(all?.[STORAGE_KEY] ?? {}).length,
  };
}

