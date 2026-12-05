/**
 * Shared helpers used by the TermsGuard analysis modules.
 *
 * Pure functions with no network, storage, or DOM side effects, so they are
 * safe to import in content scripts, background workers, and pages.
 */

export const SCHEMA_VERSION = 2;
export const MAX_TEXT_CHARS = 60000;
export const MAX_CLAUSES = 60;

export function normalizeWhitespace(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function escapeRegExp(value) {
  return String(value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function clampText(value, max) {
  const text = normalizeWhitespace(value);
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}\u2026`;
}

export function uniq(list) {
  return Array.from(new Set((list ?? []).filter(Boolean)));
}

export function chunk(list, size) {
  const out = [];
  const items = list ?? [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function safeJsonParse(value, fallback = null) {
  if (typeof value !== 'string' || !value) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

/**
 * Extracts the first balanced top-level JSON object from a string.
 *
 * Provider responses frequently wrap JSON in prose or code fences, so a full
 * parser is not reliable. This pulls out the first object it can find without
 * one.
 */
export function extractJsonObject(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const trimmed = text.trim();

  const direct = safeJsonParse(trimmed);
  if (direct && typeof direct === 'object') return direct;

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    const parsed = safeJsonParse(fenced[1].trim());
    if (parsed && typeof parsed === 'object') return parsed;
  }

  const start = trimmed.indexOf('{');
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return safeJsonParse(trimmed.slice(start, i + 1));
    }
  }
  return null;
}


export function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return '';
  }
}

export function isHttpUrl(value) {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:')
      && url.username === '' && url.password === '';
  } catch {
    return false;
  }
}

/** Removes credentials and potentially sensitive query/fragment data. */
export function sanitizeStoredUrl(value) {
  try {
    const parsed = new URL(String(value ?? ''));
    if (!['http:', 'https:'].includes(parsed.protocol)) return '';
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    parsed.pathname = parsed.pathname.replace(/\/{2,}/g, '/').replace(/\/$/, '') || '/';
    return parsed.toString().replace(/\/$/, parsed.pathname === '/' ? '/' : '');
  } catch {
    return '';
  }
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'you', 'your', 'our', 'are', 'was',
  'will', 'may', 'not', 'have', 'has', 'its', 'their', 'them', 'they', 'from',
  'which', 'such', 'these', 'those', 'been', 'were', 'who', 'what', 'when', 'all',
  'any', 'can', 'also', 'into', 'other', 'than', 'then', 'there',
]);

/** Token bag used for fuzzy clause matching in the diff engine. */
export function tokenize(text) {
  return normalizeWhitespace(text)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length > 2 && !STOPWORDS.has(token));
}

export function tokenSet(text) {
  return new Set(tokenize(text));
}

/** Jaccard similarity in [0,1]. Detects reworded-but-equivalent clauses. */
export function similarity(a, b) {
  const setA = a instanceof Set ? a : tokenSet(a);
  const setB = b instanceof Set ? b : tokenSet(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  const [small, large] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  for (const token of small) if (large.has(token)) intersection += 1;
  return intersection / (setA.size + setB.size - intersection);
}

const SEVERITY_RANK = { High: 3, Medium: 2, Low: 1 };

export function sortBySeverity(items) {
  return [...(items ?? [])].sort(
    (a, b) => (SEVERITY_RANK[b?.severity] ?? 0) - (SEVERITY_RANK[a?.severity] ?? 0),
  );
}
