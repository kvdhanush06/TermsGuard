/**
 * TermsGuard content script.
 *
 * Runs on legal-looking pages and does two things:
 *   1. Extracts the document text and asks the background worker to analyse it.
 *   2. Applies inline risk annotations once the analysis comes back.
 *
 * It never sends anything anywhere itself: the background worker owns all
 * network access, and the raw extracted text lives only in memory here.
 */

import { highlightEvidence, clearHighlights } from './content/highlight.js';

const MAX_EXTRACTED_CHARS = 60000;
const STYLE_ID = 'termsguard-highlight-style';
const BANNER_ID = 'termsguard-banner';

/** Elements that never contain policy prose. */
const NOISE_SELECTOR = 'script, style, noscript, iframe, nav, footer, header, form, button, svg, [aria-hidden="true"]';

/**
 * Terms a legal document must contain before we spend a request on it.
 * Specific on purpose: a false positive costs a paid API call.
 */
const LEGAL_SIGNALS = [
  /\bprivacy polic(?:y|ies)\b/i,
  /\bterms (?:of|and) (?:service|use)\b/i,
  /\bcookie polic(?:y|notice)\b/i,
  /\bend[- ]user license agreement\b|\bEULA\b/i,
  /\bmaster (?:services? )?agreement\b/i,
  /\buser agreement\b/i,
  /\bdata (?:processing|protection) (?:policy|notice)\b/i,
  /\bsub[- ]?processor list\b/i,
  /\brefund(?:s)? polic(?:y|ies)\b/i,
];

export function looksLikeLegalDocument(text, url) {
  // A strong signal in the URL is enough on its own.
  if (/\/(privacy|terms|tos|legal|cookie|eula|policy|agreement)\b/i.test(String(url ?? ''))) return true;
  const haystack = `${url ?? ''} ${String(text ?? '').slice(0, 4000)}`;
  return LEGAL_SIGNALS.some((pattern) => pattern.test(haystack));
}

/** Extracts readable text, preferring the main content region. */
export function extractText(root = document) {
  const source = root.querySelector('main, article, [role="main"]') || root.body;
  if (!source) return '';

  const clone = source.cloneNode(true);
  for (const node of clone.querySelectorAll(NOISE_SELECTOR)) node.remove();
  return (clone.textContent || clone.innerText || '').replace(/\s+/g, ' ').trim();
}

export function sendMessage(message) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(response ?? { ok: false, error: 'NO_RESPONSE' });
      });
    } catch (error) {
      resolve({ ok: false, error: String(error?.message ?? error) });
    }
  });
}

const HIGHLIGHT_CSS = `
.termsguard-mark { border-radius: 3px; padding: 1px 2px; box-decoration-break: clone; -webkit-box-decoration-break: clone; }
.termsguard-mark[data-termsguard-severity="high"] { background: #fde2e1; box-shadow: inset 0 -2px 0 #dc2626; color: inherit; }
.termsguard-mark[data-termsguard-severity="medium"] { background: #fdf1cf; box-shadow: inset 0 -2px 0 #d97706; color: inherit; }
.termsguard-mark[data-termsguard-severity="low"] { background: #dbeafe; box-shadow: inset 0 -2px 0 #3b82f6; color: inherit; }
@media (prefers-color-scheme: dark) {
  .termsguard-mark[data-termsguard-severity="high"] { background: #4a1f1f; }
  .termsguard-mark[data-termsguard-severity="medium"] { background: #4a3517; }
  .termsguard-mark[data-termsguard-severity="low"] { background: #1e3a5f; }
}
#${BANNER_ID} {
  position: fixed; inset: auto 16px 16px 16px; z-index: 2147483647;
  display: flex; align-items: center; gap: 12px; max-width: 520px; margin: 0 auto;
  padding: 12px 14px; border-radius: 10px;
  font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif;
  color: #0f172a; background: #fff; border: 1px solid #e2e8f0;
  box-shadow: 0 10px 30px rgba(15, 23, 42, 0.18);
}
@media (prefers-color-scheme: dark) {
  #${BANNER_ID} { background: #1e293b; color: #e2e8f0; border-color: #334155; }
}
#${BANNER_ID} .tg-risk {
  flex: none; padding: 3px 9px; border-radius: 999px;
  font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.4px;
}
#${BANNER_ID}[data-risk="High"] .tg-risk { background: #fee2e2; color: #991b1b; }
#${BANNER_ID}[data-risk="Medium"] .tg-risk { background: #fef3c7; color: #92400e; }
#${BANNER_ID}[data-risk="Low"] .tg-risk { background: #dbeafe; color: #1e40af; }
#${BANNER_ID} .tg-text { flex: 1; min-width: 0; }
#${BANNER_ID} .tg-close {
  flex: none; border: 0; background: transparent; color: inherit;
  opacity: 0.6; cursor: pointer; font-size: 18px; line-height: 1; padding: 2px 4px;
}
#${BANNER_ID} .tg-close:hover { opacity: 1; }
`;

function ensureStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = HIGHLIGHT_CSS;
  (document.head || document.documentElement).appendChild(style);
}

function clamp(value, max) {
  const text = String(value ?? '').trim();
  return text.length > max ? `${text.slice(0, max - 1)}\u2026` : text;
}

/** Shows the risk / change notice directly on the legal page. */
function showBanner(analysis, diff) {
  document.getElementById(BANNER_ID)?.remove();

  const banner = document.createElement('div');
  banner.id = BANNER_ID;
  banner.setAttribute('role', 'status');
  banner.dataset.risk = analysis.risk.level;

  const badge = document.createElement('span');
  badge.className = 'tg-risk';
  badge.textContent = `${analysis.risk.level} risk`;

  const text = document.createElement('div');
  text.className = 'tg-text';
  text.textContent = diff?.changed
    ? `This policy changed: ${diff.totalChanges} update${diff.totalChanges === 1 ? '' : 's'} since your last visit (${diff.counts.significant} significant).`
    : clamp(analysis.careAbout?.[0]?.title || analysis.summary, 140);

  const close = document.createElement('button');
  close.className = 'tg-close';
  close.type = 'button';
  close.setAttribute('aria-label', 'Dismiss TermsGuard notice');
  close.textContent = '\u00d7';
  close.addEventListener('click', () => banner.remove());

  banner.append(badge, text, close);
  document.body?.appendChild(banner);
}

/** Applies annotations and the banner for a completed analysis. */
function applyAnalysis(analysis, diff) {
  if (!analysis) return;
  const root = document.querySelector('main, article, [role="main"]') || document.body;
  if (!root) return;
  ensureStyle();
  highlightEvidence(root, analysis);
  showBanner(analysis, diff);
}

/** Removes everything TermsGuard added to this page. */
export function removeAnnotations() {
  const root = document.querySelector('main, article, [role="main"]') || document.body;
  if (root) clearHighlights(root);
  document.getElementById(BANNER_ID)?.remove();
}

/**
 * Runs the pipeline for the current page.
 *
 * Cached analyses are reused without re-analysing: if the content hash has not
 * changed, the background worker reports `unchanged` and we only re-annotate.
 */
async function analyzeCurrentPage({ force = false } = {}) {
  if (!['http:', 'https:'].includes(window.location.protocol)) return null;

  const url = window.location.href;
  const text = extractText();
  if (!text || !looksLikeLegalDocument(text, url)) return null;

  const result = await sendMessage({
    action: 'analyze',
    text: text.slice(0, MAX_EXTRACTED_CHARS),
    url,
    title: document.title.slice(0, 500),
    force,
  });

  if (!result?.ok || !result.analysis) return result ?? null;
  applyAnalysis(result.analysis, result.diff);
  return result;
}

// Expose a small surface for the popup to drive without a reload.
window.__termsGuard = {
  analyze: analyzeCurrentPage,
  clear: removeAnnotations,
};

// Run once per document load.
void analyzeCurrentPage();

