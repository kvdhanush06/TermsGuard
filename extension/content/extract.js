/**
 * Page detection and text extraction.
 *
 * Kept separate from content.js so it can be unit tested: these two functions
 * gate every analysis, and a false positive costs a paid API request while a
 * false negative means the user sees nothing at all.
 */

/** Elements that never contain policy prose. */
export const NOISE_SELECTOR = 'script, style, noscript, iframe, nav, footer, header, form, button, svg, canvas, [aria-hidden="true"]';

/** Minimum characters of body text before a page is worth analysing. */
export const MIN_DOCUMENT_CHARS = 500;

/**
 * A body-only match needs stronger evidence than a URL match, because the URL
 * has already told us what kind of page this is. When the URL is uninformative
 * we require a longer document whose opening text names itself as a policy,
 * which excludes ordinary pages that merely link to one.
 */
export const MIN_TEXT_SIGNAL_CHARS = 1200;
const TITLE_WINDOW_CHARS = 1200;

/**
 * Phrases that indicate a legal document.
 *
 * Deliberately specific: a broad signal like /privacy/ would match any page
 * that merely links to a policy and would spend an API request on it.
 */
export const LEGAL_SIGNALS = Object.freeze([
  /\bprivacy polic(?:y|ies)\b/i,
  /\bterms (?:of|and) (?:service|use)\b/i,
  /\bcookie polic(?:y|notice)\b/i,
  /\bend[- ]user license agreement\b|\bEULA\b/i,
  /\bmaster (?:services? )?agreement\b/i,
  /\buser agreement\b/i,
  /\bdata (?:processing|protection) (?:policy|notice)\b/i,
  /\bsub[- ]?processor list\b/i,
  /\brefund(?:s)? polic(?:y|ies)\b/i,
  /\bacceptable use polic(?:y|ies)\b/i,
]);

/** URL path segments that identify a legal document on their own. */
const URL_SIGNAL = /\/(privacy|terms|tos|legal|cookie|eula|policy|policies|agreement|agreements|licence|license|refund|sub-?processors?)(\/|$|[?#.-])/i;

/**
 * Decides whether a page is a legal document worth analysing.
 *
 * @param {string} text  extracted page text
 * @param {string} url   page URL
 * @returns {{ ok: boolean, reason: string }}
 */
export function evaluateDocument(text, url) {
  const body = String(text ?? '').trim();
  const href = String(url ?? '');

  if (!/^https?:/i.test(href)) {
    return { ok: false, reason: 'not-an-http-page' };
  }
  if (body.length < MIN_DOCUMENT_CHARS) {
    return { ok: false, reason: 'too-short' };
  }

  if (URL_SIGNAL.test(href)) {
    return { ok: true, reason: 'url-signal' };
  }

  // The URL said nothing useful, so the document must identify itself. A real
  // legal page names itself in its opening lines, and is long enough that the
  // mention cannot be an incidental link in body copy.
  if (body.length >= MIN_TEXT_SIGNAL_CHARS
    && LEGAL_SIGNALS.some((pattern) => pattern.test(body.slice(0, TITLE_WINDOW_CHARS)))) {
    return { ok: true, reason: 'text-signal' };
  }

  return { ok: false, reason: 'no-legal-signal' };
}

export function looksLikeLegalDocument(text, url) {
  return evaluateDocument(text, url).ok;
}

/**
 * Extracts readable text, preferring the main content region over the whole
 * body so navigation and boilerplate do not dilute the analysis.
 */
export function extractText(root) {
  if (!root) return '';
  const source = root.querySelector?.('main, article, [role="main"]') || root.body;
  if (!source) return '';

  const clone = typeof source.cloneNode === 'function' ? source.cloneNode(true) : source;
  for (const node of clone.querySelectorAll?.(NOISE_SELECTOR) ?? []) node.remove?.();

  const value = clone.textContent ?? clone.innerText ?? '';
  return value.replace(/\s+/g, ' ').trim();
}
