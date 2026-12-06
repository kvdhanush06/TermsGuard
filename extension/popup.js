/**
 * TermsGuard popup.
 *
 * The popup is how you get at an analysis TermsGuard has already stored for the
 * current tab. It does not analyse anything itself. The background service worker
 * owns extraction, the provider call, and the history store — the popup just
 * renders what `getPageReport` hands back.
 *
 * A few rules this file follows:
 *   - Untrusted text (titles, summaries, clause quotes, categories) is run through
 *     `escapeHtml` before it touches innerHTML.
 *   - No inline scripts, no inline event handlers. MV3 bans inline script anyway, so
 *     every control is wired with `addEventListener`.
 *   - Every privileged call degrades gracefully. If the service worker is asleep, the
 *     popup wakes it and retries once; a second failure becomes a real error state.
 *   - The popup works on any tab, even `chrome://` pages where there is nothing to
 *     read.
 */

import { CATEGORY_GROUPS, categoryLabel } from './core/taxonomy.js';
import { DOC_TYPE_LABELS } from './core/hash.js';
import { escapeHtml, clampText, sortBySeverity, hostOf, isHttpUrl } from './core/util.js';
import { summarizeResourceObservations } from './core/tracker.js';
import { readActiveTabResources } from './platform/browser.js';

const THEME_KEY = 'prefs';
const MAX_CARE_ITEMS = 8;
const MAX_CLAUSES = 24;
const MAX_EVIDENCE = 4;

const getElementById = (id) => document.getElementById(id);

/** Everything the current render depends on. */
const state = {
  url: '',
  host: '',
  tabId: null,
  analysis: null,
  timeline: [],
  changeCount: 0,
  changeCounts: { significant: 0, moderate: 0, minor: 0 },
  query: '',
  showAbsent: false,
  compare: { older: '', newer: '', output: null },
};

/* -------------------------------------------------------------------------- */
/* Extension API plumbing                                                      */
/* -------------------------------------------------------------------------- */

const storageGet = (keys) => new Promise((resolve) => {
  try {
    chrome.storage.local.get(keys, (items) => resolve(items ?? {}));
  } catch {
    resolve({});
  }
});

const storageSet = (items) => new Promise((resolve) => {
  try {
    chrome.storage.local.set(items, () => resolve());
  } catch {
    resolve();
  }
});

/** One message round-trip. Never rejects: failures come back as `{ ok: false }`. */
function sendOnce(message) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        // lastError must be read or Chrome logs an unchecked-error warning.
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: 'WORKER_ASLEEP', detail: chrome.runtime.lastError.message });
          return;
        }
        resolve(response ?? { ok: false, error: 'NO_RESPONSE' });
      });
    } catch (error) {
      resolve({ ok: false, error: 'WORKER_ASLEEP', detail: String(error?.message ?? error) });
    }
  });
}

/**
 * Sends a message to the service worker.
 *
 * MV3 service workers are evicted aggressively, so the very first message
 * after the popup opens can hit a closed port. When that happens we ping to
 * wake the worker and retry exactly once; a second failure is a real error and
 * is surfaced to the caller.
 */
async function sendMessage(message, attempt = 0) {
  const result = await sendOnce(message);
  const wakeable = result?.error === 'WORKER_ASLEEP' || result?.error === 'NO_RESPONSE';
  if (result?.ok || !wakeable || attempt >= 1) return result;
  await sendOnce({ action: 'ping' });
  return sendOnce(message);
}

/** The active tab, or null when the popup has no tab to work with. */
function activeTab() {
  return new Promise((resolve) => {
    try {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => resolve(tabs?.[0] ?? null));
    } catch {
      resolve(null);
    }
  });
}

/* -------------------------------------------------------------------------- */
/* Theme                                                                       */
/* -------------------------------------------------------------------------- */

function prefersDark() {
  try {
    return Boolean(window.matchMedia?.('(prefers-color-scheme: dark)')?.matches);
  } catch {
    return false;
  }
}

function applyTheme(darkMode) {
  document.body.classList.toggle('dark', darkMode);
  const button = getElementById('theme-toggle');
  if (!button) return;
  button.setAttribute('aria-pressed', String(darkMode));
  button.setAttribute('aria-label', darkMode ? 'Switch to light theme' : 'Switch to dark theme');
  button.title = darkMode ? 'Switch to light theme' : 'Switch to dark theme';
  button.textContent = darkMode ? '\u2600' : '\u263E';
}

async function loadTheme() {
  const stored = await storageGet(THEME_KEY);
  const prefs = stored?.[THEME_KEY];
  // First run (no stored preference) follows the operating system.
  const darkMode = typeof prefs?.darkMode === 'boolean' ? prefs.darkMode : prefersDark();
  applyTheme(darkMode);
  return darkMode;
}

async function toggleTheme() {
  const next = !document.body.classList.contains('dark');
  applyTheme(next);
  await storageSet({ [THEME_KEY]: { ...(await storageGet(THEME_KEY))?.[THEME_KEY], darkMode: next } });
  setStatus(next ? 'Dark mode on.' : 'Light mode on.', 'ok');
}

/* -------------------------------------------------------------------------- */
/* View + status plumbing                                                      */
/* -------------------------------------------------------------------------- */

const VIEWS = ['view-loading', 'view-unsupported', 'view-empty', 'view-error'];

/** Shows exactly one state view, or the report when `name` is 'report'. */
function showView(name) {
  for (const id of VIEWS) {
    const node = getElementById(id);
    if (node) node.hidden = id !== name;
  }
  const report = getElementById('report');
  if (report) report.hidden = name !== 'report';
  const toolbar = getElementById('toolbar');
  if (toolbar) toolbar.hidden = name !== 'report';
  const footer = getElementById('app-footer');
  if (footer) footer.hidden = name !== 'report';
  if (name === 'view-loading') getElementById('view-loading')?.setAttribute('aria-busy', 'true');
  else getElementById('view-loading')?.setAttribute('aria-busy', 'false');
}

function setStatus(message, kind = '') {
  const node = getElementById('status');
  if (!node) return;
  node.textContent = message;
  node.className = `status ${kind}`.trim();
}

/* -------------------------------------------------------------------------- */
/* Formatting helpers                                                          */
/* -------------------------------------------------------------------------- */

/** Formats a timestamp defensively; unusable values render as a dash. */
function formatDate(value) {
  const stamp = Number(value);
  if (!Number.isFinite(stamp) || stamp <= 0) return '\u2014';
  try {
    return new Date(stamp).toLocaleString(undefined, {
      year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    });
  } catch {
    return new Date(stamp).toISOString();
  }
}

/** First 8 characters of a content hash: enough to fingerprint, short enough to read. */
function shortHash(hash) {
  const text = String(hash ?? '').trim();
  return text ? text.slice(0, 8) : '\u2014';
}

/** Maps any risk/severity value onto one of the three CSS classes. */
function levelClass(level) {
  const value = String(level ?? '').toLowerCase();
  if (value === 'high' || value === 'critical') return 'high';
  if (value === 'medium' || value === 'moderate') return 'medium';
  return 'low';
}

function plural(count, singular, pluralForm) {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

function scoreOf(value) {
  const score = Number(value);
  return Number.isFinite(score) ? Math.round(score) : null;
}

/** Lowercased haystack used by the live filter; also marks the data-search hook. */
function haystack(...parts) {
  return parts.filter(Boolean).join(' \u2014 ').toLowerCase();
}

function section(title, options = {}, body = '') {
  const { id, note, extra = '' } = options;
  const heading = id
    ? `<h2 class="section-title" id="${escapeHtml(id)}">${escapeHtml(title)}</h2>`
    : `<h2 class="section-title">${escapeHtml(title)}</h2>`;
  const noteHtml = note ? `<span class="section-note">${escapeHtml(note)}</span>` : '';
  // Only reference a heading id that actually exists on this section.
  const labelledBy = id ? ` aria-labelledby="${escapeHtml(id)}"` : ' aria-label="' + escapeHtml(title) + '"';
  return `
    <section class="section"${labelledBy}>
      <div class="section-head">${heading}${noteHtml}</div>
      ${extra}
      ${body}
    </section>`;
}

/* -------------------------------------------------------------------------- */
/* Section renderers                                                           */
/* -------------------------------------------------------------------------- */

/** (a) Which document this is. */
function renderPageHeader(analysis) {
  const meta = analysis?.meta ?? {};
  const title = clampText(meta.title || state.host || 'Legal document', 140);
  const url = meta.url || state.url;
  const docType = DOC_TYPE_LABELS[meta.docType] ?? 'Legal Document';
  const bits = [docType];
  if (meta.version) bits.push(`v${clampText(meta.version, 40)}`);
  if (meta.effectiveDate) bits.push(`Effective ${clampText(meta.effectiveDate, 20)}`);
  if (meta.retrievedAt) bits.push(`Captured ${formatDate(Date.parse(meta.retrievedAt))}`);
  if (meta.language) bits.push(`Language ${clampText(meta.language, 35)}`);
  if (meta.extractionMethod && meta.extractionMethod !== 'unknown') {
    bits.push(`Source ${clampText(meta.extractionMethod, 50)}`);
  }
  if (meta.engine === 'local') bits.push('On-device analysis');
  else if (meta.providerLabel) bits.push(clampText(meta.providerLabel, 40));
  bits.push(`Analysed ${formatDate(meta.analyzedAt)}`);

  return `
    <div class="page-head">
      <h2 id="doc-title">${escapeHtml(title)}</h2>
      ${url ? `<a class="url" href="${escapeHtml(url)}" target="_blank" rel="noreferrer noopener">${escapeHtml(url)}</a>` : ''}
      <div class="doc-meta">${bits.map((bit) => `<span>${escapeHtml(bit)}</span>`).join('')}</div>
    </div>`;
}

/** (b) The headline number: level, score and why. */
function renderRisk(analysis) {
  const risk = analysis?.risk ?? {};
  const level = String(risk.level ?? 'Medium');
  const score = scoreOf(risk.score);
  const rationale = String(risk.rationale ?? '');
  return `
    <div class="risk-badge risk-${levelClass(level)}" role="group" aria-label="Overall risk: ${escapeHtml(level)}${score === null ? '' : `, score ${score} of 100`}">
      <div class="risk-level">
        <span class="risk-kicker">Overall risk</span>
        <span class="risk-name">${escapeHtml(level)}</span>
      </div>
      <span class="risk-score" aria-hidden="true">${score === null ? '\u2014' : score}</span>
    </div>
    ${rationale ? `<div class="section"><p class="risk-rationale">${escapeHtml(clampText(rationale, 400))}</p></div>` : ''}`;
}

/** (c) The short, prioritised "what should I care about" list. */
function renderCareAbout(analysis) {
  const items = sortBySeverity(analysis?.careAbout ?? []).slice(0, MAX_CARE_ITEMS);
  if (items.length === 0) {
    return section('What should I care about?', { id: 'h-care' },
      '<p class="summary-text" data-empty="care">This document raised no specific concerns.</p>');
  }
  const rows = items.map((item) => {
    const detail = String(item.detail ?? '');
    return `
      <li class="care-item" data-search="${escapeHtml(haystack(item.title, detail))}">
        <div class="care-text">
          <div class="care-title">${escapeHtml(clampText(item.title ?? '', 160))}</div>
          ${detail ? `<p class="care-detail">${escapeHtml(clampText(detail, 240))}</p>` : ''}
        </div>
        <span class="sev-chip sev-${levelClass(item.severity)}">${escapeHtml(item.severity ?? 'Low')}</span>
      </li>`;
  }).join('');
  return section('What should I care about?', { id: 'h-care', note: plural(items.length, 'point', 'points') },
    `<ul class="care-list">${rows}</ul>`);
}

/** (d) Change banner: only when this URL has more than one stored version. */
function renderChangeBanner() {
  const versions = state.timeline.length;
  const total = Number(state.changeCount) || 0;
  if (versions <= 1 && total <= 0) return '';

  const counts = state.changeCounts ?? {};
  const pills = [
    ['significant', counts.significant ?? 0],
    ['moderate', counts.moderate ?? 0],
    ['minor', counts.minor ?? 0],
  ].map(([kind, value]) => `<span class="count-pill is-${escapeHtml(kind)}">${Number(value) || 0} ${escapeHtml(kind)}</span>`).join('');

  const headline = total > 0
    ? `${plural(total, 'change', 'changes')} detected`
    : plural(versions, 'version', 'versions') + ' tracked';
  const sub = versions > 1
    ? `First seen ${formatDate(state.timeline[versions - 1]?.capturedAt)}.`
    : 'First version of this document is stored.';

  return `
    <div class="change-banner" role="note" aria-label="${escapeHtml(headline)}">
      <span class="change-icon" aria-hidden="true">&#9888;</span>
      <div class="change-body">
        <strong>${escapeHtml(headline)}</strong>
        <p>${escapeHtml(sub)}</p>
        <div class="change-counts">${pills}</div>
      </div>
    </div>`;
}

/** (e) The overall summary in plain English. */
function renderSummary(analysis) {
  const summary = clampText(analysis?.summary ?? '', 1200);
  const extraction = analysis?.extraction;
  const coverage = extraction?.complete === false
    ? `<p class="summary-text" role="status"><strong>Partial analysis.</strong> Analyzed ${Number(extraction.analyzedChars) || 0} of ${Number(extraction.sourceChars) || 0} extracted characters; `
      + `${Number(extraction.omittedChars) || 0} were omitted (${escapeHtml(extraction.reason || 'limit reached')}).</p>`
    : '';
  return section('Summary', { id: 'h-summary' },
    `${coverage}${summary
      ? `<p class="summary-text" data-search="${escapeHtml(summary.toLowerCase())}">${escapeHtml(summary)}</p>`
      : '<p class="summary-text" data-empty="summary">No summary was produced for this document.</p>'}`);
}

/**
 * (f) Category coverage grid, grouped by CATEGORY_GROUPS.
 *
 * Only groups with at least one present category are rendered at all. Within a
 * rendered group, categories the document never mentions stay visible but
 * dimmed and collapsed, so the user can see both what is covered and what is
 * absent — silence in a policy is itself information.
 */
function renderCategories(analysis) {
  const categories = analysis?.categories ?? {};
  const groups = CATEGORY_GROUPS.map((group) => {
    const present = group.items.filter((item) => categories[item.id]?.present);
    if (present.length === 0) return '';
    const absent = group.items.filter((item) => !categories[item.id]?.present);

    const presentCells = present.map((item) => {
      const entry = categories[item.id];
      const detail = String(entry.detail ?? '');
      return `
        <div class="cat" data-search="${escapeHtml(haystack(categoryLabel(item.id), detail))}">
          <span class="sev-dot sev-${levelClass(entry.severity)}" aria-hidden="true"></span>
          <div class="cat-text">
            <div class="cat-label">${escapeHtml(categoryLabel(item.id))}</div>
            ${detail ? `<p class="cat-detail">${escapeHtml(clampText(detail, 180))}</p>` : ''}
          </div>
        </div>`;
    }).join('');

    const absentCells = absent.map((item) => `
      <div class="cat is-absent" data-absent="1"
           data-search="${escapeHtml(haystack(categoryLabel(item.id)))}"${state.showAbsent ? '' : ' hidden'}>
        <span class="sev-dot" aria-hidden="true"></span>
        <div class="cat-text">
          <div class="cat-label">${escapeHtml(categoryLabel(item.id))}</div>
          <div class="cat-detail">Not mentioned</div>
        </div>
      </div>`).join('');

    const toggle = absent.length
      ? `<button class="cat-absent-toggle" type="button" data-action="toggle-absent"
                 aria-expanded="${String(state.showAbsent)}">
           ${state.showAbsent ? 'Hide' : 'Show'} ${plural(absent.length, 'category', 'categories')} not mentioned
         </button>`
      : '';

    return `
      <div class="cat-group" data-group="${escapeHtml(group.id)}">
        <div class="cat-group-head">
          <h3 class="cat-group-title">${escapeHtml(group.label)}</h3>
          <span class="cat-group-count">${present.length} of ${group.items.length}</span>
        </div>
        <div class="cat-grid">${presentCells}${absentCells}</div>
        ${toggle}
      </div>`;
  }).filter(Boolean);

  if (groups.length === 0) {
    return section('Category coverage', { id: 'h-categories' },
      '<p class="summary-text" data-empty="categories">This document did not match any category TermsGuard tracks.</p>');
  }

  const total = CATEGORY_GROUPS.reduce((sum, group) => (
    sum + group.items.filter((item) => categories[item.id]?.present).length
  ), 0);

  return section('Category coverage', { id: 'h-categories', note: `${total} mentioned` },
    groups.join(''));
}

/** Optional supporting lists: key points and red flags. */
function renderSupportingLists(analysis) {
  const keyPoints = (analysis?.keyPoints ?? []).slice(0, 10);
  const redFlags = (analysis?.redFlags ?? []).slice(0, 10);
  if (keyPoints.length === 0 && redFlags.length === 0) return '';

  const blocks = [];
  if (keyPoints.length) {
    blocks.push(section('Key points', { id: 'h-keypoints', note: plural(keyPoints.length, 'point', 'points') },
      `<ul class="mini-list">${keyPoints.map((point) => `<li data-search="${escapeHtml(haystack(point))}">${escapeHtml(clampText(point, 300))}</li>`).join('')}</ul>`));
  }
  if (redFlags.length) {
    blocks.push(section('Red flags', { id: 'h-redflags', note: plural(redFlags.length, 'flag', 'flags') },
      `<ul class="mini-list is-flags">${redFlags.map((flag) => `<li data-search="${escapeHtml(haystack(flag))}">${escapeHtml(clampText(flag, 300))}</li>`).join('')}</ul>`));
  }
  return blocks.join('');
}

/**
 * (g) Important clauses, each expandable to reveal the full plain-English
 * breakdown and the quoted evidence it was derived from.
 *
 * Uses native <details>/<summary> so disclosure is keyboard operable and
 * announced correctly without any custom ARIA bookkeeping.
 */
function renderClauses(analysis) {
  const clauses = sortBySeverity(analysis?.clauses ?? []).slice(0, MAX_CLAUSES);
  if (clauses.length === 0) {
    return section('Important clauses', { id: 'h-clauses' },
      '<p class="summary-text" data-empty="clauses">No individual clauses were extracted from this document.</p>');
  }

  const items = clauses.map((clause, index) => {
    const evidence = (clause.evidence ?? []).slice(0, MAX_EVIDENCE);
    const category = clause.category ? categoryLabel(clause.category) : '';
    const search = haystack(clause.clauseText, clause.plainEnglish, clause.whyItMatters, clause.userImpact, category);

    const field = (label, value) => (value
      ? `<div class="clause-field">
           <span class="field-label">${escapeHtml(label)}</span>
           <span>${escapeHtml(clampText(value, 700))}</span>
         </div>`
      : '');

    const evidenceHtml = evidence.length
      ? `<div class="clause-field">
           <span class="field-label">Evidence from the document</span>
           <ul class="evidence-list">
             ${evidence.map((item) => {
               const quote = typeof item === 'string' ? item : item.quote;
               const span = typeof item === 'object' && Number.isInteger(item.start)
                 ? `<small>Analyzed-text span ${item.start}-${item.end} (${escapeHtml(item.quality)}); verify against the original page.</small>`
                 : '<small>Source span unverified</small>';
               return `<li><blockquote class="clause-quote">${escapeHtml(clampText(quote, 320))}</blockquote>${span}</li>`;
             }).join('')}
           </ul>
         </div>`
      : '';

    return `
      <li>
        <details class="clause" data-search="${escapeHtml(search)}">
          <summary aria-label="${escapeHtml(`Show details for clause ${index + 1}`)}">
            <span class="clause-title">${escapeHtml(clampText(clause.clauseText || clause.plainEnglish || 'Clause', 150))}</span>
            <span class="sev-chip sev-${levelClass(clause.severity)}">${escapeHtml(clause.severity ?? 'Low')}</span>
          </summary>
          <div class="clause-body">
            ${category ? `<div class="clause-field"><span class="field-label">Category</span><span>${escapeHtml(category)}</span></div>` : ''}
            ${field('In plain English', clause.plainEnglish)}
            ${field('Why it matters', clause.whyItMatters)}
            ${field('What it means for you', clause.userImpact)}
            ${evidenceHtml}
          </div>
        </details>
      </li>`;
  }).join('');

  return section('Important clauses', { id: 'h-clauses', note: plural(clauses.length, 'clause', 'clauses') },
    `<ul class="clause-list">${items}</ul>`);
}

/** (h) Actions: copy, full report, website profile. */
function renderActions() {
  const hasHost = Boolean(state.host);
  return `
    <div class="actions" role="group" aria-label="Actions">
      <button class="btn is-primary" type="button" data-action="copy">Copy summary</button>
      <button class="btn" type="button" data-action="open-report"${state.url ? '' : ' disabled'}>Open full analysis</button>
      <button class="btn" type="button" data-action="open-trust"${hasHost ? '' : ' disabled'}>Website profile</button>
    </div>`;
}

/**
 * (i) Version history for this URL, with a compare control.
 *
 * The timeline rows come straight from `getPageReport`. Selecting two versions
 * compares the lightweight fields the worker returns (risk, score, hash and
 * change counts); the full clause-level diff lives on the report page.
 */
function renderHistory() {
  const timeline = state.timeline;
  if (timeline.length === 0) return '';

  const rows = timeline.map((entry, index) => {
    const counts = entry.changeCounts ?? {};
    const changeBits = [
      `${Number(counts.significant) || 0} significant`,
      `${Number(counts.moderate) || 0} moderate`,
      `${Number(counts.minor) || 0} minor`,
    ];
    return `
      <li class="version-row${index === 0 ? ' is-current' : ''}">
        <div class="version-main">
          <div class="version-line">
            <strong>${escapeHtml(entry.version ? `v${clampText(entry.version, 40)}` : `Capture ${timeline.length - index}`)}</strong>
            <span class="sev-chip sev-${levelClass(entry.risk)}">${escapeHtml(entry.risk ?? 'Medium')}</span>
            ${entry.riskScore === null || entry.riskScore === undefined ? '' : `<span class="count-pill">${escapeHtml(String(entry.riskScore))}/100</span>`}
            ${index === 0 ? '<span class="version-tag">current</span>' : ''}
          </div>
          <div class="version-date">
            ${escapeHtml(formatDate(entry.capturedAt))} &middot;
            <span class="version-hash">${escapeHtml(shortHash(entry.hash))}</span> &middot;
            <span>${escapeHtml(plural(Number(entry.changeCount) || 0, 'change', 'changes'))}</span>
          </div>
          <div class="version-date">${escapeHtml(changeBits.join(' \u00b7 '))}</div>
        </div>
      </li>`;
  }).join('');

  const options = timeline.map((entry, index) => {
    const label = `${timeline.length - index}. ${entry.version ? `v${entry.version}` : 'capture'} \u00b7 ${formatDate(entry.capturedAt)}`;
    return `<option value="${index}">${escapeHtml(label)}</option>`;
  }).join('');

  const canCompare = timeline.length > 1;
  const compareBox = canCompare
    ? `
      <div class="compare-box">
        <div class="field">
          <label for="compare-older">Older version</label>
          <select id="compare-older" data-compare="older">${options}</select>
        </div>
        <div class="field">
          <label for="compare-newer">Newer version</label>
          <select id="compare-newer" data-compare="newer">${options}</select>
        </div>
      </div>
      <div class="compare-actions">
        <button class="btn" type="button" data-action="compare">Compare selected</button>
        <span class="section-note">${escapeHtml(plural(timeline.length, 'version', 'versions'))} stored for this URL</span>
      </div>
      <div class="compare-out" id="compare-output" role="status" aria-live="polite"${state.compare.output ? '' : ' hidden'}></div>`
    : `<p class="section-note">TermsGuard has seen this document once. Reload the policy later to detect changes.</p>`;

  return section('Version history', { id: 'h-history' },
    `<ul class="history-list">${rows}</ul>${compareBox}`);
}

/** Assembles the whole report in the required order: a -> j. */
function renderReport() {
  const analysis = state.analysis;
  const report = getElementById('report');
  if (!report || !analysis) return;

  report.innerHTML = [
    renderPageHeader(analysis),
    renderRisk(analysis),
    renderCareAbout(analysis),
    renderChangeBanner(),
    renderSummary(analysis),
    renderCategories(analysis),
    renderClauses(analysis),
    renderSupportingLists(analysis),
    renderActions(),
    renderHistory(),
  ].join('');

  const hostLabel = getElementById('footer-host');
  if (hostLabel) hostLabel.textContent = state.host ? `Data for ${state.host}` : '';
  showView('report');
  applyFilter();
}

/* -------------------------------------------------------------------------- */
/* Live filter                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Filters the visible clauses and categories as the user types.
 *
 * Every filterable node carries a lowercased `data-search` haystack, so the
 * filter is a single substring test per node and never rewrites text, which
 * keeps the escaping guarantees of the original render intact.
 */
function applyFilter() {
  const report = getElementById('report');
  if (!report) return 0;
  const query = state.query.trim().toLowerCase();
  const nodes = report.querySelectorAll('[data-search]');

  let visible = 0;
  for (const node of nodes) {
    const text = node.getAttribute('data-search') ?? '';
    const matches = !query || text.includes(query);
    if (node.hasAttribute('data-absent')) {
      // An absent category is hidden by the collapse toggle, not by the filter.
      // If it matches the query, reveal it so searching is never a dead end.
      if (query && matches) node.hidden = false;
    } else {
      node.classList.toggle('is-filtered-out', !matches);
    }
    if (matches) visible += 1;
  }

  // Collapse a whole group or list once every one of its rows is filtered out.
  for (const group of report.querySelectorAll('.cat-group')) {
    group.hidden = group.querySelectorAll('.cat:not(.is-filtered-out)').length === 0;
  }
  for (const list of report.querySelectorAll('.clause-list, .care-list, .mini-list')) {
    const kept = list.querySelectorAll(':scope > li:not(.is-filtered-out), :scope > li > *:not(.is-filtered-out)');
    list.hidden = Boolean(query) && kept.length === 0;
  }

  const count = report.querySelector('#filter-count');
  if (count) {
    count.textContent = query
      ? `${plural(visible, 'match', 'matches')} for \u201c${clampText(state.query, 40)}\u201d`
      : '';
    count.hidden = !query;
  }
  return visible;
}

/* -------------------------------------------------------------------------- */
/* Copy to clipboard                                                           */
/* -------------------------------------------------------------------------- */

function clauseTextBlock(clause) {
  const lines = [`* [${clause.severity ?? 'Low'}] ${clampText(clause.clauseText || clause.plainEnglish || '', 200)}`];
  if (clause.plainEnglish) lines.push(`    Plain English: ${clampText(clause.plainEnglish, 300)}`);
  if (clause.whyItMatters) lines.push(`    Why it matters: ${clampText(clause.whyItMatters, 300)}`);
  if (clause.userImpact) lines.push(`    Impact: ${clampText(clause.userImpact, 300)}`);
  for (const item of (clause.evidence ?? []).slice(0, 2)) {
    const quote = typeof item === 'string' ? item : item.quote;
    lines.push(`    Evidence: "${clampText(quote, 240)}"`);
  }
  return lines.join('\n');
}

/** Category lines, grouped exactly as the on-screen grid groups them. */
function categoryTextBlock(analysis) {
  const categories = analysis.categories ?? {};
  const lines = [];
  for (const group of CATEGORY_GROUPS) {
    const hits = group.items.filter((item) => categories[item.id]?.present);
    if (hits.length === 0) continue;
    lines.push(`${group.label}:`);
    for (const item of hits) {
      const entry = categories[item.id];
      const detail = entry.detail ? ` - ${clampText(entry.detail, 160)}` : '';
      lines.push(`  * [${entry.severity ?? 'Low'}] ${categoryLabel(item.id)}${detail}`);
    }
  }
  return lines.join('\n');
}

/** Builds the plain-text export written by the "Copy summary" button. */
function buildSummaryText() {
  const analysis = state.analysis;
  if (!analysis) return '';
  const meta = analysis.meta ?? {};
  const risk = analysis.risk ?? {};
  const rule = '='.repeat(40);
  const thin = '-'.repeat(40);
  const lines = [];

  lines.push('TERMSGUARD ANALYSIS', rule);
  lines.push(`Document:  ${meta.title || state.host || 'Legal document'}`);
  lines.push(`URL:       ${meta.url || state.url}`);
  lines.push(`Type:      ${DOC_TYPE_LABELS[meta.docType] ?? 'Legal Document'}`);
  if (meta.version) lines.push(`Version:   ${meta.version}`);
  if (meta.effectiveDate) lines.push(`Effective: ${meta.effectiveDate}`);
  lines.push(`Analysed:  ${formatDate(meta.analyzedAt)}`);
  lines.push(`Provider:  ${meta.engine === 'local' ? 'TermsGuard on-device analyzer' : (meta.providerLabel || 'unknown')}`);
  lines.push('');

  const score = scoreOf(risk.score);
  lines.push(`RISK: ${risk.level ?? 'Medium'}${score === null ? '' : ` (${score}/100)`}`);
  if (risk.rationale) lines.push(clampText(risk.rationale, 500));
  lines.push('');

  const careAbout = sortBySeverity(analysis.careAbout ?? []).slice(0, MAX_CARE_ITEMS);
  if (careAbout.length) {
    lines.push('WHAT SHOULD I CARE ABOUT', thin);
    for (const item of careAbout) {
      lines.push(`* [${item.severity ?? 'Low'}] ${item.title ?? ''}`);
      if (item.detail) lines.push(`    ${clampText(item.detail, 300)}`);
    }
    lines.push('');
  }

  const categories = categoryTextBlock(analysis);
  if (categories) lines.push('CATEGORIES MENTIONED', thin, categories, '');

  const clauses = sortBySeverity(analysis.clauses ?? []).slice(0, 10);
  if (clauses.length) {
    lines.push('TOP CLAUSES', thin);
    for (const clause of clauses) lines.push(clauseTextBlock(clause));
    lines.push('');
  }

  const flags = analysis.redFlags ?? [];
  if (flags.length) {
    lines.push('RED FLAGS', thin);
    for (const flag of flags.slice(0, 10)) lines.push(`* ${clampText(flag, 300)}`);
    lines.push('');
  }

  if (state.timeline.length > 1) {
    lines.push('VERSIONS', thin);
    state.timeline.forEach((entry, index) => {
      const label = entry.version ? `v${entry.version}` : 'capture';
      const hash = entry.hash ? shortHash(entry.hash) : '-';
      lines.push(`${state.timeline.length - index}. ${label} - ${formatDate(entry.capturedAt)} - ${hash} (${entry.changeCount ?? 0} changes)`);
    });
    lines.push('');
  }

  lines.push(thin);
  lines.push(`Copied ${new Date().toLocaleString()} from TermsGuard.`);
  lines.push('Analysis stored locally by TermsGuard. Raw page text is never saved.');
  return lines.join('\n');
}

/** Clipboard write with a textarea fallback for engines that block the async API. */
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', 'readonly');
      area.className = 'sr-only';
      document.body.appendChild(area);
      area.select();
      const copied = document.execCommand('copy');
      area.remove();
      return copied;
    } catch {
      return false;
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Data loading                                                                */
/* -------------------------------------------------------------------------- */

/** Loads the stored report for the current tab and renders it. */
async function load() {
  showView('view-loading');
  const tab = await activeTab();
  const url = tab?.url ?? '';
  state.tabId = tab?.id ?? null;
  state.url = url;
  state.host = hostOf(url);

  // A chrome:// or extension page has no document to read: say so plainly
  // instead of showing a misleading "no analysis" empty state.
  if (url && !isHttpUrl(url)) {
    const detail = getElementById('unsupported-detail');
    if (detail) {
      detail.innerHTML = `TermsGuard can only read web pages. This tab is <code>${escapeHtml(url.split(':')[0])}:</code> and has no policy document.`;
    }
    showView('view-unsupported');
    return;
  }

  const response = await sendMessage({ action: 'getPageReport', url });
  if (!response?.ok) {
    showError(response);
    return;
  }

  state.analysis = response.analysis ?? null;
  state.timeline = Array.isArray(response.timeline) ? response.timeline : [];
  state.changeCount = Number(response.changeCount) || 0;
  state.changeCounts = { significant: 0, moderate: 0, minor: 0, ...(response.changeCounts ?? {}) };
  state.compare = { older: '', newer: '', output: null };

  if (!state.analysis) {
    showView('view-empty');
    return;
  }
  renderReport();
}

/** Take a user-requested, current-page snapshot of browser-visible resource timing. */
async function observePageResources() {
  const output = getElementById('resource-observation');
  const button = getElementById('observe-resources');
  if (!output || !button) return;
  button.disabled = true;
  output.textContent = 'Reading the browser-visible resource snapshot…';
  try {
    const entries = await readActiveTabResources(state.tabId);
    const summary = summarizeResourceObservations(entries, state.url);
    if (!summary.scanned) {
      output.textContent = 'Resource observation is unavailable for this page.';
      return;
    }
    const lines = summary.domains.map((domain) => (
      `${domain.host} — ${domain.requests} ${domain.requests === 1 ? 'request' : 'requests'}`
      + `${domain.initiatorTypes.length ? ` (${domain.initiatorTypes.join(', ')})` : ''}`
    ));
    output.textContent = [
      `Partial observation: ${summary.domains.length} cross-origin ${summary.domains.length === 1 ? 'domain' : 'domains'} visible in browser resource timing.`,
      ...(lines.length ? lines : ['No cross-origin entries were visible in this snapshot.']),
      'These observations do not identify trackers and may omit requests. Data is shown only here and is not saved or sent.',
    ].join('\n');
  } catch {
    output.textContent = 'The browser could not expose resource timing for this page. Try a regular web page after it finishes loading.';
  } finally {
    button.disabled = false;
  }
}

/** Renders a recoverable error with a detail line and a retry affordance. */
function showError(response) {
  const detail = getElementById('error-detail');
  const code = String(response?.error ?? 'UNKNOWN');
  const messages = {
    INVALID_URL: 'This URL cannot be analysed.',
    WORKER_ASLEEP: 'The TermsGuard background worker is not responding. It may have just been restarted by the browser.',
    NO_RESPONSE: 'The background worker did not answer in time.',
    UNKNOWN_ACTION: 'This version of TermsGuard cannot answer that request. Try reloading the extension.',
  };
  if (detail) {
    const text = messages[code] ?? 'The background worker returned an unexpected error.';
    detail.textContent = response?.detail ? `${text} (${code}: ${response.detail})` : `${text} (${code})`;
  }
  showView('view-error');
}

/**
 * Asks the content script in the active tab to run the pipeline now.
 *
 * The popup deliberately does not extract text itself: the content script owns
 * extraction, and the background worker owns the provider call. The popup only
 * pokes the content script, then re-reads the stored report.
 */
async function retryAnalysis() {
  const button = getElementById('retry-analyze');
  if (button) {
    button.disabled = true;
    button.textContent = 'Analysing\u2026';
  }
  setStatus('Running the analysis on this page\u2026');

  try {
    if (typeof chrome === 'undefined' || !chrome.scripting?.executeScript || state.tabId === null) {
      setStatus('TermsGuard cannot reach this tab. Reload the page and try again.', 'error');
      return;
    }
    const settingsResponse = await sendMessage({ action: 'getSettings' });
    const settings = settingsResponse?.ok ? settingsResponse.settings : null;
    const providerLabels = { groq: 'Groq', openai: 'OpenAI', gemini: 'Google Gemini' };
    const now = Date.now();
    const eligibleHostedProviders = !settings?.localOnly
      ? (settings?.providerOrder ?? []).filter((id) => providerLabels[id]
        && settings.apiKeys?.[id]
        && settings.providerConsents?.[id]?.version === 1
        && Number.isFinite(Number(settings.providerConsents[id].grantedAt))
        && Number(settings.providerConsents[id].grantedAt) > 0
        && Number(settings.providerConsents[id].grantedAt) <= now)
      : [];
    const allowHosted = eligibleHostedProviders.length > 0 && globalThis.confirm(
      `For this analysis, send the extracted policy text, page title, document type, and any detected version or effective date to ${eligibleHostedProviders.map((id) => providerLabels[id]).join(', ')} if needed? The page URL stays in this browser. Choose Cancel to analyze on this device only.`,
    );
    if (eligibleHostedProviders.length && !allowHosted) {
      setStatus('Using on-device analysis. No hosted AI provider will receive this page.');
    }
    await chrome.scripting.executeScript({
      target: { tabId: state.tabId },
      files: ['content/injected.js'],
    });
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId: state.tabId },
      func: (permitHosted) => globalThis.__termsGuard?.analyze({ force: true, allowHosted: permitHosted }) ?? null,
      args: [allowHosted],
    });
    const result = injection?.result;
    if (result?.ok) setStatus('Analysis finished.', 'ok');
    else setStatus('This page did not look like a legal document, so nothing was analysed.', 'error');
  } catch (error) {
    setStatus(`Could not analyse this tab: ${String(error?.message ?? error)}`, 'error');
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = 'Analyse this page now';
    }
    await load();
  }
}

/* -------------------------------------------------------------------------- */
/* Actions                                                                     */
/* -------------------------------------------------------------------------- */

/** Opens an extension page in a new tab, closing the popup on the way. */
function openExtensionPage(page, params = {}) {
  const query = new URLSearchParams(params).toString();
  const target = chrome.runtime.getURL(query ? `${page}?${query}` : page);
  chrome.tabs.create({ url: target });
  window.close();
}

/** Compares the two versions selected in the history controls. */
function runCompare() {
  const output = getElementById('compare-output');
  if (!output) return;

  const olderSelect = getElementById('compare-older');
  const newerSelect = getElementById('compare-newer');
  const older = state.timeline[Number(olderSelect?.value ?? 1)];
  const newer = state.timeline[Number(newerSelect?.value ?? 0)];

  if (!older || !newer) {
    output.hidden = false;
    output.textContent = 'Select two versions to compare.';
    return;
  }
  if (older.hash && newer.hash && older.hash === newer.hash) {
    output.hidden = false;
    output.textContent = 'These two captures have the same content hash, so nothing changed between them.';
    return;
  }

  const cell = (entry) => `
    <div class="compare-col">
      <h4>${escapeHtml(entry.version ? `v${entry.version}` : 'Capture')}</h4>
      <div>${escapeHtml(formatDate(entry.capturedAt))}</div>
      <div>Risk: <span class="sev-chip sev-${levelClass(entry.risk)}">${escapeHtml(entry.risk ?? 'Medium')}</span></div>
      <div>Score: ${entry.riskScore === null || entry.riskScore === undefined ? '\u2014' : escapeHtml(String(entry.riskScore))}/100</div>
      <div>Hash: <span class="version-hash">${escapeHtml(shortHash(entry.hash))}</span></div>
      <div>${escapeHtml(plural(Number(entry.changeCount) || 0, 'change', 'changes'))} at capture</div>
    </div>`;

  const delta = (scoreOf(newer.riskScore) ?? 0) - (scoreOf(older.riskScore) ?? 0);
  const deltaText = delta === 0
    ? 'The risk score did not move.'
    : `Risk score ${delta > 0 ? 'rose' : 'fell'} by ${Math.abs(delta)} points.`;

  output.hidden = false;
  output.innerHTML = `
    <div class="compare-grid">${cell(older)}${cell(newer)}</div>
    <p class="compare-delta${delta > 0 ? ' is-up' : delta < 0 ? ' is-down' : ''}">${escapeHtml(deltaText)}</p>
    <p class="compare-delta">Open the full analysis for the clause-level differences between these versions.</p>`;
  setStatus('Compared the two selected versions.', 'ok');
}

/** Deletes everything TermsGuard stores for the current document. */
async function deleteSiteData() {
  if (!state.url) {
    setStatus('There is nothing stored for this tab.', 'error');
    return;
  }
  const button = getElementById('delete-site');
  if (button) {
    button.disabled = true;
    button.textContent = 'Deleting\u2026';
  }
  try {
    const response = await sendMessage({ action: 'deleteSite', url: state.url });
    if (!response?.ok) {
      setStatus(`Could not delete this site's data (${response?.error ?? 'UNKNOWN'}).`, 'error');
      return;
    }
    state.analysis = null;
    state.timeline = [];
    state.changeCount = 0;
    setStatus(`Deleted the data TermsGuard held for ${state.host || 'this page'}.`, 'ok');
    showView('view-empty');
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = 'Delete this site\u2019s data';
    }
  }
}

/** Single delegated handler for every control inside the rendered report. */
async function onReportClick(event) {
  const target = event.target.closest?.('[data-action]');
  if (!target) return;
  const action = target.getAttribute('data-action');

  if (action === 'copy') {
    const text = buildSummaryText();
    if (!text) return;
    const copied = await copyText(text);
    setStatus(copied ? 'Summary copied to the clipboard.' : 'Could not access the clipboard.', copied ? 'ok' : 'error');
    return;
  }
  if (action === 'open-report') {
    openExtensionPage('report.html', { url: state.url });
    return;
  }
  if (action === 'open-trust') {
    openExtensionPage('trust.html', { host: state.host });
    return;
  }
  if (action === 'compare') {
    runCompare();
    return;
  }
  if (action === 'toggle-absent') {
    // Re-render is cheaper and safer than hand-toggling 20 nodes, and it keeps
    // the collapsed/expanded state in one place: `state.showAbsent`.
    state.showAbsent = !state.showAbsent;
    const scroll = getElementById('app')?.scrollTop ?? 0;
    renderReport();
    if (getElementById('app')) getElementById('app').scrollTop = scroll;
  }
}

/* -------------------------------------------------------------------------- */
/* Boot                                                                        */
/* -------------------------------------------------------------------------- */

function openOptions() {
  try {
    chrome.runtime.openOptionsPage();
  } catch {
    openExtensionPage('options.html');
  }
}

function wireEvents() {
  getElementById('theme-toggle')?.addEventListener('click', toggleTheme);
  getElementById('options-btn')?.addEventListener('click', openOptions);
  getElementById('empty-options')?.addEventListener('click', openOptions);
  getElementById('retry-analyze')?.addEventListener('click', retryAnalysis);
  getElementById('observe-resources')?.addEventListener('click', observePageResources);
  getElementById('error-retry')?.addEventListener('click', load);
  getElementById('unsupported-retry')?.addEventListener('click', load);
  getElementById('delete-site')?.addEventListener('click', deleteSiteData);

  const report = getElementById('report');
  report?.addEventListener('click', onReportClick);

  const search = getElementById('search-input');
  search?.addEventListener('input', () => {
    state.query = search.value ?? '';
    applyFilter();
  });
}

async function init() {
  wireEvents();
  await loadTheme();
  await load();
}

// The script is a module, so it is deferred and the DOM is already parsed.
void init();











