/**
 * Inline annotation of the legal page itself.
 *
 * Given a set of evidence quotes from the analysis, locates the matching text
 * in the page and wraps it with a severity badge:
 *
 *   [High Risk] "We may share your information..."
 *
 * The highlighter is deliberately conservative. It only annotates text it can
 * find with high confidence, and it never rewrites or reorders page content.
 */

const HIGHLIGHT_ATTRIBUTE = 'data-termsguard-severity';
const MARK_CLASS = 'termsguard-mark';

/** Quotes shorter than this are too generic to annotate safely. */
const MIN_EVIDENCE_LENGTH = 25;

/** Normalizes text for comparison: case, punctuation and spacing insensitive. */
function normalizeForMatch(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function isUsableEvidence(quote) {
  if (quote && typeof quote === 'object') quote = quote.quote;
  const text = String(quote ?? '').trim();
  return text.length >= MIN_EVIDENCE_LENGTH && normalizeForMatch(text).length >= 12;
}

/**
 * Collects annotatable evidence from a normalized analysis, de-duplicated so
 * the same sentence is not marked twice under two different categories.
 */
export function collectEvidence(analysis, maxMarks = 24) {
  const seen = new Set();
  const marks = [];

  for (const clause of analysis?.clauses ?? []) {
    for (const quote of clause.evidence ?? []) {
      if (!isUsableEvidence(quote)) continue;
      const text = typeof quote === 'string' ? quote : quote.quote;
      const key = normalizeForMatch(text);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      marks.push({ text, evidence: quote, severity: clause.severity ?? 'Low', kind: 'clause' });
      if (marks.length >= maxMarks) return marks;
    }
  }

  for (const [id, bucket] of Object.entries(analysis?.categories ?? {})) {
    if (!bucket?.present) continue;
    for (const quote of bucket.evidence ?? []) {
      if (!isUsableEvidence(quote)) continue;
      const text = typeof quote === 'string' ? quote : quote.quote;
      const key = normalizeForMatch(text);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      marks.push({ text, evidence: quote, severity: bucket.severity ?? 'Low', kind: 'category', categoryId: id });
      if (marks.length >= maxMarks) return marks;
    }
  }

  return marks;
}

/** Text nodes inside these are chrome or scripts, not policy prose. */
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'IFRAME', 'SVG', 'CODE', 'PRE']);

/** Inline elements: their text belongs to the surrounding run. */
const INLINE_TAGS = new Set([
  'A', 'EM', 'I', 'STRONG', 'B', 'SPAN', 'U', 'SMALL', 'SUB', 'SUP', 'MARK', 'ABBR', 'CITE', 'Q',
]);

/**
 * Yields every inline text run under `root` as a list of adjacent text nodes
 * that share one parent.
 *
 * Annotating splits a text node, so a quote that matched on the first pass may
 * straddle the new boundary on the second. Grouping adjacent inline text makes
 * matching independent of how the DOM is currently split.
 *
 * Iterative by necessity: a recursive walk would revisit a node once per
 * ancestor and overflow the stack on a real page.
 */
function* walkInlineTextRuns(root) {
  const queue = [root];

  while (queue.length) {
    const node = queue.pop();
    if (!node) continue;
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    if (SKIP_TAGS.has(node.tagName)) continue;
    if (node.hasAttribute?.(HIGHLIGHT_ATTRIBUTE)) continue;

    // Collect every direct text child as one run. Empty nodes are dropped so a
    // previous annotate/clear cycle cannot fragment the run and stop a quote
    // from matching a second time.
    const run = node.childNodes.filter(
      (child) => child.nodeType === Node.TEXT_NODE && child.nodeValue !== null && child.nodeValue !== '',
    );
    if (run.length) yield run;

    // Descend, but never into inline elements: their text is merged upward.
    for (const child of node.childNodes) {
      if (child.nodeType === Node.ELEMENT_NODE && !INLINE_TAGS.has(child.tagName)) {
        queue.push(child);
      }
    }
  }
}

/**
 * Annotates `root` with severity marks for each evidence quote.
 *
 * @returns {number} how many quotes were successfully annotated
 */
export function highlightEvidence(root, analysis, options = {}) {
  if (!root || !analysis) return 0;
  clearHighlights(root);

  const marks = collectEvidence(analysis, options.maxMarks ?? 24);
  if (marks.length === 0) return 0;

  let applied = 0;
  for (const mark of marks) {
    const needle = normalizeForMatch(mark.text);
    if (needle.length < 12) continue;

    // Search the live DOM each time so earlier marks do not shift offsets.
    for (const run of walkInlineTextRuns(root)) {
      // The run's nodes are adjacent siblings, so join without a separator;
      // normalization collapses any real whitespace between them.
      const combined = normalizeForMatch(run.map((node) => node.nodeValue).join(''));
      if (!combined.includes(needle)) continue;
      if (annotateRun(run, needle, mark.severity)) applied += 1;
      break;
    }
  }
  return applied;
}

/**
 * Wraps the matched span across a run of adjacent text nodes.
 *
 * The match may straddle several nodes, because a previous pass (or the page
 * itself) already split the text. All covered nodes are consumed into a single
 * mark so the result is one contiguous highlight regardless of how the DOM was
 * originally divided.
 */
function annotateRun(run, normalizedNeedle, severity) {
  // Lay out the run so normalized offsets can be mapped back to raw positions.
  const layout = [];
  let combinedRaw = '';
  for (const node of run) {
    layout.push({ node, start: combinedRaw.length, length: node.nodeValue.length });
    combinedRaw += node.nodeValue;
  }

  const normalizedIndex = normalizeForMatch(combinedRaw).indexOf(normalizedNeedle);
  if (normalizedIndex === -1) return false;

  const rawStart = mapNormalizedToRaw(combinedRaw, normalizedIndex);
  const rawEnd = mapNormalizedToRaw(combinedRaw, normalizedIndex + normalizedNeedle.length);
  if (rawEnd <= rawStart) return false;

  const parent = run[0].parentNode;
  if (!parent) return false;
  for (const node of run) {
    if (node.parentNode !== parent) return false;
  }

  // Every node the match actually touches, in document order.
  const covered = layout.filter(
    ({ start, length }) => start < rawEnd && start + length > rawStart,
  );
  if (covered.length === 0) return false;

  const first = covered[0];
  const last = covered[covered.length - 1];
  // Text before the match inside the first node, and after it in the last.
  const lead = first.node.nodeValue.slice(0, Math.max(0, rawStart - first.start));
  const tail = last.node.nodeValue.slice(Math.min(last.length, Math.max(0, rawEnd - last.start)));

  const mark = document.createElement('mark');
  mark.className = MARK_CLASS;
  mark.setAttribute(HIGHLIGHT_ATTRIBUTE, String(severity ?? 'Low').toLowerCase());
  mark.title = `${severity ?? 'Low'} risk — annotated by TermsGuard`;

  // Only the matched portion of each covered node goes into the mark.
  let matched = '';
  covered.forEach(({ node, start, length }, i) => {
    const from = i === 0 ? Math.max(0, rawStart - start) : 0;
    const to = i === covered.length - 1 ? Math.max(from, Math.min(length, rawEnd - start)) : length;
    matched += node.nodeValue.slice(from, to);
  });
  mark.textContent = matched;

  // Anchor by index rather than nextSibling, which text nodes do not
  // consistently expose across DOM implementations.
  const insertAt = parent.childNodes.indexOf(first.node);
  if (insertAt === -1) return false;

  for (const { node } of covered) parent.removeChild(node);
  const reference = parent.childNodes[insertAt] ?? null;
  if (lead) parent.insertBefore(document.createTextNode(lead), reference);
  parent.insertBefore(mark, reference);
  if (tail) parent.insertBefore(document.createTextNode(tail), mark.nextSibling);

  return true;
}

/** Converts an index in the normalized string to an index in the raw string. */
function mapNormalizedToRaw(rawText, normalizedIndex) {
  let normalized = 0;
  for (let rawIndex = 0; rawIndex < rawText.length; rawIndex += 1) {
    if (normalized >= normalizedIndex) return rawIndex;
    const character = rawText[rawIndex];
    if (/\s/.test(character)) {
      // Collapse runs of whitespace into a single normalized space.
      if (rawIndex > 0 && /\s/.test(rawText[rawIndex - 1])) continue;
      normalized += 1;
    } else if (/[^A-Za-z0-9]/.test(character)) {
      // Punctuation and symbols are dropped entirely.
      continue;
    } else {
      normalized += 1;
    }
  }
  return rawText.length;
}

/**
 * Removes every mark previously added, restoring the original text nodes.
 *
 * Walks the tree rather than relying on querySelectorAll so this works in any
 * host that provides a DOM subset, and so re-running is guaranteed to be a
 * clean operation.
 */
export function clearHighlights(root) {
  if (!root) return 0;

  const found = [];
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    if (!node) continue;
    if (node.nodeType === Node.ELEMENT_NODE && node.className === MARK_CLASS) {
      found.push(node);
      continue;
    }
    for (const child of node.childNodes ?? []) stack.push(child);
  }

  for (const mark of found) {
    const parent = mark.parentNode;
    if (!parent) continue;
    // Snapshot the children first: insertBefore moves a node, but relying on
    // that side effect to empty the mark is fragile in a partial DOM.
    const children = [...(mark.childNodes ?? [])];
    for (const child of children) parent.insertBefore(child, mark);
    parent.removeChild(mark);
    parent.normalize?.();
  }
  return found.length;
}
