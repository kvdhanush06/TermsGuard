/** Pure helpers for checking model or local evidence against source text. */

import { sha256Hex } from './hash.js';

/**
 * Find the source offsets for a quote after collapsing whitespace while
 * retaining a map back to JavaScript UTF-16 offsets in the original source.
 */
export function verifyEvidenceSpan(sourceText, evidence = {}) {
  const source = typeof sourceText === 'string' ? sourceText : '';
  const quote = typeof evidence.quote === 'string' ? evidence.quote.trim() : '';
  if (!source || !quote) return { valid: false, reason: 'empty-source-or-quote' };

  const normalized = [];
  const offsets = [];
  let pendingSpace = false;
  let spaceOffset = -1;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (/\s/u.test(char)) {
      if (normalized.length) {
        pendingSpace = true;
        if (spaceOffset < 0) spaceOffset = i;
      }
      continue;
    }
    if (pendingSpace) {
      normalized.push(' ');
      offsets.push(spaceOffset);
      pendingSpace = false;
      spaceOffset = -1;
    }
    normalized.push(char);
    offsets.push(i);
  }
  const normalizedSource = normalized.join('');
  const normalizedQuote = quote.replace(/\s+/gu, ' ').trim();
  const index = normalizedSource.indexOf(normalizedQuote);
  if (index < 0) return { valid: false, reason: 'quote-not-found' };

  const start = offsets[index];
  const end = offsets[index + normalizedQuote.length - 1] + 1;
  const suppliedStart = Number.isInteger(evidence.start) ? evidence.start : null;
  const suppliedEnd = Number.isInteger(evidence.end) ? evidence.end : null;
  if ((suppliedStart !== null && suppliedStart !== start)
    || (suppliedEnd !== null && suppliedEnd !== end)) {
    return { valid: false, reason: 'offset-mismatch', start, end };
  }

  return {
    valid: true,
    start,
    end,
    quote: source.slice(start, end),
    sourceHash: sha256Hex(source),
    quality: normalizedQuote === source.slice(start, end) ? 'exact-analyzed-text' : 'whitespace-normalized-analyzed-text',
  };
}
