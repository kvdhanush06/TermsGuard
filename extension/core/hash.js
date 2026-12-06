/**
 * Deterministic document fingerprinting and version / effective-date /
 * document-type detection.
 *
 * Everything here is pure and runs locally, which is what makes change
 * detection trustworthy: the same page always produces the same hash
 * regardless of whether a provider was reachable.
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

export function fingerprintAlgorithm(fingerprint) {
  return typeof fingerprint === 'string' && /^[a-f0-9]{64}$/i.test(fingerprint)
    ? 'sha-256'
    : typeof fingerprint === 'string' && /^[a-f0-9]{16}$/i.test(fingerprint)
      ? 'fnv1a64-legacy'
      : 'unknown';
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
  return sha256Hex(normalized);
}

/** Synchronous SHA-256 so history fingerprints work in workers and extensions. */
export function sha256Hex(input) {
  const bytes = new TextEncoder().encode(String(input ?? ''));
  const paddedWords = [];
  for (let index = 0; index < bytes.length; index += 1) {
    const wordIndex = index >> 2;
    const byteOffset = 24 - (index % 4) * 8;
    paddedWords[wordIndex] = (paddedWords[wordIndex] ?? 0) | (bytes[index] << byteOffset);
  }
  const bitLength = bytes.length * 8;
  const markerWord = bitLength >> 5;
  const markerOffset = 24 - (bitLength % 32);
  paddedWords[markerWord] = (paddedWords[markerWord] ?? 0) | (0x80 << markerOffset);
  const finalLengthWord = (((bitLength + 64) >> 9) << 4) + 15;
  paddedWords[finalLengthWord] = bitLength;

  const roundConstants = [
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2,
  ];
  const hashState = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
  const rotateRight = (value, amount) => (value >>> amount) | (value << (32 - amount));
  const paddedLength = (((bitLength + 64) >> 9) << 4) + 16;
  for (let blockOffset = 0; blockOffset < paddedLength; blockOffset += 16) {
    const messageSchedule = new Array(64);
    for (let wordIndex = 0; wordIndex < 16; wordIndex += 1) {
      messageSchedule[wordIndex] = paddedWords[blockOffset + wordIndex] ?? 0;
    }
    for (let wordIndex = 16; wordIndex < 64; wordIndex += 1) {
      const previousWord15 = messageSchedule[wordIndex - 15];
      const previousWord2 = messageSchedule[wordIndex - 2];
      const sigma0 = rotateRight(previousWord15, 7) ^ rotateRight(previousWord15, 18) ^ (previousWord15 >>> 3);
      const sigma1 = rotateRight(previousWord2, 17) ^ rotateRight(previousWord2, 19) ^ (previousWord2 >>> 10);
      messageSchedule[wordIndex] = (
        messageSchedule[wordIndex - 16]
        + sigma0
        + messageSchedule[wordIndex - 7]
        + sigma1
      ) >>> 0;
    }

    // These eight working values use the standard SHA-256 register notation.
    let [a,b,c,d,e,f,g,h] = hashState;
    for (let round = 0; round < 64; round += 1) {
      const upperSigma1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const choose = (e & f) ^ (~e & g);
      const temporary1 = (h + upperSigma1 + choose + roundConstants[round] + messageSchedule[round]) >>> 0;
      const upperSigma0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const temporary2 = (upperSigma0 + majority) >>> 0;
      [h,g,f,e,d,c,b,a] = [g,f,e,(d + temporary1) >>> 0,c,b,a,(temporary1 + temporary2) >>> 0];
    }
    hashState[0] = (hashState[0] + a) >>> 0;
    hashState[1] = (hashState[1] + b) >>> 0;
    hashState[2] = (hashState[2] + c) >>> 0;
    hashState[3] = (hashState[3] + d) >>> 0;
    hashState[4] = (hashState[4] + e) >>> 0;
    hashState[5] = (hashState[5] + f) >>> 0;
    hashState[6] = (hashState[6] + g) >>> 0;
    hashState[7] = (hashState[7] + h) >>> 0;
  }
  return hashState.map((value) => value.toString(16).padStart(8, '0')).join('');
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
