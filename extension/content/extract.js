/**
 * Page detection and text extraction.
 *
 * Kept separate from content.js so it can be unit tested. These two functions
 * gate every analysis: a false positive costs an API request, and a false
 * negative means the user sees nothing at all.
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

/** Substantive policy language that distinguishes a document from a menu link. */
export const POLICY_SUBSTANCE_SIGNALS = Object.freeze([
  /\b(?:we|our (?:company|service)|the service)\s+(?:collect|process|use|share|retain|disclose|delete)\b/i,
  /\b(?:policy|notice|terms)\s+(?:explains|describes|sets out|govern|covers)\s+(?:the\s+)?(?:collection|use|processing|sharing|retention|rights|terms)\b/i,
  /\bpersonal (?:data|information)\b/i,
  /\b(?:govern|governs|governing)\s+(?:your\s+)?(?:use|access|relationship)\b/i,
  /\b(?:you agree|rights and obligations|limitation of liability|arbitration|terminate your account)\b/i,
  /\b(?:cookies?|tracking technologies)\s+(?:we|may|are|and)\b/i,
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
export function evaluateDocument(text, url, title = '') {
  const body = String(text ?? '').trim();
  const href = String(url ?? '');

  if (!/^https?:/i.test(href)) {
    return { ok: false, reason: 'not-an-http-page' };
  }
  if (body.length < MIN_DOCUMENT_CHARS) {
    return { ok: false, reason: 'too-short' };
  }

  // A URL or title-like phrase alone is not enough. The opening must identify
  // a legal document and include substantive policy language, so a normal page
  // with a /privacy path or a footer link is not analyzed as a policy.
  const opening = body.slice(0, TITLE_WINDOW_CHARS);
  const titleAndOpening = `${String(title ?? '').slice(0, 500)} ${opening}`;
  const identifiesDocument = LEGAL_SIGNALS.some((pattern) => pattern.test(titleAndOpening));
  const hasSubstance = POLICY_SUBSTANCE_SIGNALS.some((pattern) => pattern.test(opening));
  const urlSignal = URL_SIGNAL.test(href);
  if (identifiesDocument && hasSubstance && (urlSignal || body.length >= MIN_TEXT_SIGNAL_CHARS)) {
    return { ok: true, reason: urlSignal ? 'url-and-content-signal' : 'text-signal' };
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
