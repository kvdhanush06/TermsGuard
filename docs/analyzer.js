const HISTORY_KEY = 'termsguard.publicHistory.v1';
const MAX_HISTORY = 50;
const MAX_HISTORY_BYTES = 4_000_000;
const RETENTION_DAYS = 90;
const MAX_RESPONSE_BYTES = 2_000_000;
const CATEGORY_IDS = new Set(['personal_data','device_data','location','contacts','browsing_activity','payment_information','advertising','personalization','analytics','ai_training','profiling','service_improvement','vendors','advertisers','affiliates','government','business_transfers','partners','retention_duration','deletion_conditions','access','delete','correct','export','opt_out','consent_withdrawal','account_termination','liability','arbitration','dispute_resolution','intellectual_property','content_rights','automatic_renewal','unilateral_changes']);
const $ = (id) => document.getElementById(id);
const node = (tag, text = '', className = '') => {
  const el = document.createElement(tag);
  if (text) el.textContent = String(text);
  if (className) el.className = className;
  return el;
};
const validHttpUrl = (value) => {
  try { const u = new URL(value); return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password; }
  catch { return false; }
};
const validServiceUrl = (value) => {
  try {
    const u = new URL(value);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
    return (u.protocol === 'https:' || (u.protocol === 'http:' && local))
      && !u.username && !u.password && (u.pathname === '/' || u.pathname === '')
      && !u.search && !u.hash;
  } catch { return false; }
};
const safeReportUrl = (value) => {
  try { const u = new URL(value); u.username = ''; u.password = ''; u.search = ''; u.hash = ''; return u.href; }
  catch { return ''; }
};
function readHistory() {
  try {
    const records = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
    if (!Array.isArray(records)) return [];
    const cutoff = Date.now() - RETENTION_DAYS * 86400000;
    return records.filter((r) => {
      if (!r || !Number.isFinite(r.savedAt) || r.savedAt < cutoff || typeof r.report !== 'object') return false;
      try { validateScanPayload({ ok: true, scan: r.report }); return true; } catch { return false; }
    })
      .slice(0, MAX_HISTORY);
  } catch { return []; }
}
function saveHistory(records) {
  try {
    const bounded = records.slice(0, MAX_HISTORY);
    let serialized = JSON.stringify(bounded);
    while (bounded.length && serialized.length * 2 > MAX_HISTORY_BYTES) {
      bounded.pop(); serialized = JSON.stringify(bounded);
    }
    if (!bounded.length && records.length) throw new Error('history size limit exceeded');
    localStorage.setItem(HISTORY_KEY, serialized); return true;
  }
  catch { $('status').textContent = 'Browser storage is unavailable or full. The current report remains visible but was not saved.'; return false; }
}
function labeledText(label, value) {
  const line = node('p');
  const title = node('strong', `${label}: `);
  line.append(title, document.createTextNode(String(value || 'Not stated in the analyzed text.')));
  return line;
}
function buildFinding(heading, clause, fallbackDetail = '') {
  const article = node('article', '', 'finding');
  const severity = clause.severity || 'Unknown';
  article.dataset.severity = severity;
  article.append(node('h3', heading));
  article.append(labeledText('Severity', severity));
  const original = node('details');
  original.append(node('summary', 'Policy text'));
  original.append(node('p', clause.clauseText || fallbackDetail || 'Original clause text was not returned.'));
  article.append(original);
  article.append(labeledText('Plain-English explanation', clause.plainEnglish || fallbackDetail));
  article.append(labeledText('Why it matters', clause.whyItMatters));
  article.append(labeledText('Potential user impact', clause.userImpact));
  const quote = clause.evidence?.find?.((e) => typeof e.quote === 'string')?.quote
    || clause.evidence?.find?.((e) => typeof e === 'string');
  if (quote) article.append(node('blockquote', `Evidence: “${quote}”`, 'evidence'));
  return article;
}
function renderReport(report) {
  const root = $('report-view'); root.replaceChildren();
  const a = report.analysis || {};
  root.append(node('p', `${a.meta?.title || 'Policy report'} · ${safeReportUrl(report.finalUrl || report.requestedUrl)}`));
  const source = safeReportUrl(report.finalUrl || report.requestedUrl);
  if (source && validHttpUrl(source)) {
    const link = node('a', 'Open original policy page'); link.href = source; link.target = '_blank'; link.rel = 'noopener noreferrer';
    root.append(link);
  }
  if (report.fetchedAt) root.append(node('p', `Retrieved: ${report.fetchedAt}`));
  root.append(node('p', `Document type: ${a.meta?.docType || 'unknown'} · Overall severity: ${a.risk?.level || 'Unknown'} (informational)`));
  root.append(labeledText('Risk rationale', a.risk?.rationale));
  root.append(node('p', a.summary || 'No summary available.'));
  for (const finding of (Array.isArray(a.careAbout) ? a.careAbout : [])) {
    root.append(buildFinding(finding.title || 'Important finding', {
      plainEnglish: finding.detail,
      whyItMatters: finding.detail,
      userImpact: finding.detail,
      severity: finding.severity,
      evidence: [],
    }));
  }
  if (a.extraction?.complete !== true) root.append(node('p', `Partial extraction: analyzed ${a.extraction?.analyzedChars || 0} of ${a.extraction?.sourceChars || 0} characters; ${a.extraction?.omittedChars || 0} omitted. Treat the report as incomplete.`));
  for (const clause of (Array.isArray(a.clauses) ? a.clauses : [])) {
    root.append(buildFinding(clause.category || 'Policy clause', clause));
  }
  const surface = report.observations?.staticPage;
  if (surface) {
    root.append(node('h3', 'Static page observations'));
    root.append(node('p', 'These are references found in the fetched HTML only. Scripts were not run; this does not reveal cookies, browser storage, or runtime requests.'));
    root.append(node('p', `Forms: ${surface.forms.count} found (${surface.forms.externalActions} with an external action); observed field types: ${surface.forms.fieldKinds.join(', ') || 'none identified'}.`));
    for (const script of surface.thirdPartyScripts) root.append(node('p', `Third-party script host: ${script.host} · ${script.classification}`));
    for (const embed of surface.embeds) root.append(node('p', `Third-party embed host: ${embed.host}`));
    if (surface.policyLinks.length) {
      root.append(node('h4', 'Policy links found on this page'));
      const links = node('ul');
      for (const item of surface.policyLinks) {
        const row = node('li'); const link = node('a', item.label); link.href = item.href; link.target = '_blank'; link.rel = 'noopener noreferrer';
        row.append(link); links.append(row);
      }
      root.append(links);
    }
  }
  if (!a.clauses?.length) root.append(node('p', 'No evidence-backed clauses were returned.'));
  root.append(node('p', 'Server scans cannot observe browser cookies, storage, or runtime network activity.'));
}
function renderProfile(record, allRecords = readHistory()) {
  const root = $('profile-view'); root.replaceChildren();
  if (!record) { root.append(node('p', 'Analyze and save a report to view its profile.')); return; }
  const getHost = (item) => String(item.report.analysis?.meta?.host || new URL(item.report.finalUrl || item.report.requestedUrl).hostname).toLowerCase();
  const host = getHost(record);
  const records = [...allRecords, record]
    .filter((item) => { try { return getHost(item) === host; } catch { return false; } })
    .filter((item, index, values) => values.findIndex((candidate) => candidate.savedAt === item.savedAt
      && candidate.report.requestedUrl === item.report.requestedUrl) === index)
    .sort((a, b) => a.savedAt - b.savedAt);
  root.append(node('h3', host));
  root.append(node('p', `Website profile from ${records.length} saved or current policy report${records.length === 1 ? '' : 's'}. Static server scans do not reveal browser cookies, storage, or runtime requests.`));
  const typeLabels = { privacy_policy: 'Privacy', terms_of_service: 'Terms', cookie_policy: 'Cookies', data_policy: 'Data policy' };
  const byType = new Map();
  for (const item of records) {
    const analysis = item.report.analysis || {};
    const type = analysis.meta?.docType || 'other';
    if (!byType.has(type)) byType.set(type, []);
    byType.get(type).push(item);
  }
  for (const [type, versions] of byType) {
    const latest = versions.at(-1); const analysis = latest.report.analysis || {};
    root.append(node('h4', `${typeLabels[type] || type.replaceAll('_', ' ')} · ${versions.length} version${versions.length === 1 ? '' : 's'}`));
    root.append(node('p', `Latest check: ${new Date(latest.savedAt).toLocaleString()} · informational severity: ${analysis.risk?.level || 'Unknown'}.`));
    const categories = analysis.categories || {};
    const list = node('ul');
    for (const [id, item] of Object.entries(categories)) {
      if (item?.present) list.append(node('li', `${id.replaceAll('_', ' ')}: ${item.severity || 'unknown'} — ${item.detail || 'mentioned'}`));
    }
    if (list.children.length) root.append(list);
  }
  const timeline = node('ul');
  for (const item of records.slice(-20).reverse()) {
    const a = item.report.analysis || {};
    timeline.append(node('li', `${typeLabels[a.meta?.docType] || a.meta?.docType || 'Policy'} · ${new Date(item.savedAt).toLocaleString()} · ${a.risk?.level || 'Unknown'} severity`));
  }
  root.append(node('h4', 'Policy history')); root.append(timeline);
  root.append(node('p', 'Tracker coverage is limited to static script and embed references when included in the scan response; cookie and runtime request signals are unavailable.'));
}
function comparisonCoverage(a, b, id) {
  const ca = a.categories?.[id]; const cb = b.categories?.[id];
  const complete = a.extraction?.complete === true && b.extraction?.complete === true;
  const evidence = (x) => Array.isArray(x?.evidence) && x.evidence.some((e) => e && Number.isInteger(e.start) && Number.isInteger(e.end) && e.end > e.start && /^[a-f\d]{64}$/i.test(e.sourceHash || ''));
  if (!complete || ((ca?.present || cb?.present) && !(evidence(ca) || evidence(cb)))) return 'Unknown (incomplete or unverified evidence)';
  if (!!ca?.present === !!cb?.present) return 'No verified presence change';
  return cb?.present ? 'Added in newer report' : 'Removed in newer report';
}
function clauseEvidenceVerified(clause) {
  return Array.isArray(clause?.evidence) && clause.evidence.some((e) => e
    && typeof e.quote === 'string' && clause.clauseText.includes(e.quote)
    && Number.isInteger(e.start) && Number.isInteger(e.end) && e.end > e.start
    && /^[a-f\d]{64}$/i.test(e.sourceHash || ''));
}
function clauseSimilarity(a, b) {
  const stop = new Set(['the','and','for','that','this','with','you','your','our','are','was','will','may','not','have','has','its','their','from','which','can']);
  const tokens = (s) => new Set(String(s || '').toLowerCase().match(/[a-z0-9]{3,}/g)?.filter((x) => !stop.has(x)) || []);
  const left = tokens(a); const right = tokens(b);
  if (!left.size || !right.size) return 0;
  const common = [...left].filter((token) => right.has(token)).length;
  return common / (left.size + right.size - common);
}
function compareClauses(a, b) {
  if (a.extraction?.complete !== true || b.extraction?.complete !== true) return ['Clause changes unknown: at least one extraction was incomplete.'];
  const before = (a.clauses || []).filter(clauseEvidenceVerified);
  const after = (b.clauses || []).filter(clauseEvidenceVerified);
  if (!before.length || !after.length) return ['Clause changes unknown: verified clause evidence was insufficient.'];
  const used = new Set(); const changes = [];
  for (const oldClause of before) {
    let best = -1; let score = 0;
    after.forEach((candidate, index) => {
      if (used.has(index) || (candidate.category && oldClause.category && candidate.category !== oldClause.category)) return;
      const value = clauseSimilarity(oldClause.clauseText, candidate.clauseText);
      if (value > score) { best = index; score = value; }
    });
    if (best < 0 || score < 0.28) {
      changes.push(`Potentially removed: ${oldClause.category || 'policy clause'} — “${oldClause.evidence[0].quote}”`);
      continue;
    }
    used.add(best);
    const next = after[best];
    if (score < 0.82 || oldClause.severity !== next.severity) {
      changes.push(`Potentially modified: ${oldClause.category || 'policy clause'} — earlier: “${oldClause.evidence[0].quote}”; later: “${next.evidence[0].quote}”`);
    }
  }
  after.forEach((clause, index) => {
    if (!used.has(index) && !before.some((oldClause) => clauseSimilarity(oldClause.clauseText, clause.clauseText) >= 0.28)) {
      changes.push(`Potentially added: ${clause.category || 'policy clause'} — “${clause.evidence[0].quote}”`);
    }
  });
  return changes.length ? changes : ['No material change detected in the matched, evidence-backed clauses.'];
}
function renderComparison(records) {
  const controls = $('compare-controls'); controls.replaceChildren();
  const oldSelect = node('select'); const newSelect = node('select');
  oldSelect.setAttribute('aria-label', 'Earlier report'); newSelect.setAttribute('aria-label', 'Later report');
  for (const [index, record] of records.entries()) {
    const label = `${record.report.analysis?.meta?.host || record.report.requestedUrl} · ${new Date(record.savedAt).toLocaleDateString()}`;
    for (const select of [oldSelect, newSelect]) { const opt = node('option', label); opt.value = String(index); select.append(opt); }
  }
  const update = () => {
    const root = $('compare-view'); root.replaceChildren();
    if (records.length < 2) { root.append(node('p', 'Save at least two reports to compare.')); return; }
    const a = records[Number(oldSelect.value)]?.report?.analysis;
    const b = records[Number(newSelect.value)]?.report?.analysis;
    if (!a || !b) return;
    if (!a.meta?.docType || a.meta.docType !== b.meta?.docType) {
      root.append(node('p', 'These reports are not comparable because they use different or unknown document types. Compare two Privacy Policies or two Terms documents.'));
      return;
    }
    const table = node('ul');
    const ids = new Set([...Object.keys(a.categories || {}), ...Object.keys(b.categories || {})]);
    for (const id of ids) table.append(node('li', `${id.replaceAll('_', ' ')}: ${comparisonCoverage(a, b, id)}`));
    root.append(table);
    root.append(node('h3', 'Evidence-backed clause changes'));
    const clauseList = node('ul');
    for (const item of compareClauses(a, b)) clauseList.append(node('li', item));
    root.append(clauseList);
  };
  oldSelect.addEventListener('change', update); newSelect.addEventListener('change', update);
  controls.append(oldSelect, node('span', ' compared with '), newSelect); update();
}
async function readJsonLimited(response) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) throw new Error('Scan response is too large.');
  if (!response.body?.getReader) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > MAX_RESPONSE_BYTES) throw new Error('Scan response is too large.');
    return JSON.parse(text);
  }
  const reader = response.body.getReader(); const chunks = []; let size = 0;
  while (true) {
    const { value, done } = await reader.read(); if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) { await reader.cancel(); throw new Error('Scan response is too large.'); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const part of chunks) { bytes.set(part, offset); offset += part.byteLength; }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}
function validateScanPayload(payload) {
  const fail = () => { throw new Error('Scan service returned invalid report data.'); };
  if (!payload || payload.ok !== true || !payload.scan || typeof payload.scan !== 'object') fail();
  const r = payload.scan; const a = r.analysis;
  if (!validHttpUrl(r.requestedUrl) || !validHttpUrl(r.finalUrl) || !a || a.schemaVersion !== 2
    || typeof a.summary !== 'string' || a.summary.length > 6000 || !Array.isArray(a.clauses) || a.clauses.length > 60
    || !a.meta || !['Low', 'Medium', 'High'].includes(a.risk?.level)
    || typeof a.extraction?.complete !== 'boolean'
    || !Number.isInteger(a.risk?.score) || a.risk.score < 0 || a.risk.score > 100
    || !Number.isSafeInteger(a.extraction.analyzedChars) || a.extraction.analyzedChars < 0 || a.extraction.analyzedChars > 60_000
    || !Number.isSafeInteger(a.extraction.sourceChars) || a.extraction.sourceChars < a.extraction.analyzedChars || a.extraction.sourceChars > 5_000_000
    || !Number.isSafeInteger(a.extraction.omittedChars) || a.extraction.omittedChars < 0 || a.extraction.omittedChars > 5_000_000
    || !a.categories || typeof a.categories !== 'object' || Array.isArray(a.categories)) fail();
  const surface = r.observations?.staticPage;
  if (!surface || surface.coverage !== 'static-html-only'
    || !Array.isArray(surface.thirdPartyScripts) || surface.thirdPartyScripts.length > 25
    || surface.thirdPartyScripts.some((item) => !item || typeof item.host !== 'string' || item.host.length > 253 || typeof item.classification !== 'string' || item.classification.length > 80)
    || !Array.isArray(surface.embeds) || surface.embeds.length > 25
    || surface.embeds.some((item) => !item || typeof item.host !== 'string' || item.host.length > 253)
    || !surface.forms || !Number.isInteger(surface.forms.count) || surface.forms.count < 0 || surface.forms.count > 10000
    || !Array.isArray(surface.forms.fieldKinds) || surface.forms.fieldKinds.length > 10
    || !Array.isArray(surface.policyLinks) || surface.policyLinks.length > 20
    || surface.policyLinks.some((item) => !item || !validHttpUrl(item.href) || typeof item.label !== 'string' || item.label.length > 100)) fail();
  const categoryEntries = Object.entries(a.categories);
  if (categoryEntries.length > CATEGORY_IDS.size || categoryEntries.some(([id, item]) => !CATEGORY_IDS.has(id)
    || !item || typeof item.present !== 'boolean' || !['Low','Medium','High',null].includes(item.severity)
    || typeof item.detail !== 'string' || item.detail.length > 600
    || !Array.isArray(item.evidence) || item.evidence.length > 4)) fail();
  const severities = new Set(['Low', 'Medium', 'High']);
  for (const c of a.clauses) {
    if (!c || typeof c.clauseText !== 'string' || c.clauseText.length > 600
      || typeof c.plainEnglish !== 'string' || c.plainEnglish.length > 600
      || (c.category !== null && !CATEGORY_IDS.has(c.category))
      || !severities.has(c.severity) || !Array.isArray(c.evidence) || c.evidence.length > 4) fail();
    for (const e of c.evidence) {
      if (!e || typeof e.quote !== 'string' || e.quote.length > 300 || !e.quote.trim()
        || !Number.isSafeInteger(e.start) || !Number.isSafeInteger(e.end) || e.start < 0 || e.end <= e.start
        || !c.clauseText.includes(e.quote) || !/^[a-f\d]{64}$/i.test(e.sourceHash || '') || typeof e.quality !== 'string') fail();
    }
  }
  return r;
}
function renderHistory() {
  const records = readHistory();
  const root = $('history-list'); root.replaceChildren();
  for (const [index, record] of records.entries()) {
    const li = node('li', '', 'history-row');
    li.append(node('span', `${safeReportUrl(record.report.finalUrl || record.report.requestedUrl)} · ${new Date(record.savedAt).toLocaleString()}`));
    const actions = node('span');
    const open = node('button', 'Open'); open.type = 'button'; open.addEventListener('click', () => { renderReport(record.report); renderProfile(record); });
    const remove = node('button', 'Delete'); remove.type = 'button'; remove.addEventListener('click', () => { const current = readHistory(); current.splice(index, 1); saveHistory(current); renderHistory(); });
    actions.append(open, remove); li.append(actions); root.append(li);
  }
  if (!records.length) root.append(node('li', 'No locally saved reports.'));
  renderComparison(records);
}
$('scan-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const target = $('policy-url').value.trim();
  const service = $('service-url').value.trim().replace(/\/$/, '');
  if (!validHttpUrl(target) || !validServiceUrl(service)) { $('status').textContent = 'Enter a public HTTP or HTTPS policy URL and a trusted HTTPS scan service (or the local loopback service), without embedded credentials.'; return; }
  $('status').textContent = 'Submitting the URL to the configured scan service…';
  const submit = event.currentTarget.querySelector('button[type="submit"]'); submit.disabled = true;
  try {
    const controller = new AbortController(); const requestTimer = setTimeout(() => controller.abort(), 35_000);
    let response; let payload;
    try {
      response = await fetch(`${service}/api/scan`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: target }), credentials: 'omit', cache: 'no-store', redirect: 'error', signal: controller.signal });
      payload = await readJsonLimited(response);
    } finally { clearTimeout(requestTimer); }
    if (!response.ok) throw new Error(String(payload?.error?.message || `Scan failed (${response.status}).`).slice(0, 250));
    const report = validateScanPayload(payload);
    renderReport(report);
    const record = { savedAt: Date.now(), report: { ...report, requestedUrl: safeReportUrl(report.requestedUrl), finalUrl: safeReportUrl(report.finalUrl) } };
    if ($('save-result').checked) {
      const saved = saveHistory([record, ...readHistory()].slice(0, MAX_HISTORY));
      renderHistory(); renderProfile(record);
      $('status').textContent = saved ? 'Analysis complete. The result was saved in this browser.' : 'Analysis complete. Browser storage could not save this report; the current result remains visible.';
    } else {
      renderProfile(record);
      $('status').textContent = 'Analysis complete. This report was not saved to local history.';
    }
  } catch (error) {
    $('status').textContent = `Could not analyze this URL: ${error.message}. Check that the configured TermsGuard scan service is running and allows this page origin.`;
  } finally { submit.disabled = false; }
});
$('clear-history').addEventListener('click', () => { try { localStorage.removeItem(HISTORY_KEY); } catch {} renderHistory(); renderProfile(null); $('report-view').replaceChildren(node('p', 'No report yet.')); $('status').textContent = 'Local TermsGuard web history cleared.'; });
renderHistory();
