/**
 * TermsGuard website trust profile page.
 *
 * Rolls up every analysis TermsGuard holds for one host into the shape the
 * product calls for:
 *
 *   Website
 *   |- Terms
 *   |- Privacy
 *   |- Cookies
 *   |- Trackers
 *   |- Data collection
 *   |- Risk areas
 *   |- Policy history
 *
 * It also hosts comparison mode, which scores two saved services against the six
 * dimensions the product cares about.
 *
 * Two things shape the rendering:
 *   1. Missing data is stated plainly, never smoothed over. A policy that was not
 *      found and a tracker scan that never ran both say so out loud.
 *   2. A dimension with no data on one side is `unknown`, and an unknown dimension
 *      is never rendered as a win for anybody.
 */

import { categoryLabel } from './core/taxonomy.js';
import { DOC_TYPE_LABELS } from './core/hash.js';
import { compareServices, comparisonToText } from './core/compare.js';
import { escapeHtml } from './core/util.js';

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

/** Everything the page renders from, kept in one place. */
const state = {
  sites: [],
  host: '',
  profile: null,
  comparison: null,
};

/* -------------------------------------------------------------------------- */
/* Formatting helpers                                                          */
/* -------------------------------------------------------------------------- */

function formatDate(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return 'Unknown';
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? 'Unknown' : date.toLocaleString();
}

function formatDay(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return 'Unknown';
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return 'Unknown';
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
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

/** Normalizes a `?host=` value the same way the store keys hosts. */
function normalizeHost(value) {
  return String(value ?? '').trim().toLowerCase().replace(/^www\./, '');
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

function showFatal(heading, message) {
  const node = getElementById('fatal');
  if (!node) return;
  node.innerHTML = `
    <h2>${escapeHtml(heading)}</h2>
    <p>${escapeHtml(message)}</p>
    <p><a href="options.html">Open TermsGuard settings</a></p>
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
/* Profile: overview, document slots, trackers                                  */
/* -------------------------------------------------------------------------- */

/** Renders the host headline and the overall risk across its documents. */
function renderOverview(profile) {
  const host = textOr(profile?.host ?? state.host, 'Unknown site');
  document.title = `${host} - TermsGuard trust profile`;
  getElementById('page-title').textContent = host;

  const risk = profile?.overallRisk ?? null;
  const documents = Object.values(profile?.documents ?? {});
  const reportLink = getElementById('site-report-link');
  const primary = documents[0]?.url;

  reportLink.hidden = !primary;
  if (primary) reportLink.href = `report.html?url=${encodeURIComponent(primary)}`;

  getElementById('overview-body').innerHTML = `
    <div class="overview-head">
      <div>
        <p class="host-name">${escapeHtml(host)}</p>
        <p class="muted-line">${escapeHtml(plural(documents.length, 'document'))} &middot;
          ${escapeHtml(plural(Number(profile?.versionCount ?? 0), 'stored version'))}
          &middot; profile built ${escapeHtml(formatDate(profile?.generatedAt))}</p>
      </div>
      <p class="risk-level ${severityClass(risk)}">${risk ? `${escapeHtml(risk)} risk` : 'No documents'}</p>
    </div>
    <p class="hint">Overall risk is the worst rating across this site's stored documents. It is a
      roll-up of existing analyses, not a new one.</p>
  `;
  show('overview');
}

/** The three policy slots the product spec calls out, in a fixed order. */
const SLOTS = [
  { key: 'terms', label: 'Terms', flag: 'hasTerms' },
  { key: 'privacy', label: 'Privacy', flag: 'hasPrivacy' },
  { key: 'cookies', label: 'Cookies', flag: 'hasCookies' },
];

/** Renders one document slot, or an explicit "not found" state. */
function renderSlot(slot, profile) {
  const found = profile?.documents?.[slot.key] ?? null;
  if (!found) {
    return `
      <li class="slot slot-missing">
        <p class="slot-name">${escapeHtml(slot.label)}</p>
        <p class="slot-note">Not found. TermsGuard has no stored ${escapeHtml(slot.label.toLowerCase())}
          policy for this site.</p>
      </li>
    `;
  }

  const url = found.url ?? '';
  const version = found.version ? ` &middot; version ${escapeHtml(found.version)}` : '';
  return `
    <li class="slot">
      <p class="slot-name">${escapeHtml(slot.label)}
        <span class="tag sev-${severityClass(found.risk)}">${escapeHtml(textOr(found.risk, 'Unknown'))}</span>
      </p>
      <p class="slot-doc">${escapeHtml(textOr(found.label, DOC_TYPE_LABELS[found.docType] ?? 'Legal document'))}</p>
      ${found.title ? `<p class="slot-title">${escapeHtml(found.title)}</p>` : ''}
      <p class="muted-line">Analysed ${escapeHtml(formatDate(found.analyzedAt))}${version}</p>
      ${url ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">Open the original</a>` : ''}
      ${url
        ? `<a class="slot-report" href="report.html?url=${escapeHtml(encodeURIComponent(url))}" target="_blank" rel="noopener noreferrer">Full report</a>`
        : ''}
    </li>
  `;
}

function renderDocuments(profile) {
  const extra = Object.values(profile?.documents ?? {})
    .filter((entry) => !SLOTS.some((slot) => slot.key === entry.slot));

  const others = extra.length
    ? `
      <li class="slot-extra">
        <p class="slot-name">Other documents</p>
        <ul class="plain-list">
          ${extra.map((entry) => `
            <li>
              <a href="report.html?url=${escapeHtml(encodeURIComponent(entry.url ?? ''))}"
                 target="_blank" rel="noopener noreferrer">${escapeHtml(textOr(entry.label, 'Legal document'))}</a>
              <span class="tag sev-${severityClass(entry.risk)}">${escapeHtml(textOr(entry.risk, 'Unknown'))}</span>
            </li>
          `).join('')}
        </ul>
      </li>
    `
    : '';

  getElementById('document-slots').innerHTML = SLOTS.map((slot) => renderSlot(slot, profile)).join('') + others;
  show('documents');
}

/* -------------------------------------------------------------------------- */
/* Profile: trackers, data collection, risk areas, rights                      */
/* -------------------------------------------------------------------------- */

/**
 * Renders the tracker panel.
 *
 * When `trackers.scanned` is false the panel says the scan never ran. Showing a
 * count of zero for a scan that did not happen would misstate the site's
 * privacy posture, so "unknown" is stated as unknown.
 */
function renderTrackers(profile) {
  const trackers = profile?.trackers ?? { scanned: false, count: 0, categories: [], vendors: [] };

  if (!trackers.scanned) {
    getElementById('tracker-body').innerHTML = `
      <p class="notice"><strong>Tracker scanning not run for this site.</strong>
        TermsGuard has no cookie or tracker scan result stored for
        ${escapeHtml(textOr(profile?.host ?? state.host, 'this site'))}, so the number of trackers is
        unknown rather than zero. Open a page on the site to record a scan.</p>
    `;
    show('trackers');
    return;
  }

  const categories = Array.isArray(trackers.categories) ? trackers.categories : [];
  const vendors = Array.isArray(trackers.vendors) ? trackers.vendors : [];
  const tags = (items) => `<ul class="tag-row">${items
    .map((item) => `<li><span class="tag">${escapeHtml(String(item))}</span></li>`)
    .join('')}</ul>`;

  getElementById('tracker-body').innerHTML = `
    <p class="tally">${escapeHtml(plural(Number(trackers.count ?? vendors.length), 'tracker'))} detected.</p>
    ${categories.length
      ? `<h3>Categories</h3>${tags(categories)}`
      : '<p class="muted-line">No tracker categories were recorded.</p>'}
    ${vendors.length
      ? `<h3>Vendors</h3>${tags(vendors)}`
      : '<p class="muted-line">No individual vendors were recorded.</p>'}
  `;
  show('trackers');
}

/**
 * Renders the five taxonomy groups with a present/total count and the items
 * that were found. A group the site's documents never mention still renders as
 * an honest 0/n rather than being hidden.
 */
function renderGroups(profile) {
  const groups = Array.isArray(profile?.groups) ? profile.groups : [];

  if (!groups.length) {
    getElementById('group-list').innerHTML =
      '<p class="notice"><strong>No category data.</strong> This profile has no stored analyses to summarise.</p>';
    show('data');
    return;
  }

  getElementById('group-list').innerHTML = groups.map((group) => {
    const items = Array.isArray(group.items) ? group.items : [];
    const count = Number(group.count ?? items.length);
    const total = Number(group.total ?? 0);
    const list = items.length
      ? `<ul class="plain-list">${items.map((item) => `
          <li>
            <span class="item-name">${escapeHtml(textOr(item.label, categoryLabel(item.id)))}</span>
            <span class="tag sev-${severityClass(item.severity)}">${escapeHtml(textOr(item.severity, 'Low'))}</span>
            ${item.detail ? `<span class="item-detail">${escapeHtml(item.detail)}</span>` : ''}
          </li>
        `).join('')}</ul>`
      : '<p class="muted-line">Nothing in this group was mentioned by any of this site\'s documents.</p>';

    return `
      <section class="group-block" aria-labelledby="h-tg-${escapeHtml(group.id)}">
        <h3 id="h-tg-${escapeHtml(group.id)}">${escapeHtml(textOr(group.label, group.id))}
          <span class="count-pill">${count}/${total}</span>
        </h3>
        ${group.description ? `<p class="hint">${escapeHtml(group.description)}</p>` : ''}
        ${list}
      </section>
    `;
  }).join('');
  show('data');
}

/** Renders high-impact or high-severity practices as risk areas. */
function renderRiskAreas(profile) {
  const areas = Array.isArray(profile?.riskAreas) ? profile.riskAreas : [];

  getElementById('risk-body').innerHTML = areas.length
    ? `<ul class="plain-list">${areas.map((area) => `
        <li>
          <span class="item-name">${escapeHtml(textOr(area.label, categoryLabel(area.id)))}</span>
          <span class="tag sev-${severityClass(area.severity)}">${escapeHtml(textOr(area.severity, 'High'))}</span>
          ${area.detail ? `<span class="item-detail">${escapeHtml(area.detail)}</span>` : ''}
        </li>
      `).join('')}</ul>
      <p class="hint">These are the practices TermsGuard treats as high impact because they materially
        change your exposure.</p>`
    : `<p class="notice"><strong>No high-impact practices found.</strong> None of this site's stored
       documents mention a practice TermsGuard classifies as high impact. That reflects what the text
       says, not a guarantee about what the service does.</p>`;
  show('risks');
}

/** Renders the rights the site grants, and the ones it never mentions. */
function renderRights(profile) {
  const rights = Array.isArray(profile?.rights) ? profile.rights : [];
  const missing = Array.isArray(profile?.missingRights) ? profile.missingRights : [];

  const granted = rights.length
    ? `<ul class="tag-row">${rights.map((right) => `<li><span class="tag sev-${severityClass(right.severity)}">${escapeHtml(textOr(right.label, right.id))}</span></li>`).join('')}</ul>`
    : '<p class="muted-line">No user rights were found in the stored documents.</p>';

  const absent = missing.length
    ? `<ul class="tag-row">${missing.map((label) => `<li><span class="tag tag-absent">${escapeHtml(label)}</span></li>`).join('')}</ul>`
    : '<p class="muted-line">Every user right TermsGuard checks was found.</p>';

  getElementById('rights-body').innerHTML = `
    <h3>Rights this site mentions</h3>
    ${granted}
    <h3>Rights never mentioned</h3>
    ${absent}
    <p class="hint">A right that is absent from the text is a right you may not be able to exercise.</p>
  `;
  show('rights');
}

/* -------------------------------------------------------------------------- */
/* Profile: policy history                                                     */
/* -------------------------------------------------------------------------- */

/** Renders one stored version as a table row. */
function renderHistoryRow(entry) {
  const counts = entry?.changeCounts ?? {};
  const parts = [
    Number(counts.significant ?? 0) ? `${counts.significant} significant` : null,
    Number(counts.moderate ?? 0) ? `${counts.moderate} moderate` : null,
    Number(counts.minor ?? 0) ? `${counts.minor} minor` : null,
  ].filter(Boolean);

  const changes = Number(entry?.changeCount ?? 0);
  const changeText = changes
    ? `${plural(changes, 'change')}${parts.length ? ` (${parts.join(', ')})` : ''}`
    : 'First capture';

  const url = entry?.url ?? '';
  const hash = entry?.hash ? String(entry.hash).slice(0, 12) : 'n/a';
  return `
    <tr>
      <td>${escapeHtml(textOr(entry?.version, 'Unversioned'))}
        <span class="tag">${escapeHtml(DOC_TYPE_LABELS[entry?.docType] ?? 'Legal document')}</span>
      </td>
      <td>${escapeHtml(formatDay(entry?.capturedAt))}</td>
      <td><code>${escapeHtml(hash)}</code></td>
      <td>${escapeHtml(changeText)}</td>
      <td>${url
        ? `<a href="report.html?url=${escapeHtml(encodeURIComponent(url))}" target="_blank" rel="noopener noreferrer">Report</a>`
        : '<span class="muted-line">n/a</span>'}</td>
    </tr>
  `;
}

function renderHistory(profile) {
  const history = Array.isArray(profile?.history) ? profile.history : [];
  getElementById('history-rows').innerHTML = history.length
    ? history.map(renderHistoryRow).join('')
    : '<tr><td colspan="5" class="muted-line">No stored versions for this site yet.</td></tr>';
  show('history');
}

/* -------------------------------------------------------------------------- */
/* Comparison mode                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Human wording for a dimension verdict.
 *
 * `unknown` is deliberately "Not enough data" and never a winner: a side with
 * no stored analysis has not been shown to be better, it simply is not known.
 *
 * @param {string} verdict 'a' | 'b' | 'similar' | 'unknown'
 * @param {string} labelA display label for the first side
 * @param {string} labelB display label for the second side
 * @returns {{text: string, className: string}}
 */
function verdictLabel(verdict, labelA, labelB) {
  if (verdict === 'a') return { text: `${labelA} is more cautious`, className: 'verdict-a' };
  if (verdict === 'b') return { text: `${labelB} is more cautious`, className: 'verdict-b' };
  if (verdict === 'similar') return { text: 'About the same', className: 'verdict-similar' };
  return { text: 'Not enough data', className: 'verdict-unknown' };
}

/** Fetches the two profiles a comparison needs. */
async function loadSides(hostA, hostB) {
  const fetchProfile = async (host) => {
    if (!host) return null;
    const response = await sendMessage({ action: 'getTrustProfile', host });
    return response?.ok ? (response.profile ?? null) : null;
  };
  const [a, b] = await Promise.all([fetchProfile(hostA), fetchProfile(hostB)]);
  return { a, b };
}


/** Renders the per-dimension comparison table and the overall outcome. */
function renderComparison(comparison) {
  const labelA = textOr(comparison?.a?.label, 'First service');
  const labelB = textOr(comparison?.b?.label, 'Second service');
  const dimensions = Array.isArray(comparison?.dimensions) ? comparison.dimensions : [];
  const score = comparison?.score ?? { a: 0, b: 0, total: dimensions.length };
  const winsA = Number(score.a ?? 0);
  const winsB = Number(score.b ?? 0);
  const total = Number(score.total ?? dimensions.length);
  const undecided = dimensions.filter((dimension) => dimension.verdict === 'unknown').length;

  const rows = dimensions.map((dimension) => {
    const verdict = verdictLabel(dimension.verdict, labelA, labelB);
    return `
      <tr>
        <th scope="row">${escapeHtml(dimension.label)}</th>
        <td>${escapeHtml(textOr(dimension.a?.summary, 'No data'))}</td>
        <td>${escapeHtml(textOr(dimension.b?.summary, 'No data'))}</td>
        <td><span class="verdict ${verdict.className}">${escapeHtml(verdict.text)}</span></td>
      </tr>
    `;
  }).join('');

  // An overall winner is only meaningful when at least one dimension was
  // actually decided; otherwise the honest answer is "not enough data".
  let overall;
  if (!dimensions.length) {
    overall = '<p class="notice"><strong>Nothing to compare.</strong> No comparison dimensions were produced.</p>';
  } else if (winsA === 0 && winsB === 0) {
    overall = '<p class="notice"><strong>Not enough data.</strong> No dimension could be decided for '
      + 'either service, so there is no overall winner.</p>';
  } else {
    const head = comparison.overall === 'a'
      ? `<strong>${escapeHtml(labelA)}</strong> is more privacy-friendly on the dimensions that could be decided.`
      : (comparison.overall === 'b'
        ? `<strong>${escapeHtml(labelB)}</strong> is more privacy-friendly on the dimensions that could be decided.`
        : '<strong>It is a tie.</strong> Neither service is clearly more cautious than the other.');
    const caveat = undecided
      ? ` ${escapeHtml(plural(undecided, 'dimension'))} could not be decided and `
        + `${undecided === 1 ? 'is' : 'are'} excluded from the score.`
      : '';
    overall = `<p class="notice">${head}${caveat}</p>`;
  }

  getElementById('comparison-output').innerHTML = `
    <div class="table-scroll" role="region" aria-labelledby="h-compare" tabindex="0">
      <table class="compare-table">
        <caption class="visually-hidden">Privacy comparison of ${escapeHtml(labelA)} and ${escapeHtml(labelB)}</caption>
        <thead>
          <tr>
            <th scope="col">Dimension</th>
            <th scope="col">${escapeHtml(labelA)}</th>
            <th scope="col">${escapeHtml(labelB)}</th>
            <th scope="col">Verdict</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    ${overall}
    <p class="hint">Score: ${escapeHtml(labelA)} ${winsA} &middot; ${escapeHtml(labelB)} ${winsB} &middot;
      ${winsA + winsB} of ${total} dimensions decided.</p>
  `;
}

/**
 * Builds the copyable comparison summary.
 *
 * `comparisonToText` is the shared text format, but it has no vocabulary for a
 * dimension that could not be decided, so it falls through to naming the second
 * service. Appending the undecided dimensions keeps the exported text as honest
 * as the table on screen.
 */
function buildComparisonText() {
  const comparison = state.comparison;
  if (!comparison) return 'TermsGuard: no comparison available.';

  const base = comparisonToText(comparison);
  const undecided = (comparison.dimensions ?? [])
    .filter((dimension) => dimension.verdict === 'unknown')
    .map((dimension) => dimension.label);

  if (!undecided.length) return base;
  return `${base}\n\nNot enough data (excluded from the verdict): ${undecided.join(', ')}.`;
}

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

/** Runs the comparison and renders the result. */
async function runComparison() {
  const status = getElementById('compare-status');
  const hostA = getElementById('side-a')?.value ?? '';
  const hostB = getElementById('side-b')?.value ?? '';

  if (!hostA || !hostB) {
    if (status) status.textContent = 'Choose two services to compare.';
    return;
  }
  if (hostA === hostB) {
    if (status) status.textContent = 'Choose two different services to compare.';
    return;
  }

  if (status) status.textContent = 'Comparing…';
  const sides = await loadSides(hostA, hostB);

  if (!sides.a || !sides.b) {
    state.comparison = null;
    getElementById('copy-comparison').disabled = true;
    getElementById('comparison-output').innerHTML = '';
    if (status) status.textContent = 'Could not load both profiles. Reopen the extension and try again.';
    return;
  }

  state.comparison = compareServices(sides.a, sides.b);
  renderComparison(state.comparison);
  getElementById('copy-comparison').disabled = false;
  if (status) status.textContent = '';
}

function wireComparison() {
  getElementById('compare-form')?.addEventListener('submit', (event) => {
    event.preventDefault();
    void runComparison();
  });

  getElementById('swap-sides')?.addEventListener('click', () => {
    const a = getElementById('side-a');
    const b = getElementById('side-b');
    if (!a || !b) return;
    const first = a.value;
    a.value = b.value;
    b.value = first;
    void runComparison();
  });

  getElementById('copy-comparison')?.addEventListener('click', async () => {
    if (!state.comparison) return;
    const ok = await copyText(buildComparisonText());
    const status = getElementById('compare-status');
    if (status) {
      status.textContent = ok
        ? 'Comparison copied to the clipboard.'
        : 'Could not copy automatically. Select the table and copy it manually.';
    }
  });
}


/* -------------------------------------------------------------------------- */
/* Site switcher and loading                                                   */
/* -------------------------------------------------------------------------- */

/** Builds the pickable option list used by both comparison selects. */
function comparisonOptions() {
  return state.sites.map((site) => ({ value: site.host, label: site.host }));
}

function fillSelect(select, options) {
  if (!select) return;
  select.innerHTML = options
    .map((option) => `<option value="${escapeHtml(option.value)}">${escapeHtml(option.label)}</option>`)
    .join('');
}

/** Fills the site switcher, defaulting to the requested or most recent host. */
function renderSiteSwitcher() {
  const select = getElementById('site-select');
  if (!select) return;

  if (!state.sites.length) {
    select.innerHTML = '<option value="">No saved sites yet</option>';
    select.disabled = true;
    return;
  }

  select.disabled = false;
  select.innerHTML = state.sites
    .map((site) => `<option value="${escapeHtml(site.host)}">${escapeHtml(site.host)}</option>`)
    .join('');

  if (state.host) select.value = state.host;
  if (!select.value) select.value = state.sites[0].host;
}

function wireSiteSwitcher() {
  getElementById('site-select')?.addEventListener('change', (event) => {
    const host = event.target.value;
    if (!host) return;
    // Update the address bar so the choice survives a reload or a shared link.
    const url = new URL(location.href);
    url.searchParams.set('host', host);
    history.replaceState(null, '', url);
    void loadProfile(host);
  });
}

/** Loads and renders the trust profile for one host. */
async function loadProfile(host) {
  if (!host) return;
  setStatus(`Loading the trust profile for ${host}…`);
  state.host = host;
  state.profile = null;

  const response = await sendMessage({ action: 'getTrustProfile', host });
  if (!response?.ok || !response.profile) {
    showFatal('No trust profile available',
      `TermsGuard has no stored analysis for ${host}. Open a terms, privacy or cookie page on that site first.`);
    return;
  }

  state.profile = response.profile;
  setStatus('');
  renderOverview(state.profile);
  renderDocuments(state.profile);
  renderTrackers(state.profile);
  renderGroups(state.profile);
  renderRiskAreas(state.profile);
  renderRights(state.profile);
  renderHistory(state.profile);
}

/** Loads the saved-site list and wires the comparison picker. */
async function loadSites() {
  const response = await sendMessage({ action: 'listSites' });
  state.sites = response?.ok && Array.isArray(response.sites)
    ? response.sites.filter((site) => site && typeof site.host === 'string' && site.host)
    : [];
  renderSiteSwitcher();

  const options = comparisonOptions();
  fillSelect(getElementById('side-a'), options);
  fillSelect(getElementById('side-b'), options);
  // Default the two sides to different services so Compare is immediately useful.
  if (getElementById('side-b') && options.length > 1) getElementById('side-b').selectedIndex = 1;
  return state.sites;
}

async function init() {
  await initTheme();
  wireTheme();

  const params = new URLSearchParams(location.search);
  const requestedHost = normalizeHost(params.get('host'));

  let sites = [];
  try {
    sites = await loadSites();
  } catch (error) {
    showFatal('The saved-site list could not be loaded',
      `TermsGuard could not read its local history (${String(error?.message ?? error)}).`);
    return;
  }

  if (!sites.length) {
    showFatal('No saved sites yet',
      'TermsGuard has not analysed any policy in this browser yet. Open a terms, privacy or cookie '
      + 'page, let the popup finish analysing it, then come back here.');
    return;
  }

  wireSiteSwitcher();
  wireComparison();
  await loadProfile(sites.some((site) => site.host === requestedHost) ? requestedHost : sites[0].host);

  // A report page can deep-link straight into comparison mode.
  if (params.get('view') === 'compare') {
    const preselect = normalizeHost(params.get('a'));
    const sideA = getElementById('side-a');
    const sideB = getElementById('side-b');
    if (preselect && sites.some((site) => site.host === preselect)) {
      sideA.value = preselect;
      if (sideA.value === sideB.value && sites.length > 1) sideB.selectedIndex = 1;
    }
    await runComparison();
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => { void init(); });
} else {
  void init();
}

