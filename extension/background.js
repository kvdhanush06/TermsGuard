/**
 * TermsGuard background service worker.
 *
 * Owns every privileged operation:
 *   - receives extracted page text and runs the analysis pipeline
 *   - records the result in the version history and computes the change diff
 *   - notifies the user about high risk and about policy changes
 *   - answers the popup, report and options pages
 *
 * Design rules:
 *   - Page text is untrusted input: size-capped and validated before use.
 *   - Raw document text is never persisted (Feature J).
 *   - Nothing here calls a network endpoint directly; providers do that.
 */

import { runAnalysis } from './providers/index.js';
import { recordVersion, getTimeline, getLatestVersion, listTrackedUrls, pruneStore } from './core/history.js';
import { buildTrustProfile, listTrustProfiles } from './core/trust.js';
import { describeChange } from './core/diff.js';
import {
  getSettings, getHistoryStore, saveHistoryStore, deleteAllData, deleteUrl, getStorageFootprint,
} from './core/storage.js';
import { contentHash, detectDocType, detectVersion, detectEffectiveDate } from './core/hash.js';
import { isValidAnalysis } from './core/schema.js';
import { isHttpUrl, hostOf, clampText } from './core/util.js';

/** Hard limits. A legal page can be long, but never unbounded. */
const MAX_TEXT_CHARS = 60000;
const MAX_URL_CHARS = 2048;
const MAX_TITLE_CHARS = 500;
const MAX_REQUESTS_PER_MINUTE = 20;

const NOTIFICATION_PREFIX = 'termsguard';
let requestTimes = [];

/** Sliding-window rate limit so a redirect loop cannot hammer providers. */
function rateLimited() {
  const now = Date.now();
  requestTimes = requestTimes.filter((t) => now - t < 60000);
  if (requestTimes.length >= MAX_REQUESTS_PER_MINUTE) return true;
  requestTimes.push(now);
  return false;
}

/**
 * Validates an inbound analysis request from a content script.
 * Returns a normalized request, or null when the message is unusable.
 */
export function parseAnalyzeMessage(message) {
  if (!message || message.action !== 'analyze') return null;
  const text = typeof message.text === 'string' ? message.text.trim() : '';
  if (!text || text.length > MAX_TEXT_CHARS) return null;
  if (typeof message.url !== 'string' || message.url.length > MAX_URL_CHARS) return null;
  if (!isHttpUrl(message.url)) return null;
  const title = typeof message.title === 'string' ? clampText(message.title, MAX_TITLE_CHARS) : '';
  return { text, url: message.url, title };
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
 *
 * @returns {Promise<object>} the analysis plus the change report
 */
export async function analyzeDocument({ text, url, title }) {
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
  };

  const analysis = await runAnalysis({ text, context, settings });
  if (!isValidAnalysis(analysis)) throw new Error('ANALYSIS_INVALID');

  // Persist the analysis only. The raw text is deliberately not stored.
  const store = await getHistoryStore();
  const { entry, diff, unchanged, isNew } = recordVersion(store, analysis);
  const pruned = pruneStore(store);
  await saveHistoryStore(pruned.store);

  if (settings.notifyOnHighRisk && analysis.risk.level === 'High') {
    notify(`risk-${entry.capturedAt}`, 'TermsGuard: high-risk terms',
      `${host}: ${analysis.risk.rationale || 'This document contains concerning terms.'}`);
  }
  if (settings.notifyOnChange && diff && diff.changed && !isNew) {
    notify(`change-${entry.capturedAt}`, 'TermsGuard: policy changed', describeChange(diff, host));
  }

  return {
    analysis,
    diff: diff ?? null,
    unchanged: Boolean(unchanged),
    isNew: Boolean(isNew),
    changed: Boolean(diff?.changed),
    pruned: pruned.pruned,
  };

/**
 * Message router.
 *
 * Every action is explicitly allow-listed and individually guarded. Unknown
 * actions return an error rather than being ignored, so a caller always gets a
 * definite answer.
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

  /** Full website trust profile for a host (Feature E). */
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

  /** Data footprint for the privacy panel (Feature J). */
  async getStorageFootprint() {
    return { ok: true, ...(await getStorageFootprint()) };
  },

  async deleteSite({ url }) {
    if (!isHttpUrl(url)) return { ok: false, error: 'INVALID_URL' };
    return { ok: true, deleted: await deleteUrl(url) };
  },

  async deleteAllData() {
    return { ok: true, removed: await deleteAllData() };
  },

  async listTrackedUrls() {
    const store = await getHistoryStore();
    return { ok: true, urls: listTrackedUrls(store) };
  },

  async ping() {
    return { ok: true, serviceWorker: 'ready' };
  },
};

/** Writes settings, re-redacting the keys in the returned value. */
async function saveSettingsSafe(patch) {
  const { saveSettings } = await import('./core/storage.js');
  const next = await saveSettings(patch);
  return {
    ...next,
    apiKeys: Object.fromEntries(
      Object.keys(next.apiKeys).map((id) => [id, next.apiKeys[id] ? '********' : '']),
    ),
  };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const action = message?.action;
  const handler = handlers[action];

  if (!handler) {
    sendResponse({ ok: false, error: 'UNKNOWN_ACTION' });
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

}
