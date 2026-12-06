/**
 * TermsGuard background service worker.
 *
 * This is where the privileged stuff lives: receiving extracted page text,
 * running the pipeline, recording the result in history, computing diffs,
 * firing notifications, and answering the popup/report/options pages.
 *
 * Some ground rules:
 *   - Page text is untrusted input. It gets size-capped and validated before
 *     anything else touches it.
 *   - Raw document text is never stored. Only the analysis, a hash, and a URL
 *     are persisted.
 *   - This file does not call any network endpoint directly. That's what the
 *     providers are for.
 */

import { runAnalysis } from './providers/index.js';
import { recordVersion, getTimeline, getLatestVersion, listTrackedUrls, pruneStore } from './core/history.js';
import { buildTrustProfile, listTrustProfiles } from './core/trust.js';
import { describeChange } from './core/diff.js';
import {
  getSettings, saveSettings, getHistoryStore, updateHistoryStore,
  deleteAllData, deleteUrl, getStorageFootprint, exportLocalData,
} from './core/storage.js';
import { contentHash, detectDocType, detectVersion, detectEffectiveDate } from './core/hash.js';
import { isValidAnalysis } from './core/schema.js';
import { isHttpUrl, hostOf, clampText, sanitizeStoredUrl } from './core/util.js';

/** Hard limits. Legal pages can be long; they cannot be unbounded. */
const MAX_TEXT_CHARS = 60000;
const MAX_URL_CHARS = 2048;
const MAX_TITLE_CHARS = 500;
const MAX_REQUESTS_PER_MINUTE = 20;

const NOTIFICATION_PREFIX = 'termsguard';
export const PROVIDER_CONSENT_VERSION = 1;
const HOSTED_PROVIDER_IDS = new Set(['groq', 'openai', 'gemini']);
let requestTimes = [];

/** Removes hosted providers until the user has consented to their disclosure. */
export function providersAllowedByConsent(settings, now = Date.now()) {
  const order = Array.isArray(settings?.providerOrder) ? settings.providerOrder : [];
  const consents = settings?.providerConsents ?? {};
  return order.filter((id) => {
    if (!HOSTED_PROVIDER_IDS.has(id)) return true;
    const grant = consents[id];
    const grantedAt = Number(grant?.grantedAt);
    return grant?.version === PROVIDER_CONSENT_VERSION
      && Number.isFinite(grantedAt)
      && grantedAt > 0
      && grantedAt <= now;
  });
}

/** Analysis messages must come from this extension's top-level active tab. */
export function isAuthorizedAnalyzeSender(sender, message) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  if (!Number.isInteger(sender.tab?.id) || sender.frameId !== 0) return false;
  if (typeof sender.url !== 'string' || sender.url !== message?.url) return false;
  return isHttpUrl(sender.url);
}

/** Privileged UI actions only originate in an extension-owned top-level page. */
export function isAuthorizedExtensionUiSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id || sender.frameId !== 0 || typeof sender.url !== 'string') return false;
  try {
    const url = new URL(sender.url);
    return url.protocol === 'chrome-extension:' || url.protocol === 'moz-extension:';
  } catch {
    return false;
  }
}

/** Sliding-window rate limit. Stops a redirect loop from hammering a provider. */
function rateLimited() {
  const now = Date.now();
  requestTimes = requestTimes.filter((t) => now - t < 60000);
  if (requestTimes.length >= MAX_REQUESTS_PER_MINUTE) return true;
  requestTimes.push(now);
  return false;
}

/**
 * Validates an inbound analysis request from a content script.
 * Returns a normalized request, or null if the message is not usable.
 */
export function parseAnalyzeMessage(message) {
  if (!message || message.action !== 'analyze') return null;
  const rawText = typeof message.text === 'string' ? message.text.trim() : '';
  if (!rawText) return null;
  const text = rawText.slice(0, MAX_TEXT_CHARS);
  if (typeof message.url !== 'string' || message.url.length > MAX_URL_CHARS) return null;
  if (!isHttpUrl(message.url)) return null;
  const title = typeof message.title === 'string' ? clampText(message.title, MAX_TITLE_CHARS) : '';
  const source = message.source && typeof message.source === 'object' && !Array.isArray(message.source)
    ? message.source
    : {};
  const retrievedAt = Date.parse(source.retrievedAt);
  const canonicalUrl = sanitizeStoredUrl(source.canonicalUrl);
  const language = typeof source.language === 'string' && /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/i.test(source.language)
    ? source.language.slice(0, 35)
    : '';
  const extraction = message.extraction && typeof message.extraction === 'object'
    ? {
      complete: message.extraction.complete === true && rawText.length <= MAX_TEXT_CHARS,
      analyzedChars: Math.max(0, Math.min(MAX_TEXT_CHARS, Number(message.extraction.analyzedChars) || text.length)),
      sourceChars: Math.max(rawText.length, Number(message.extraction.sourceChars) || rawText.length),
      omittedChars: Math.max(0, Number(message.extraction.omittedChars) || 0, rawText.length - text.length),
      reason: rawText.length > MAX_TEXT_CHARS ? 'character-limit'
        : typeof message.extraction.reason === 'string' ? message.extraction.reason.slice(0, 100) : null,
    }
    : { complete: true, analyzedChars: text.length, sourceChars: text.length, omittedChars: 0, reason: null };
  return {
    text,
    url: message.url,
    title,
    extraction,
    allowHosted: message.allowHosted === true,
    provenance: {
      requestedUrl: sanitizeStoredUrl(message.url),
      finalUrl: sanitizeStoredUrl(message.url),
      canonicalUrl: canonicalUrl || null,
      retrievedAt: Number.isFinite(retrievedAt) && retrievedAt <= Date.now() + 60_000
        ? new Date(retrievedAt).toISOString()
        : new Date().toISOString(),
      language,
      jurisdiction: null,
      jurisdictionConfidence: null,
      extractionMethod: 'browser-dom-text',
      extractionVersion: 'dom-text-v1',
    },
  };
}

function notify(id, title, message, priority = 0) {
  try {
    chrome.notifications.create(`${NOTIFICATION_PREFIX}-${id}`, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
      title,
      message: clampText(message, 300),
      priority,
    });
  } catch {
    // A failed notification must never fail the analysis.
  }
}

/**
 * Full pipeline for one document: analyse, record, diff, notify.
 */
export async function analyzeDocument({ text, url, title, extraction, provenance, allowHosted = false }) {
  const settings = await getSettings();
  const host = hostOf(url);

  const context = {
    url,
    title,
    host,
    docType: detectDocType(url, title, text),
    version: detectVersion(text),
    effectiveDate: detectEffectiveDate(text),
    contentHash: contentHash(text),
    extraction,
    ...provenance,
  };

  const analysis = await runAnalysis({
    text,
    context,
    settings: {
      ...settings,
      providerOrder: providersAllowedByConsent(settings).filter((id) => allowHosted || id === 'ollama'),
    },
  });
  if (!isValidAnalysis(analysis)) throw new Error('ANALYSIS_INVALID');

  // Persist the analysis only. Raw text is deliberately not stored.
  const { entry, diff, unchanged, isNew, prunedCount } = await updateHistoryStore((store) => {
    const recorded = recordVersion(store, analysis);
    const pruned = pruneStore(store, undefined, settings.retentionDays);
    return {
      store: pruned.store,
      value: { ...recorded, prunedCount: pruned.pruned },
    };
  });

  if (!unchanged && settings.notifyOnHighRisk && analysis.risk.level === 'High') {
    notify(`risk-${analysis.meta.contentHash.slice(0, 32)}`, 'TermsGuard: high-risk terms',
      `${host}: ${analysis.risk.rationale || 'This document contains concerning terms.'}`);
  }
  if (!unchanged && settings.notifyOnChange && diff && diff.changed && !isNew) {
    notify(`change-${analysis.meta.contentHash.slice(0, 32)}`, 'TermsGuard: policy changed', describeChange(diff, host));
  }

  return {
    analysis,
    diff: diff ?? null,
    unchanged: Boolean(unchanged),
    isNew: Boolean(isNew),
    changed: Boolean(diff?.changed),
    pruned: prunedCount,
  };
}

/**
 * Message router.
 *
 * Every action is allow-listed and individually guarded. Unknown actions come
 * back with an error instead of being silently ignored, so a caller always gets
 * a definite answer.
 */
const handlers = {
  async analyze(message) {
    const request = parseAnalyzeMessage(message);
    if (!request) return { ok: false, error: 'INVALID_REQUEST' };
    if (rateLimited()) return { ok: false, error: 'RATE_LIMITED' };
    try {
      return { ok: true, ...(await analyzeDocument(request)) };
    } catch (error) {
      return { ok: false, error: 'ANALYSIS_FAILED', detail: String(error?.message ?? error) };
    }
  },

  /** Analysis + timeline for a URL. Drives the popup. */
  async getPageReport({ url }) {
    if (!isHttpUrl(url)) return { ok: false, error: 'INVALID_URL' };
    const store = await getHistoryStore();
    const latest = getLatestVersion(store, url);
    if (!latest) return { ok: true, analysis: null, timeline: [] };
    const versions = getTimeline(store, url);
    return {
      ok: true,
      analysis: latest.analysis,
      timeline: versions,
      changeCounts: latest.changeCounts,
      changeCount: latest.changeCount,
    };
  },

  /** Full website trust profile for a host. */
  async getTrustProfile({ host }) {
    if (typeof host !== 'string' || !host.trim()) return { ok: false, error: 'INVALID_HOST' };
    const store = await getHistoryStore();
    return { ok: true, profile: buildTrustProfile(store, host) };
  },

  /** Every host TermsGuard holds data for. */
  async listSites() {
    const store = await getHistoryStore();
    return { ok: true, sites: listTrustProfiles(store) };
  },

  /** Settings with API keys redacted; keys are write-only from the UI. */
  async getSettings() {
    const settings = await getSettings();
    return {
      ok: true,
      settings: {
        ...settings,
        apiKeys: Object.fromEntries(
          Object.keys(settings.apiKeys).map((id) => [id, settings.apiKeys[id] ? '********' : '']),
        ),
      },
    };
  },

  async saveSettings({ settings }) {
    if (!settings || typeof settings !== 'object') return { ok: false, error: 'INVALID_SETTINGS' };
    return { ok: true, settings: await saveSettingsSafe(settings) };
  },

  /** Data footprint for the privacy panel. */
  async getStorageFootprint() {
    return { ok: true, ...(await getStorageFootprint()) };
  },

  async exportLocalData() {
    return { ok: true, data: await exportLocalData() };
  },

  async deleteSite({ url }) {
    if (!isHttpUrl(url)) return { ok: false, error: 'INVALID_URL' };
    return { ok: true, deleted: await deleteUrl(url) };
  },

  async deleteAllData() {
    return { ok: true, removed: await deleteAllData() };
  },

  async listTrackedUrls() {
    const historyStore = await getHistoryStore();
    return { ok: true, urls: listTrackedUrls(historyStore) };
  },

  async ping() {
    return { ok: true, serviceWorker: 'ready' };
  },
};

/** Writes settings, re-redacting the keys in the returned value. */
async function saveSettingsSafe(patch) {
  const next = await saveSettings(patch);
  return {
    ...next,
    apiKeys: Object.fromEntries(
      Object.keys(next.apiKeys).map((id) => [id, next.apiKeys[id] ? '********' : '']),
    ),
  };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const action = message?.action;
  const handler = handlers[action];

  if (!handler) {
    sendResponse({ ok: false, error: 'UNKNOWN_ACTION' });
    return false;
  }

  const contentSettingsRead = action === 'getSettings'
    && sender?.id === chrome.runtime.id
    && sender?.frameId === 0
    && typeof sender?.url === 'string'
    && /^https?:/i.test(sender.url);
  if (action === 'analyze' && !isAuthorizedAnalyzeSender(sender, message)) {
    sendResponse({ ok: false, error: 'INVALID_SENDER' });
    return false;
  }
  if (action !== 'analyze' && !isAuthorizedExtensionUiSender(sender) && !contentSettingsRead) {
    sendResponse({ ok: false, error: 'INVALID_SENDER' });
    return false;
  }

  // Keep the message channel open for the async reply.
  Promise.resolve(handler(message))
    .then(sendResponse)
    .catch((error) => sendResponse({ ok: false, error: 'HANDLER_FAILED', detail: String(error?.message ?? error) }));
  return true;
});

chrome.runtime.onInstalled.addListener(() => {
  // Seed defaults so the options page has a valid baseline on first run.
  void getSettings();
});

chrome.runtime.onStartup?.addListener?.(() => {
  requestTimes = [];
});
