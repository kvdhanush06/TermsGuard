/**
 * Feature D (part 1) — deterministic document fingerprinting and
 * version / effective-date / document-type detection.
 *
 * Everything here is pure and runs locally, which is what makes change
 * detection trustworthy: the same page always produces the same hash
 * regardless of whether an AI provider was reachable.
 */

import { normalizeWhitespace, clampText } from './util.js';

const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;

/** FNV-1a 64-bit, returned as 16 lowercase hex chars. */
export function fnv1a64(input) {
  const text = String(input ?? '');
  let hash = FNV_OFFSET;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= BigInt(text.charCodeAt(i) & 0xff);
    hash = (hash * FNV_PRIME) & MASK_64;
  }
  return hash.toString(16).padStart(16, '0');
}

/**
 * Hash of the *substantive* document text only. Navigation, dates rendered in
 * headers, and whitespace are stripped first so that cosmetic page edits do
 * not register as policy changes.
 */
export function contentHash(rawText) {
  const normalized = normalizeWhitespace(rawText)
    .toLowerCase()
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, '')
    .replace(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g, '')
    .replace(/\blast updated:?\s*[^.]{0,40}/gi, '')
    .replace(/\beffective date:?\s*[^.]{0,40}/gi, '');
  return fnv1a64(normalized);
}

const VERSION_PATTERNS = [
  /\blast\s+updated[:\s]+([A-Za-z]+\s+\d{1,2},?\s+\d{4})/i,
  /\blast\s+revised[:\s]+([A-Za-z]+\s+\d{1,2},?\s+\d{4})/i,
  /\beffective\s+(?:date|as of)[:\s]+([A-Za-z]+\s+\d{1,2},?\s+\d{4})/i,
  /\bversion[:\s]+v?(\d+(?:\.\d+)+)/i,
  /\brev(?:ision)?[:\s]+v?(\d+(?:\.\d+)+)/i,
  /\bupdated[:\s]+(\d{4}-\d{2}-\d{2})/i,
];

const RAW_ISO = /(\d{4}-\d{2}-\d{2})/;

/** Pulls a human-readable version label out of the document text. */
export function detectVersion(rawText) {
  const text = String(rawText ?? '').slice(0, 4000);
  for (const pattern of VERSION_PATTERNS) {
    const match = text.match(pattern);
    if (match && match[1]) return clampText(match[1], 80);
  }
  return null;
}

/**
 * Formats a parsed Date as YYYY-MM-DD using its *local* calendar fields.
 *
 * `new Date('January 15, 2026').toISOString()` yields '2026-01-14' for any user
 * east of UTC, because it parses as local midnight and converts back to UTC.
 * Reading the local fields instead keeps the stated calendar day intact.
 */
function toLocalIsoDate(date) {
  if (Number.isNaN(date.getTime())) return null;
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** Normalizes a detected date to ISO `YYYY-MM-DD` when possible. */
export function detectEffectiveDate(rawText) {
  const text = String(rawText ?? '').slice(0, 4000);
  const iso = text.match(RAW_ISO);
  if (iso) {
    // Already an explicit calendar date: validate the parts, do not re-parse.
    const [year, month, day] = iso[1].split('-').map(Number);
    const candidate = new Date(year, month - 1, day);
    if (candidate.getFullYear() === year
      && candidate.getMonth() === month - 1
      && candidate.getDate() === day) {
      return toLocalIsoDate(candidate);
    }
    return null;
  }
  const long = text.match(
    /(?:last updated|effective|revised)[^\n]{0,30}?((?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},?\s+\d{4})/i,
  );
  if (long && long[1]) return toLocalIsoDate(new Date(long[1]));
  return null;
}

export const DOC_TYPES = Object.freeze({
  PRIVACY: 'privacy_policy',
  TERMS: 'terms_of_service',
  COOKIES: 'cookie_policy',
  EULA: 'end_user_license',
  REFUND: 'refund_policy',
  SUBPROCESSOR: 'subprocessor',
  OTHER: 'other',
});

const URL_SIGNALS = [
  [/\/privacy[-._/]?(policy|notice)?\b/i, DOC_TYPES.PRIVACY],
  [/\/(terms|tos)\b/i, DOC_TYPES.TERMS],
  [/\/terms?[-._]of[-._]?(service|use)/i, DOC_TYPES.TERMS],
  [/\/user[-._]?agreement/i, DOC_TYPES.TERMS],
  [/\/master[-._]?services?[-._]?agreement/i, DOC_TYPES.TERMS],
  [/\/cookies?\b/i, DOC_TYPES.COOKIES],
  [/\/(eula|end[-._]?user[-._]?license)/i, DOC_TYPES.EULA],
  [/\/(refund|returns?)[-._]?policy/i, DOC_TYPES.REFUND],
  [/\/sub[-._]?processors?\b/i, DOC_TYPES.SUBPROCESSOR],
];

const TITLE_SIGNALS = [
  [/\bprivacy (policy|notice)\b/i, DOC_TYPES.PRIVACY],
  [/\bterms (of|and) (service|use)\b|\bterms of service\b|\bterms & conditions\b/i, DOC_TYPES.TERMS],
  [/\buser agreement\b|\bmaster services? agreement\b/i, DOC_TYPES.TERMS],
  [/\bcookie (policy|notice)\b/i, DOC_TYPES.COOKIES],
  [/\bend user license agreement\b|\bEULA\b/i, DOC_TYPES.EULA],
  [/\brefund(s)? policy\b|\breturn policy\b/i, DOC_TYPES.REFUND],
  [/\blist of sub[- ]processors\b/i, DOC_TYPES.SUBPROCESSOR],
];

const TEXT_SIGNALS = [
  [/\bprivacy policy\b/i, DOC_TYPES.PRIVACY],
  [/\bterms (of|of service) of (use|service)\b/i, DOC_TYPES.TERMS],
  [/\bmaster services? agreement\b/i, DOC_TYPES.TERMS],
  [/\bcookie (policy|notice)\b/i, DOC_TYPES.COOKIES],
  [/\bend user license agreement\b|\beula\b/i, DOC_TYPES.EULA],
  [/\brefund(s)? policy\b/i, DOC_TYPES.REFUND],
  [/\blist of sub[- ]processors\b/i, DOC_TYPES.SUBPROCESSOR],
];

export const DOC_TYPE_LABELS = Object.freeze({
  [DOC_TYPES.PRIVACY]: 'Privacy Policy',
  [DOC_TYPES.TERMS]: 'Terms of Service',
  [DOC_TYPES.COOKIES]: 'Cookie Policy',
  [DOC_TYPES.EULA]: 'End-User License Agreement',
  [DOC_TYPES.REFUND]: 'Refund Policy',
  [DOC_TYPES.SUBPROCESSOR]: 'Subprocessor List',
  [DOC_TYPES.OTHER]: 'Legal Document',
});

/**
 * Classifies a document.
 *
 * Signal order is body text -> title -> URL. The body is authoritative because
 * many sites serve every legal document from a generic path such as
 * `/document?id=7`, and because a privacy policy linked from a `/terms` page
 * should still be recognised as a privacy policy.
 */
export function detectDocType(url, title, rawText) {
  const body = String(rawText ?? '').slice(0, 6000);
  for (const [pattern, type] of TEXT_SIGNALS) {
    if (pattern.test(body)) return type;
  }
  const heading = String(title ?? '').slice(0, 300);
  for (const [pattern, type] of TITLE_SIGNALS) {
    if (pattern.test(heading)) return type;
  }
  const path = String(url ?? '').slice(0, 2048);
  for (const [pattern, type] of URL_SIGNALS) {
    if (pattern.test(path)) return type;
  }
  return DOC_TYPES.OTHER;
}
