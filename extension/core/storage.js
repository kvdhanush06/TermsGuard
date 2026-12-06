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
 * `deleteAllData` removes every managed key with one storage operation.
 */

import { sanitizeStore, STORAGE_KEY, pruneStore } from './history.js';
import { hostOf, isHttpUrl, sanitizeStoredUrl } from './util.js';

export const SETTINGS_KEY = 'settings';
export const THEME_KEY = 'prefs';
export const SETTINGS_SCHEMA_VERSION = 2;

/** Legacy v1 key shape: analyses stored directly under the raw URL; removed by deleteAllData. */
export const LEGACY_URL_PREFIX = 'http';

/** Default user settings. localOnly keeps every document on the device. */
export const DEFAULT_SETTINGS = Object.freeze({
  schemaVersion: SETTINGS_SCHEMA_VERSION,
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

const getStorageValues = (keys) => new Promise((resolve, reject) => {
  chrome.storage.local.get(keys, (result) => {
    const lastError = chrome.runtime?.lastError;
    if (lastError) {
      const error = new Error(`Browser storage read failed: ${String(lastError.message ?? lastError)}`);
      error.code = 'STORAGE_READ_FAILED';
      reject(error);
      return;
    }
    resolve(result);
  });
});
const setStorageValues = (items) => new Promise((resolve, reject) => {
  chrome.storage.local.set(items, () => {
    const lastError = chrome.runtime?.lastError;
    if (lastError) {
      const message = String(lastError.message ?? lastError);
      const isQuota = /quota|bytes|exceed/i.test(message);
      const error = new Error(isQuota
        ? 'Browser storage quota exceeded; this analysis was not saved. Remove old history or export then delete stored data.'
        : `Browser storage write failed: ${message}`);
      error.code = isQuota ? 'STORAGE_QUOTA_EXCEEDED' : 'STORAGE_WRITE_FAILED';
      reject(error);
      return;
    }
    resolve();
  });
});
const removeStorageValues = (keys) => new Promise((resolve, reject) => chrome.storage.local.remove(keys, () => {
  const lastError = chrome.runtime?.lastError;
  if (lastError) {
    const error = new Error(`Browser storage delete failed: ${String(lastError.message ?? lastError)}`);
    error.code = 'STORAGE_REMOVE_FAILED';
    reject(error);
    return;
  }
  resolve();
}));
let historyMutationQueue = Promise.resolve();

/** Reads settings, merging over defaults and discarding malformed values. */
export async function getSettings() {
  const stored = await getStorageValues(SETTINGS_KEY);
  const raw = stored?.[SETTINGS_KEY];
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_SETTINGS };
  return sanitizeSettings(raw);
}

export async function saveSettings(patch) {
  const next = sanitizeSettings({ ...(await getSettings()), ...patch });
  await setStorageValues({ [SETTINGS_KEY]: next });
  return next;
}

/** Coerces stored settings into a valid, bounded shape. */
export function sanitizeSettings(storedSettings = {}) {
  if (!storedSettings || typeof storedSettings !== 'object' || Array.isArray(storedSettings)) {
    storedSettings = {};
  }
  const settings = { ...DEFAULT_SETTINGS };

  const schemaVersion = Number(storedSettings.schemaVersion ?? 1);
  if (!Number.isInteger(schemaVersion) || schemaVersion < 1 || schemaVersion > SETTINGS_SCHEMA_VERSION) {
    return { ...DEFAULT_SETTINGS };
  }

  if (Array.isArray(storedSettings.providerOrder)) {
    settings.providerOrder = storedSettings.providerOrder
      .filter((id) => typeof id === 'string')
      .slice(0, 8);
  }
  if (settings.providerOrder.length === 0) {
    settings.providerOrder = [...DEFAULT_SETTINGS.providerOrder];
  }

  if (storedSettings.apiKeys && typeof storedSettings.apiKeys === 'object') {
    for (const [id, key] of Object.entries(storedSettings.apiKeys)) {
      if (typeof key === 'string' && key.trim()) settings.apiKeys[id] = key.trim().slice(0, 300);
    }
  }
  if (storedSettings.models && typeof storedSettings.models === 'object') {
    for (const [id, model] of Object.entries(storedSettings.models)) {
      if (typeof model === 'string' && model.trim()) settings.models[id] = model.trim().slice(0, 120);
    }
  }
  if (storedSettings.providerConsents && typeof storedSettings.providerConsents === 'object') {
    for (const id of ['groq', 'openai', 'gemini']) {
      const consent = storedSettings.providerConsents[id];
      const grantedAt = Number(consent?.grantedAt);
      if (consent?.version === 1 && Number.isFinite(grantedAt) && grantedAt > 0 && grantedAt <= Date.now()) {
        settings.providerConsents[id] = { version: 1, grantedAt: Math.round(grantedAt) };
      }
    }
  }
  for (const flag of ['localOnly', 'notifyOnChange', 'notifyOnHighRisk', 'autoAnalyze', 'highlightPage']) {
    if (typeof storedSettings[flag] === 'boolean') settings[flag] = storedSettings[flag];
  }
  const retentionDays = Number(storedSettings.retentionDays);
  if (Number.isFinite(retentionDays) && retentionDays > 0) {
    settings.retentionDays = Math.min(365, Math.round(retentionDays));
  }

  return settings;
}

/** Reads, repairs, and persists retention cleanup for the policy history store. */
async function readHistoryStore() {
  const stored = await getStorageValues(STORAGE_KEY);
  const repaired = sanitizeStore(stored?.[STORAGE_KEY]);
  const settings = await getSettings();
  const pruned = pruneStore(repaired, undefined, settings.retentionDays);
  if (JSON.stringify(stored?.[STORAGE_KEY]) !== JSON.stringify(pruned.store)) {
    await setStorageValues({ [STORAGE_KEY]: pruned.store });
  }
  return pruned.store;
}

export function getHistoryStore() {
  const operation = historyMutationQueue.then(readHistoryStore);
  historyMutationQueue = operation.catch(() => {});
  return operation;
}

export async function saveHistoryStore(store) {
  await setStorageValues({ [STORAGE_KEY]: store ?? {} });
}

/** Serialized read-modify-write prevents two simultaneous analyses from losing one history update. */
export function updateHistoryStore(update) {
  const operation = historyMutationQueue.then(async () => {
    const store = await readHistoryStore();
    const updateResult = await update(store);
    const nextStore = updateResult && typeof updateResult === 'object' && updateResult.store
      ? updateResult.store
      : store;
    await saveHistoryStore(nextStore);
    return updateResult && typeof updateResult === 'object' && Object.hasOwn(updateResult, 'value')
      ? updateResult.value
      : updateResult;
  });
  historyMutationQueue = operation.catch(() => {});
  return operation;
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
  const key = canonicalPath(url);
  return updateHistoryStore((store) => {
    if (!store[key]) return { value: false };
    delete store[key];
    return { store, value: true };
  });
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
  const operation = historyMutationQueue.then(async () => {
    const all = await getStorageValues(null);
    const removable = Object.keys(all ?? {}).filter(
      (key) => key === STORAGE_KEY || key === SETTINGS_KEY || key === THEME_KEY || key.startsWith(LEGACY_URL_PREFIX),
    );
    if (removable.length) await removeStorageValues(removable);
    return removable;
  });
  historyMutationQueue = operation.catch(() => {});
  return operation;
}

/** Approximate size of stored data, for the privacy readout in options. */
export async function getStorageFootprint() {
  const all = await getStorageValues(null);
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

