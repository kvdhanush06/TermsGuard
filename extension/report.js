/**
 * TermsGuard full report page.
 *
 * Renders the complete analysis of one document, read from `?url=`. The page is
 * a transparency surface: it always says which provider (or the local engine)
 * produced the text, what the risk level means, every category TermsGuard looks
 * for — including the ones the document never mentions — and every clause in plain
 * English with the evidence it came from.
 *
 * The background worker answers `getPageReport` with the latest analysis and the
 * version timeline, but only the change *counts*. The full change list is
 * recomputed here from the local store using the same `diffAnalyses` engine the
 * worker uses, so the page and the popup stay in agreement.
 */

import { CATEGORY_GROUPS, categoryLabel } from './core/taxonomy.js';
import { DOC_TYPE_LABELS } from './core/hash.js';
import { diffAnalyses, groupChangesBySignificance } from './core/diff.js';
import { getHistoryStore } from './core/storage.js';
import { getVersions } from './core/history.js';
import { escapeHtml, clampText, hostOf, isHttpUrl, sortBySeverity } from './core/util.js';

const THEME_KEY = 'prefs';

const getElementById = (id) => document.getElementById(id);

/** Promise wrapper around the callback-style extension messaging API. */
function sendMessage(message) {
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

const storageGet = (keys) => new Promise((resolve) => chrome.storage.local.get(keys, resolve));
const storageSet = (items) => new Promise((resolve) => chrome.storage.local.set(items, resolve));

/** Everything the page needs to render, and to build the copy/export text. */
const state = {
  url: '',
  host: '',
  analysis: null,
  timeline: [],
  diff: null,
};

/* -------------------------------------------------------------------------- */
/* Formatting helpers                                                          */
/* -------------------------------------------------------------------------- */

/** Formats a timestamp defensively: anything unusable renders as "Unknown". */
function formatDate(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return 'Unknown';
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? 'Unknown' : date.toLocaleString();
}

function textOr(value, fallback = 'Not stated') {
  return typeof value === 'string' && value.trim() ? value : fallback;
}

function plural(count, word) {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function severityClass(value) {
  const level = String(value ?? '').toLowerCase();
  return ['high', 'medium', 'low'].includes(level) ? level : 'none';
}

function setStatus(message) {
  const node = getElementById('status');
  if (!node) return;
  node.textContent = message;
  node.hidden = !message;
}

function show(sectionId) {
  const node = getElementById(sectionId);
  if (node) node.hidden = false;
}

/** Renders a non-fatal explanation into a section body. */
function renderNotice(containerId, heading, message) {
  const node = getElementById(containerId);
  if (!node) return;
  node.innerHTML = `<p class="notice"><strong>${escapeHtml(heading)}</strong> ${escapeHtml(message)}</p>`;
}

/** Renders a page-level error with a recovery path. */
function showFatal(heading, message) {
  const node = getElementById('fatal');
  if (!node) return;
  const back = `popup.html?url=${encodeURIComponent(state.url)}`;
  node.innerHTML = `
    <h2>${escapeHtml(heading)}</h2>
    <p>${escapeHtml(message)}</p>
    <p><a href="${escapeHtml(back)}">Back to the popup</a></p>
  `;
  node.hidden = false;
  setStatus('');
}

/* -------------------------------------------------------------------------- */
/* Theme: system preference by default, manual override persisted               */
/* -------------------------------------------------------------------------- */

function applyTheme(dark) {
  document.body.classList.toggle('dark', dark);
  const toggle = getElementById('theme-toggle');
  if (toggle) {
    toggle.textContent = dark ? '\u{1F319}' : '\u2600';
    toggle.setAttribute('aria-pressed', String(dark));
  }
}

async function initTheme() {
  let stored = null;
  try {
    stored = await storageGet(THEME_KEY);
  } catch {
    stored = null;
  }
  const prefersDark = globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
  const manual = stored?.[THEME_KEY]?.darkMode;
  applyTheme(typeof manual === 'boolean' ? manual : prefersDark);
}

function wireTheme() {
  getElementById('theme-toggle')?.addEventListener('click', async () => {
    const dark = !document.body.classList.contains('dark');
    applyTheme(dark);
    try {
      await storageSet({ [THEME_KEY]: { darkMode: dark } });
    } catch {
      // A failed preference write only costs persistence, not the current view.
    }
  });
}

/* -------------------------------------------------------------------------- */
/* 1. Document header and provider disclosure                                   */
/* -------------------------------------------------------------------------- */

/**
 * Renders document identity plus the mandatory transparency disclosure: which
 * provider saw the text, or that the run stayed on this device.
 */
function renderIntro(analysis) {
  const meta = analysis?.meta ?? {};
  const docType = meta.docType ?? 'other';
  const title = textOr(meta.title, 'Untitled document');
  const url = textOr(meta.url ?? state.url, '');

  document.title = `${title} - TermsGuard`;
  getElementById('doc-title').textContent = title;
  getElementById('doc-sub').textContent = `${DOC_TYPE_LABELS[docType] ?? 'Legal document'} on `
    + textOr(meta.host ?? hostOf(url), 'an unknown site');

  const coverage = analysis?.extraction;
  const coverageNotice = coverage?.complete === false
    ? `Partial extraction: analyzed ${Number(coverage.analyzedChars) || 0} of ${Number(coverage.sourceChars) || 0} characters; ${Number(coverage.omittedChars) || 0} omitted (${coverage.reason || 'limit reached'}). Findings may miss content beyond the analyzed section.`
    : '';

  const engine = String(meta.engine ?? 'unknown');
  const isLocal = engine.toLowerCase() === 'local' || engine.toLowerCase() === 'none';
  const note = getElementById('provider-note');

  if (note) {
    note.innerHTML = `${coverageNotice ? `<strong>${escapeHtml(coverageNotice)}</strong><br>` : ''}${isLocal
      ? '<strong>Analysed on this device.</strong> The built-in local engine produced this analysis, '
        + 'so no document text was sent to any provider.'
      : `<strong>Analysed by ${escapeHtml(textOr(meta.providerLabel, 'Unknown provider'))}.</strong> `
        + 'The text of this document was sent to that provider to produce this analysis. '
        + `Provider id: <code>${escapeHtml(meta.provider ?? 'unknown')}</code>, engine `
        + `<code>${escapeHtml(engine)}</code>. TermsGuard does not operate a server of its own.`}`;
  }

  const rows = [
    ['Document type', escapeHtml(DOC_TYPE_LABELS[docType] ?? 'Legal document')],
    ['URL', url
      ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(url)}</a>`
      : 'Unknown'],
    ['Analysed at', escapeHtml(formatDate(meta.analyzedAt))],
    ['Version', escapeHtml(textOr(meta.version, 'Not stated in the document'))],
    ['Effective date', escapeHtml(textOr(meta.effectiveDate, 'Not stated in the document'))],
    ['Content fingerprint', meta.contentHash ? `<code>${escapeHtml(meta.contentHash)}</code>` : 'Not available'],
    ['Stored versions', escapeHtml(state.timeline.length ? plural(state.timeline.length, 'version') : 'None')],
  ];
  getElementById('doc-meta').innerHTML = rows
    .map(([term, value]) => `<div class="meta-cell"><dt>${escapeHtml(term)}</dt><dd>${value}</dd></div>`)
    .join('');

  if (url) {
    getElementById('open-original').href = url;
    getElementById('back-to-site').href = url;
  }
  show('intro');
}

/* -------------------------------------------------------------------------- */
/* 2. Risk panel                                                               */
/* -------------------------------------------------------------------------- */

function renderRisk(analysis) {
  const risk = analysis?.risk ?? {};
  const level = textOr(risk.level, 'Unknown');
  const score = Number.isFinite(Number(risk.score)) ? Number(risk.score) : null;
  const meterLabel = score === null ? 'unavailable' : `${score} out of 100`;
  const width = score === null ? 0 : Math.max(0, Math.min(100, score));

  getElementById('risk-body').innerHTML = `
    <div class="risk-head">
      <p class="risk-level ${severityClass(level)}">${escapeHtml(level)} risk</p>
      <p class="risk-score">
        <span class="risk-score-value">${score === null ? '&#8212;' : escapeHtml(String(score))}</span>
        <span class="risk-score-max">out of 100</span>
      </p>
    </div>
    <div class="risk-meter" role="img" aria-label="Risk score ${escapeHtml(meterLabel)}, rated ${escapeHtml(level)}">
      <span class="risk-meter-fill ${severityClass(level)}" style="width:${width}%"></span>
    </div>
    <p class="risk-rationale">${escapeHtml(textOr(risk.rationale, 'No rationale was recorded for this analysis.'))}</p>
    <p class="hint">The score is an orientation aid, not legal advice. Read the clauses before deciding anything.</p>
  `;
  show('risk');
}

/* -------------------------------------------------------------------------- */
/* 3. Change report                                                            */
/* -------------------------------------------------------------------------- */

/** The three significance bands, in report order. */
const CHANGE_BANDS = [
  { id: 'significant', label: 'Significant', hint: 'A user right was removed, or a high-impact data practice was added.' },
  { id: 'moderate', label: 'Moderate', hint: 'A practice appeared or disappeared, or wording changed materially.' },
  { id: 'minor', label: 'Minor', hint: 'Cosmetic, reworded or severity-only movement.' },
];

/** Renders one change row with its direction tag and detail. */
function renderChange(change) {
  const direction = String(change?.direction ?? 'modified');
  return `
    <li class="change change-${escapeHtml(direction)}">
      <p class="change-head">
        <span class="change-label">${escapeHtml(change?.label ?? 'Change')}</span>
        <span class="tag tag-${escapeHtml(direction)}">${escapeHtml(direction)}</span>
      </p>
      <p class="change-detail">${escapeHtml(clampText(change?.detail ?? 'This item changed.', 400))}</p>
    </li>
  `;
}

/**
 * Renders the full change list grouped by significance. When no previous
 * version exists the section is hidden rather than faked.
 */
function renderChanges(diff, timeline) {
  if (!diff) {
    getElementById('changes').hidden = true;
    return;
  }

  if (diff.identical || !diff.changed) {
    const previous = timeline[1];
    const why = diff.identical
      ? 'The document content is byte-for-byte identical to the stored version.'
      : 'The stored diff found no substantive difference.';
    getElementById('changes-body').innerHTML = `
      <p class="notice"><strong>No changes detected.</strong> ${escapeHtml(why)}`
      + (previous ? ` Previous version captured ${escapeHtml(formatDate(previous.capturedAt))}.` : '')
      + '</p>';
    show('changes');
    return;
  }

  const groups = groupChangesBySignificance(diff);
  const bands = CHANGE_BANDS.map((band) => {
    const items = groups[band.id] ?? [];
    return `
      <section class="change-group change-group-${band.id}" aria-labelledby="h-change-${band.id}">
        <h3 id="h-change-${band.id}">${escapeHtml(band.label)}<span class="count-pill">${items.length}</span></h3>
        <p class="hint">${escapeHtml(band.hint)}</p>
        ${items.length
          ? `<ul class="change-list">${items.map(renderChange).join('')}</ul>`
          : '<p class="muted-line">None in this band.</p>'}
      </section>
    `;
  }).join('');

  const against = timeline[1] ? `, captured ${formatDate(timeline[1].capturedAt)}` : '';
  getElementById('changes-body').innerHTML = `
    <p class="diff-headline">
      <strong>${escapeHtml(diff.headline ?? plural(diff.totalChanges ?? 0, 'change'))}</strong>
      <span class="muted-line">${escapeHtml(diff.summary ?? '')}</span>
    </p>
    ${bands}
    <p class="hint">Compared against the previously stored version${escapeHtml(against)}.</p>
  `;
  show('changes');
}

/* -------------------------------------------------------------------------- */
/* 4. Complete category breakdown                                              */
/* -------------------------------------------------------------------------- */

/** Renders the evidence quotes behind a present category or clause. */
function renderEvidence(evidence) {
  const quotes = (Array.isArray(evidence) ? evidence : []).filter(Boolean).slice(0, 4);
  if (!quotes.length) return '';
  return `
    <div class="evidence">
      <h5>Evidence from the document</h5>
      <ul class="evidence-list">
        ${quotes.map((item) => { const quote = typeof item === 'string' ? item : item.quote; const source = typeof item === 'object' && Number.isInteger(item.start) ? `Analyzed-text span ${item.start}-${item.end} (${item.quality}); verify against the original page.` : 'Source span unverified'; return `<li><blockquote>${escapeHtml(clampText(quote, 300))}</blockquote><small>${escapeHtml(source)}</small></li>`; }).join('')}
      </ul>
    </div>
  `;
}

/** Renders one leaf category: detailed when present, marked when absent. */
function renderCategoryItem(group, item, bucket) {
  const isPresent = bucket?.present === true;
  const bodyId = `cat-body-${group.id}-${item.id}`;
  const buttonId = `cat-btn-${group.id}-${item.id}`;
  const badge = isPresent
    ? `<span class="tag sev-${severityClass(bucket.severity)}">${escapeHtml(textOr(bucket.severity, 'Low'))}</span>`
    : '<span class="tag tag-absent">Not mentioned</span>';

  const body = isPresent
    ? `<p class="cat-detail">${escapeHtml(textOr(bucket.detail, 'Mentioned without further detail.'))}</p>`
      + renderEvidence(bucket.evidence)
    : '<p class="cat-absent-note">This document does not mention this category. That is a gap in the '
      + 'text, not proof that the practice does not happen.</p>';

  return `
    <div class="cat-item ${isPresent ? 'cat-present' : 'cat-absent'}">
      <h4 class="cat-head">
        <button type="button" class="disclosure-btn" id="${buttonId}"
                aria-expanded="false" aria-controls="${bodyId}">
          <span class="disclosure-marker" aria-hidden="true"></span>
          <span class="cat-name">${escapeHtml(item.label)}</span>
          ${badge}
        </button>
      </h4>
      <div class="disclosure-body" id="${bodyId}" role="region" aria-labelledby="${buttonId}" hidden>${body}</div>
    </div>
  `;
}

/** Renders one taxonomy group with a disclosure covering all of its leaves. */
function renderCategoryGroup(group, categories, expanded) {
  const bodyId = `group-body-${group.id}`;
  const buttonId = `group-btn-${group.id}`;
  const present = group.items.filter((item) => categories?.[item.id]?.present).length;
  const items = group.items.map((item) => renderCategoryItem(group, item, categories?.[item.id])).join('');

  return `
    <section class="group" aria-labelledby="h-group-${group.id}">
      <h3 id="h-group-${group.id}">
        <button type="button" class="disclosure-btn" id="${buttonId}"
                aria-expanded="${expanded ? 'true' : 'false'}" aria-controls="${bodyId}">
          <span class="disclosure-marker" aria-hidden="true"></span>
          <span>${escapeHtml(group.label)}</span>
          <span class="count-pill">${present}/${group.items.length}</span>
        </button>
      </h3>
      <p class="hint">${escapeHtml(group.description ?? '')}</p>
      <div class="disclosure-body" id="${bodyId}" role="region" aria-labelledby="${buttonId}"${expanded ? '' : ' hidden'}>${items}</div>
    </section>
  `;
}

/**
 * Renders all five taxonomy groups. Present categories get severity, detail and
 * evidence; absent ones are stated explicitly, so a silent document never reads
 * as a clean one.
 */
function renderCategories(analysis) {
  const categories = analysis?.categories ?? {};
  const total = CATEGORY_GROUPS.reduce((sum, group) => sum + group.items.length, 0);
  const present = CATEGORY_GROUPS.flatMap((group) => group.items)
    .filter((item) => categories?.[item.id]?.present).length;

  getElementById('category-groups').innerHTML = CATEGORY_GROUPS
    .map((group, index) => renderCategoryGroup(group, categories, index === 0))
    .join('');

  const tally = getElementById('category-tally');
  if (tally) {
    tally.textContent = `${plural(present, 'category')} out of ${total} mentioned in this document.`;
  }
  show('categories');
}

/* -------------------------------------------------------------------------- */
/* 5. Retention                                                                */
/* -------------------------------------------------------------------------- */

function renderRetention(analysis) {
  const retention = analysis?.retention ?? {};
  const rows = [
    ['How long data is kept', textOr(retention.duration, 'Not mentioned in this document.')],
    ['When data is deleted', textOr(retention.deletionConditions, 'Not mentioned in this document.')],
  ];
  getElementById('retention-body').innerHTML = rows
    .map(([term, value]) => `<div class="meta-cell"><dt>${escapeHtml(term)}</dt><dd>${escapeHtml(value)}</dd></div>`)
    .join('');
  show('retention');
}

/* -------------------------------------------------------------------------- */
/* 6. Clauses                                                                  */
/* -------------------------------------------------------------------------- */

/** Renders one clause as a disclosure carrying all five schema fields. */
function renderClause(clause, index) {
  const bodyId = `clause-body-${index}`;
  const buttonId = `clause-btn-${index}`;
  const severity = textOr(clause?.severity, 'Low');
  const heading = clause?.category ? `${categoryLabel(clause.category)} clause` : `Clause ${index + 1}`;

  const field = (label, value) => (value
    ? `<div class="clause-field"><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`
    : `<div class="clause-field clause-field-empty"><dt>${escapeHtml(label)}</dt><dd>Not recorded for this clause.</dd></div>`);

  return `
    <div class="clause">
      <h4 class="clause-head">
        <button type="button" class="disclosure-btn" id="${buttonId}"
                aria-expanded="false" aria-controls="${bodyId}">
          <span class="disclosure-marker" aria-hidden="true"></span>
          <span class="clause-title">${escapeHtml(clampText(clause?.clauseText ?? '', 110) || heading)}</span>
          <span class="tag sev-${severityClass(severity)}">${escapeHtml(severity)}</span>
        </button>
      </h4>
      <div class="disclosure-body" id="${bodyId}" role="region" aria-labelledby="${buttonId}" hidden>
        <dl class="clause-fields">
          ${field('Clause text', clause?.clauseText)}
          ${field('In plain English', clause?.plainEnglish)}
          ${field('Why it matters', clause?.whyItMatters)}
          ${field('What it means for you', clause?.userImpact)}
        </dl>
        ${renderEvidence(clause?.evidence)}
      </div>
    </div>
  `;
}

function renderClauses(analysis) {
  const clauses = Array.isArray(analysis?.clauses) ? analysis.clauses : [];
  if (!clauses.length) {
    renderNotice('clause-list', 'No clauses recorded.',
      'This analysis did not break the document into individual clauses. The category breakdown and key points still summarise it.');
    show('clauses');
    return;
  }
  getElementById('clause-list').innerHTML = sortBySeverity(clauses).map(renderClause).join('');
  show('clauses');
}

/* -------------------------------------------------------------------------- */
/* 7. Key points and red flags                                                 */
/* -------------------------------------------------------------------------- */

/** Renders a bulleted list, or an explicit empty-state explanation. */
function renderList(containerId, items, emptyHeading, emptyMessage) {
  const node = getElementById(containerId);
  const list = (Array.isArray(items) ? items : []).filter(Boolean);
  node.innerHTML = list.length
    ? `<ul class="point-list">${list.map((item) => `<li>${escapeHtml(clampText(item, 400))}</li>`).join('')}</ul>`
    : `<p class="notice"><strong>${escapeHtml(emptyHeading)}</strong> ${escapeHtml(emptyMessage)}</p>`;
}

function renderHighlights(analysis) {
  renderList('key-points', analysis?.keyPoints, 'No key points recorded.',
    'The analyzer returned no summary bullets for this document.');
  renderList('red-flags', analysis?.redFlags, 'No red flags recorded.',
    'The analysis did not flag any clause as a specific red flag. Absence of a flag is not an endorsement.');
  show('highlights');
}

/* -------------------------------------------------------------------------- */
/* Disclosure widgets                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Wires every `.disclosure-btn` in a section to the region it controls. A
 * delegated listener keeps the markup declarative and means re-rendering a
 * section never loses keyboard support. The widgets are real `<button>`
 * elements, so Enter and Space work without any extra key handling.
 *
 * @param {string} rootId id of the section that owns the disclosures
 */
function wireDisclosures(rootId) {
  const root = getElementById(rootId);
  if (!root) return;

  root.addEventListener('click', (event) => {
    const button = event.target.closest?.('.disclosure-btn');
    if (!button || !root.contains(button)) return;
    const target = getElementById(button.getAttribute('aria-controls'));
    if (!target) return;
    const expanded = button.getAttribute('aria-expanded') === 'true';
    button.setAttribute('aria-expanded', String(!expanded));
    target.hidden = expanded;
  });
}

/** Expands or collapses every disclosure inside a section. */
function setAllDisclosures(rootId, expanded) {
  const root = getElementById(rootId);
  if (!root) return;
  for (const button of root.querySelectorAll('.disclosure-btn')) {
    const target = getElementById(button.getAttribute('aria-controls'));
    button.setAttribute('aria-expanded', String(expanded));
    if (target) target.hidden = !expanded;
  }
}

function wireExpandControls() {
  for (const button of document.querySelectorAll('[data-expand]')) {
    button.addEventListener('click', () => {
      const expanded = button.getAttribute('aria-pressed') === 'true';
      setAllDisclosures(button.dataset.expand, !expanded);
      button.setAttribute('aria-pressed', String(!expanded));
      button.textContent = expanded ? 'Expand all' : 'Collapse all';
    });
  }
}

/* -------------------------------------------------------------------------- */
/* 8. Copy and print actions                                                   */
/* -------------------------------------------------------------------------- */

/** Appends a labelled field to the export buffer. */
function exportField(lines, label, value) {
  lines.push(`${label.padEnd(12)} ${textOr(value, 'not stated')}`);
}

/** Appends a bullet list, or an explicit "none" line when it is empty. */
function exportList(lines, title, items) {
  const list = (Array.isArray(items) ? items : []).filter(Boolean);
  lines.push('');
  lines.push(title);
  lines.push('-'.repeat(48));
  if (!list.length) {
    lines.push('None recorded.');
    return;
  }
  for (const item of list) lines.push(`- ${item}`);
}

/** Appends the change report to the export buffer. */
function appendChangeExport(lines) {
  const diff = state.diff;
  if (!diff) return;
  lines.push('');
  lines.push(`CHANGES: ${diff.headline ?? 'no comparison available'}`
    + `${diff.changed ? ` (${diff.summary ?? ''})` : ''}`);
  lines.push('-'.repeat(48));
  if (!diff.changed) {
    lines.push(diff.identical
      ? 'Content is byte-for-byte identical to the stored version.'
      : 'No substantive difference from the stored version.');
    return;
  }
  const groups = groupChangesBySignificance(diff);
  for (const band of CHANGE_BANDS) {
    const items = groups[band.id] ?? [];
    if (!items.length) continue;
    lines.push(`${band.label} (${items.length})`);
    for (const item of items) {
      lines.push(`  - [${item.direction ?? 'modified'}] ${item.label ?? 'Change'}: ${item.detail ?? ''}`);
    }
  }
}

/** Appends every category, marking the ones the document never mentions. */
function appendCategoryExport(lines, analysis) {
  lines.push('');
  lines.push('CATEGORY BREAKDOWN');
  lines.push('-'.repeat(48));
  for (const group of CATEGORY_GROUPS) {
    lines.push(`${group.label}:`);
    for (const item of group.items) {
      const bucket = analysis.categories?.[item.id];
      if (!bucket?.present) {
        lines.push(`  - ${item.label}: not mentioned`);
        continue;
      }
      lines.push(`  * ${item.label} [${bucket.severity ?? 'Low'}] - ${bucket.detail || 'no detail recorded'}`);
      for (const item of (Array.isArray(bucket.evidence) ? bucket.evidence : []).slice(0, 2)) {
        const quote = typeof item === 'string' ? item : item.quote;
        lines.push(`      "${quote}"`);
      }
    }
  }
}

/** Appends every clause with its plain-English breakdown. */
function appendClauseExport(lines, analysis) {
  const clauses = Array.isArray(analysis.clauses) ? analysis.clauses : [];
  lines.push('');
  lines.push(`CLAUSES (${clauses.length})`);
  lines.push('-'.repeat(48));
  if (!clauses.length) lines.push('No clauses recorded.');
  for (const [index, clause] of sortBySeverity(clauses).entries()) {
    lines.push(`${index + 1}. [${clause?.severity ?? 'Low'}] ${clause?.clauseText ?? ''}`);
    if (clause?.plainEnglish) lines.push(`   Plain English: ${clause.plainEnglish}`);
    if (clause?.whyItMatters) lines.push(`   Why it matters: ${clause.whyItMatters}`);
    if (clause?.userImpact) lines.push(`   What it means for you: ${clause.userImpact}`);
  }
}

/** Builds the plain-text export of the whole analysis. */
function buildReportText() {
  const analysis = state.analysis;
  if (!analysis) return 'TermsGuard: no analysis available.';

  const meta = analysis.meta ?? {};
  const risk = analysis.risk ?? {};
  const score = Number.isFinite(Number(risk.score)) ? `${risk.score}/100` : 'score unavailable';
  const lines = [];

  lines.push('TERMSGUARD - FULL ANALYSIS');
  lines.push('='.repeat(48));
  exportField(lines, 'Document', meta.title);
  exportField(lines, 'Type', DOC_TYPE_LABELS[meta.docType ?? 'other'] ?? 'Legal document');
  exportField(lines, 'URL', meta.url ?? state.url);
  exportField(lines, 'Analysed', formatDate(meta.analyzedAt));
  exportField(lines, 'Version', meta.version);
  exportField(lines, 'Provider', `${textOr(meta.providerLabel, 'Unknown provider')} (engine: ${meta.engine ?? 'unknown'})`);
  lines.push('');
  lines.push(`RISK: ${textOr(risk.level, 'Unknown')} - ${score}`);
  if (risk.rationale) lines.push(textOr(risk.rationale, ''));

  if (analysis.summary) {
    lines.push('');
    lines.push('SUMMARY');
    lines.push('-'.repeat(48));
    lines.push(analysis.summary);
  }

  appendChangeExport(lines);
  appendCategoryExport(lines, analysis);

  lines.push('');
  lines.push('RETENTION');
  lines.push('-'.repeat(48));
  exportField(lines, 'Kept for', analysis.retention?.duration);
  exportField(lines, 'Deleted when', analysis.retention?.deletionConditions);

  appendClauseExport(lines, analysis);
  exportList(lines, 'KEY POINTS', analysis.keyPoints);
  exportList(lines, 'RED FLAGS', analysis.redFlags);

  lines.push('');
  lines.push('Generated by TermsGuard. Analysis stored in this browser only.');
  return lines.join('\n');
}

/* -------------------------------------------------------------------------- */
/* Clipboard and print actions                                                 */
/* -------------------------------------------------------------------------- */

/** Copies text, falling back to a hidden textarea when the async API is blocked. */
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const copied = document.execCommand('copy');
      document.body.removeChild(area);
      return copied;
    } catch {
      return false;
    }
  }
}

function wireActions() {
  getElementById('copy-report')?.addEventListener('click', async () => {
    const ok = await copyText(buildReportText());
    const status = getElementById('copy-status');
    if (status) {
      status.textContent = ok
        ? 'Full analysis copied to the clipboard.'
        : 'Could not copy automatically. Select the page text and copy it manually.';
    }
  });

  getElementById('print-report')?.addEventListener('click', () => {
    // Expand everything so the printed copy is complete, then let the print
    // stylesheet strip the interactive chrome.
    setAllDisclosures('categories', true);
    setAllDisclosures('clauses', true);
    globalThis.print();
  });
}

/* -------------------------------------------------------------------------- */
/* Data loading                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Recomputes the full change list from the local store.
 *
 * The message API returns only change *counts*; the individual changes live on
 * the stored version entry. Diffing the two newest stored versions with the
 * same engine the worker uses keeps this page and the popup in agreement.
 *
 * @param {string} url document URL
 * @returns {Promise<object|null>} a diff result, or null when unavailable
 */
async function loadDiff(url) {
  try {
    const store = await getHistoryStore();
    const versions = getVersions(store, url);
    const latest = versions[0]?.analysis;
    if (!latest) return null;
    return diffAnalyses(versions[1]?.analysis ?? null, latest);
  } catch {
    // A diff failure must never hide the analysis itself.
    return null;
  }
}

/** Points the trust-profile and comparison links at this document's host. */
function wireCrossLinks() {
  if (!state.host) return;
  const host = encodeURIComponent(state.host);
  const trust = getElementById('open-trust');
  const compare = getElementById('compare-action');
  if (trust) trust.href = `trust.html?host=${host}&view=profile`;
  if (compare) compare.href = `trust.html?host=${host}&view=compare&a=${encodeURIComponent(state.url)}`;
}

async function load() {
  const url = new URLSearchParams(location.search).get('url') ?? '';

  if (!url) {
    showFatal('No document requested',
      'This report needs a document URL. Open TermsGuard on a terms, privacy or cookie page and choose "Full report".');
    return;
  }
  if (!isHttpUrl(url)) {
    showFatal('That link cannot be opened',
      'TermsGuard only analyses http and https pages. Check the address and try again.');
    return;
  }

  state.url = url;
  state.host = hostOf(url);

  const response = await sendMessage({ action: 'getPageReport', url });

  if (!response?.ok) {
    showFatal('The analysis could not be loaded',
      `TermsGuard could not read its stored analysis for this page${response?.error ? ` (${response.error})` : ''}. `
      + 'Reload the extension, or open the document once so the analysis is recorded.');
    return;
  }
  if (!response.analysis) {
    showFatal('No stored analysis for this page',
      'TermsGuard has not analysed this document yet. Open the page, let the popup finish analysing it, then return here.');
    return;
  }

  state.analysis = response.analysis;
  state.timeline = Array.isArray(response.timeline) ? response.timeline : [];
  state.diff = await loadDiff(url);

  setStatus('');
  renderIntro(state.analysis);
  renderRisk(state.analysis);
  renderChanges(state.diff, state.timeline);
  renderCategories(state.analysis);
  renderRetention(state.analysis);
  renderClauses(state.analysis);
  renderHighlights(state.analysis);
  wireCrossLinks();
  show('actions');
}

async function init() {
  await initTheme();
  wireTheme();
  wireDisclosures('categories');
  wireDisclosures('clauses');
  wireExpandControls();
  wireActions();
  try {
    await load();
  } catch (error) {
    showFatal('Something went wrong',
      `The report could not be rendered (${String(error?.message ?? error)}). Try reloading the page.`);
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => { void init(); });
} else {
  void init();
}

