const HISTORY_KEY = 'termsguard.publicHistory.v1';
const MAX_HISTORY = 50;
const MAX_HISTORY_BYTES = 4_000_000;
const RETENTION_DAYS = 90;
const MAX_RESPONSE_BYTES = 2_000_000;
const CATEGORY_IDS = new Set([
  'personal_data',
  'device_data',
  'location',
  'contacts',
  'browsing_activity',
  'payment_information',
  'sensitive_data',
  'precise_location',
  'approximate_location',
  'biometric_data',
  'health_data',
  'children_data',
  'communications_content',
  'device_fingerprinting',
  'social_graph',
  'inferred_interests',
  'advertising',
  'personalization',
  'analytics',
  'ai_training',
  'profiling',
  'service_improvement',
  'human_review',
  'automated_decisions',
  'cross_context_advertising',
  'fraud_prevention',
  'vendors',
  'advertisers',
  'affiliates',
  'government',
  'business_transfers',
  'partners',
  'independent_controllers',
  'data_brokers',
  'international_transfers',
  'transfer_safeguards',
  'retention_duration',
  'deletion_conditions',
  'event_based_retention',
  'account_closure_deletion',
  'backup_retention',
  'legal_holds',
  'deidentification',
  'residual_copies',
  'access',
  'delete',
  'correct',
  'export',
  'opt_out',
  'consent_withdrawal',
  'objection',
  'appeals_complaints',
  'regional_rights',
  'identity_verification',
  'account_termination',
  'liability',
  'arbitration',
  'dispute_resolution',
  'intellectual_property',
  'content_rights',
  'automatic_renewal',
  'unilateral_changes',
  'warranty_disclaimer',
  'indemnity',
  'governing_law',
  'venue',
  'cancellation',
  'license_duration',
  'sublicensing',
  'notice_period',
  'user_remedies',
]);
const getElementById = (id) => document.getElementById(id);
const createElement = (tag, text = '', className = '') => {
  const element = document.createElement(tag);
  if (text) element.textContent = String(text);
  if (className) element.className = className;
  return element;
};
const setHistoryStatus = (message) => {
  getElementById('history-status').textContent = message;
};
const isValidHttpUrl = (value) => {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
  }
  catch { return false; }
};
const isValidServiceUrl = (value) => {
  try {
    const url = new URL(value);
    const isLoopbackHost = url.hostname === 'localhost'
      || url.hostname.endsWith('.localhost')
      || url.hostname === '[::1]'
      || /^127\./.test(url.hostname);
    return (url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHost))
      && !url.username && !url.password && (url.pathname === '/' || url.pathname === '')
      && !url.search && !url.hash;
  } catch { return false; }
};
const sanitizeReportUrl = (value) => {
  try {
    const url = new URL(value);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.href;
  }
  catch { return ''; }
};
function readHistory() {
  setHistoryStatus('');
  let stored;
  try {
    stored = localStorage.getItem(HISTORY_KEY);
  } catch {
    setHistoryStatus('Stored report history could not be read. Check browser storage access; existing data was left untouched.');
    return [];
  }
  if (stored === null) return [];

  let records;
  try { records = JSON.parse(stored); }
  catch { records = null; }
  if (!Array.isArray(records)) {
    try {
      localStorage.removeItem(HISTORY_KEY);
    } catch {
      setHistoryStatus('Invalid stored report history could not be removed. Check browser storage access.');
      return [];
    }
    setHistoryStatus('Invalid stored report history was removed.');
    return [];
  }

  const cutoff = Date.now() - RETENTION_DAYS * 86400000;
  const retained = records.filter((r) => {
    if (!r || !Number.isFinite(r.savedAt) || r.savedAt < cutoff || typeof r.report !== 'object') return false;
    try { validateScanPayload({ ok: true, scan: r.report }); return true; } catch { return false; }
  })
    .slice(0, MAX_HISTORY);
  if (retained.length !== records.length) {
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(retained));
    } catch {
      setHistoryStatus('Expired or invalid reports could not be removed from browser storage. Clear history or check browser storage access.');
    }
  }
  return retained;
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
  catch { getElementById('status').textContent = 'Browser storage is unavailable or full. The current report remains visible but was not saved.'; return false; }
}
function labeledText(label, value) {
  const line = createElement('p');
  const title = createElement('strong', `${label}: `);
  line.append(title, document.createTextNode(String(value || 'Not stated in the analyzed text.')));
  return line;
}
function buildFinding(heading, clause, fallbackDetail = '') {
  const article = createElement('article', '', 'finding');
  const severity = clause.severity || 'Unknown';
  article.dataset.severity = severity;
  article.append(createElement('h3', heading));
  article.append(labeledText('Severity', severity));
  const original = createElement('details');
  original.append(createElement('summary', 'Policy text'));
  original.append(createElement('p', clause.clauseText || fallbackDetail || 'Original clause text was not returned.'));
  article.append(original);
  article.append(labeledText('Plain-English explanation', clause.plainEnglish || fallbackDetail));
  article.append(labeledText('Why it matters', clause.whyItMatters));
  article.append(labeledText('Potential user impact', clause.userImpact));
  const quote = clause.evidence?.find?.((e) => typeof e.quote === 'string')?.quote
    || clause.evidence?.find?.((e) => typeof e === 'string');
  if (quote) article.append(createElement('blockquote', `Evidence: “${quote}”`, 'evidence'));
  return article;
}
function buildSummaryInsight(finding) {
  const article = createElement('article', '', 'finding');
  article.dataset.severity = finding.severity || 'Unknown';
  article.append(createElement('h3', finding.title || 'Summary insight'));
  article.append(labeledText('Severity', finding.severity));
  article.append(labeledText('Summary', finding.detail));
  return article;
}
function renderReport(report) {
  const root = getElementById('report-view'); root.replaceChildren();
  const a = report.analysis || {};
  root.append(createElement('p', `${a.meta?.title || 'Policy report'} · ${sanitizeReportUrl(report.finalUrl || report.requestedUrl)}`));
  const source = sanitizeReportUrl(report.finalUrl || report.requestedUrl);
  if (source && isValidHttpUrl(source)) {
    const link = createElement('a', 'Open original policy page'); link.href = source; link.target = '_blank'; link.rel = 'noopener noreferrer';
    root.append(link);
  }
  if (report.fetchedAt) root.append(createElement('p', `Retrieved: ${report.fetchedAt}`));
  root.append(createElement('p', `Document type: ${a.meta?.docType || 'unknown'} · Overall severity: ${a.risk?.level || 'Unknown'} (informational)`));
  root.append(labeledText('Risk rationale', a.risk?.rationale));
  root.append(createElement('p', a.summary || 'No summary available.'));
  if (Array.isArray(a.careAbout) && a.careAbout.length) {
    root.append(createElement('h3', 'Summary insights'));
    root.append(createElement('p', 'These are overview points. The source-backed clause sections below retain the original policy text and available explanations.'));
    for (const finding of a.careAbout) {
      if (finding && typeof finding === 'object') root.append(buildSummaryInsight(finding));
    }
  }
  if (a.extraction?.complete !== true) {
    root.append(createElement('p', `Partial extraction: analyzed ${a.extraction?.analyzedChars || 0} of ${a.extraction?.sourceChars || 0} characters; ${a.extraction?.omittedChars || 0} omitted. Treat the report as incomplete.`));
  }
  for (const clause of (Array.isArray(a.clauses) ? a.clauses : [])) {
    root.append(buildFinding(clause.category || 'Policy clause', clause));
  }
  const surface = report.observations?.staticPage;
  if (surface) {
    root.append(createElement('h3', 'Static page observations'));
    root.append(createElement('p', 'These are references found in the fetched HTML only. Scripts were not run; this does not reveal cookies, browser storage, or runtime requests.'));
    const fieldKinds = surface.forms.fieldKinds.join(', ') || 'none identified';
    root.append(createElement('p', `Forms: ${surface.forms.count} found (${surface.forms.externalActions} with an external action); observed field types: ${fieldKinds}.`));
    for (const script of surface.thirdPartyScripts) {
      root.append(createElement('p', `Third-party script host: ${script.host} · ${script.classification}`));
    }
    for (const embed of surface.embeds) {
      root.append(createElement('p', `Third-party embed host: ${embed.host}`));
    }
    if (surface.policyLinks.length) {
      root.append(createElement('h4', 'Policy links found on this page'));
      const links = createElement('ul');
      for (const item of surface.policyLinks) {
        const row = createElement('li');
        const link = createElement('a', item.label);
        link.href = item.href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        row.append(link); links.append(row);
      }
      root.append(links);
    }
  }
  if (!a.clauses?.length) root.append(createElement('p', 'No evidence-backed clauses were returned.'));
  root.append(createElement('p', 'Server scans cannot observe browser cookies, storage, or runtime network activity.'));
}
function renderProfile(record, allRecords = readHistory()) {
  const root = getElementById('profile-view'); root.replaceChildren();
  if (!record) { root.append(createElement('p', 'Analyze and save a report to view its profile.')); return; }
  const getHost = (item) => String(item.report.analysis?.meta?.host || new URL(item.report.finalUrl || item.report.requestedUrl).hostname).toLowerCase();
  const host = getHost(record);
  const records = [...allRecords, record]
    .filter((item) => { try { return getHost(item) === host; } catch { return false; } })
    .filter((item, index, values) => values.findIndex((candidate) => candidate.savedAt === item.savedAt
      && candidate.report.requestedUrl === item.report.requestedUrl) === index)
    .sort((a, b) => a.savedAt - b.savedAt);
  root.append(createElement('h3', host));
  root.append(createElement('p',
    `This local profile combines ${records.length} saved or current report${records.length === 1 ? '' : 's'} for this website, grouped by document type. The timeline shows up to 20 reports. Static server scans do not reveal browser cookies, storage, or runtime requests.`,
  ));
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
    root.append(createElement('h4', `${typeLabels[type] || type.replaceAll('_', ' ')} · ${versions.length} version${versions.length === 1 ? '' : 's'}`));
    root.append(createElement('p', `Latest check: ${new Date(latest.savedAt).toLocaleString()} · informational severity: ${analysis.risk?.level || 'Unknown'}.`));
    const categories = analysis.categories || {};
    const list = createElement('ul');
    for (const [id, item] of Object.entries(categories)) {
      if (item?.present) list.append(createElement('li', `${id.replaceAll('_', ' ')}: ${item.severity || 'unknown'} — ${item.detail || 'mentioned'}`));
    }
    if (list.children.length) root.append(list);
  }
  const timeline = createElement('ul');
  for (const item of records.slice(-20).reverse()) {
    const a = item.report.analysis || {};
    const documentType = typeLabels[a.meta?.docType] || a.meta?.docType || 'Policy';
    const checkedAt = new Date(item.savedAt).toLocaleString();
    const severity = a.risk?.level || 'Unknown';
    timeline.append(createElement('li', `${documentType} · ${checkedAt} · ${severity} severity`));
  }
  root.append(createElement('h4', 'Policy history')); root.append(timeline);
  root.append(createElement('p',
    'Tracker coverage is limited to static script and embed references when included in the scan response; cookie and runtime request signals are unavailable.',
  ));
}
function comparisonCoverage(earlierAnalysis, laterAnalysis, categoryId) {
  const earlierCategory = earlierAnalysis.categories?.[categoryId];
  const laterCategory = laterAnalysis.categories?.[categoryId];
  const bothExtractionsComplete = earlierAnalysis.extraction?.complete === true
    && laterAnalysis.extraction?.complete === true;
  const hasVerifiedEvidence = (category) => Array.isArray(category?.evidence)
    && category.evidence.some((evidence) => evidence
      && Number.isInteger(evidence.start)
      && Number.isInteger(evidence.end)
      && evidence.end > evidence.start
      && /^[a-f\d]{64}$/i.test(evidence.sourceHash || ''));
  if (!bothExtractionsComplete
    || ((earlierCategory?.present || laterCategory?.present)
      && !(hasVerifiedEvidence(earlierCategory) || hasVerifiedEvidence(laterCategory)))) {
    return 'Unknown (incomplete or unverified evidence)';
  }
  if (!!earlierCategory?.present === !!laterCategory?.present) return 'No verified presence change';
  return laterCategory?.present ? 'Added in newer report' : 'Removed in newer report';
}
function clauseEvidenceVerified(clause) {
  return Array.isArray(clause?.evidence) && clause.evidence.some((e) => e
    && typeof e.quote === 'string' && clause.clauseText.includes(e.quote)
    && Number.isInteger(e.start) && Number.isInteger(e.end) && e.end > e.start
    && /^[a-f\d]{64}$/i.test(e.sourceHash || ''));
}
function clauseSimilarity(earlierText, laterText) {
  const stopWords = new Set(['the','and','for','that','this','with','you','your','our','are','was','will','may','not','have','has','its','their','from','which','can']);
  const tokenize = (text) => new Set(
    String(text || '').toLowerCase().match(/[a-z0-9]{3,}/g)?.filter((token) => !stopWords.has(token)) || [],
  );
  const earlierTokens = tokenize(earlierText);
  const laterTokens = tokenize(laterText);
  if (!earlierTokens.size || !laterTokens.size) return 0;
  const sharedTokenCount = [...earlierTokens].filter((token) => laterTokens.has(token)).length;
  return sharedTokenCount / (earlierTokens.size + laterTokens.size - sharedTokenCount);
}
function compareClauses(earlierAnalysis, laterAnalysis) {
  if (earlierAnalysis.extraction?.complete !== true || laterAnalysis.extraction?.complete !== true) {
    return ['Clause changes unknown: at least one extraction was incomplete.'];
  }
  const earlierClauses = (earlierAnalysis.clauses || []).filter(clauseEvidenceVerified);
  const laterClauses = (laterAnalysis.clauses || []).filter(clauseEvidenceVerified);
  if (!earlierClauses.length || !laterClauses.length) {
    return ['Clause changes unknown: verified clause evidence was insufficient.'];
  }
  const matchedLaterIndices = new Set();
  const changes = [];
  for (const earlierClause of earlierClauses) {
    let bestLaterIndex = -1;
    let bestSimilarity = 0;
    laterClauses.forEach((candidate, index) => {
      if (matchedLaterIndices.has(index)
        || (candidate.category && earlierClause.category && candidate.category !== earlierClause.category)) return;
      const similarity = clauseSimilarity(earlierClause.clauseText, candidate.clauseText);
      if (similarity > bestSimilarity) {
        bestLaterIndex = index;
        bestSimilarity = similarity;
      }
    });
    if (bestLaterIndex < 0 || bestSimilarity < 0.28) {
      changes.push(`Potentially removed: ${earlierClause.category || 'policy clause'} — “${earlierClause.evidence[0].quote}”`);
      continue;
    }
    matchedLaterIndices.add(bestLaterIndex);
    const laterClause = laterClauses[bestLaterIndex];
    if (bestSimilarity < 0.82 || earlierClause.severity !== laterClause.severity) {
      changes.push(`Potentially modified: ${earlierClause.category || 'policy clause'} — earlier: “${earlierClause.evidence[0].quote}”; later: “${laterClause.evidence[0].quote}”`);
    }
  }
  laterClauses.forEach((clause, index) => {
    if (!matchedLaterIndices.has(index)
      && !earlierClauses.some((earlierClause) => clauseSimilarity(earlierClause.clauseText, clause.clauseText) >= 0.28)) {
      changes.push(`Potentially added: ${clause.category || 'policy clause'} — “${clause.evidence[0].quote}”`);
    }
  });
  return changes.length ? changes : ['No material change detected in the matched, evidence-backed clauses.'];
}
function renderComparison(records) {
  const controls = getElementById('compare-controls'); controls.replaceChildren();
  const oldSelect = createElement('select'); const newSelect = createElement('select');
  oldSelect.setAttribute('aria-label', 'Earlier report'); newSelect.setAttribute('aria-label', 'Later report');
  for (const [index, record] of records.entries()) {
    const label = `${record.report.analysis?.meta?.host || record.report.requestedUrl} · ${new Date(record.savedAt).toLocaleDateString()}`;
    for (const select of [oldSelect, newSelect]) { const opt = createElement('option', label); opt.value = String(index); select.append(opt); }
  }
  const update = () => {
    const root = getElementById('compare-view'); root.replaceChildren();
    if (records.length < 2) { root.append(createElement('p', 'Save at least two reports to compare.')); return; }
    const a = records[Number(oldSelect.value)]?.report?.analysis;
    const b = records[Number(newSelect.value)]?.report?.analysis;
    if (!a || !b) return;
    if (!a.meta?.docType || a.meta.docType !== b.meta?.docType) {
      const earlierType = String(a.meta?.docType || 'unknown').replaceAll('_', ' ');
      const laterType = String(b.meta?.docType || 'unknown').replaceAll('_', ' ');
      root.append(createElement('p', `Cannot compare ${earlierType} with ${laterType}. Choose reports with the same known document type, such as two Privacy Policies.`));
      return;
    }
    const table = createElement('ul');
    const ids = new Set([...Object.keys(a.categories || {}), ...Object.keys(b.categories || {})]);
    for (const id of ids) table.append(createElement('li', `${id.replaceAll('_', ' ')}: ${comparisonCoverage(a, b, id)}`));
    root.append(table);
    root.append(createElement('h3', 'Evidence-backed clause changes'));
    const clauseList = createElement('ul');
    for (const item of compareClauses(a, b)) clauseList.append(createElement('li', item));
    root.append(clauseList);
  };
  oldSelect.addEventListener('change', update); newSelect.addEventListener('change', update);
  controls.append(oldSelect, createElement('span', ' compared with '), newSelect); update();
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
  if (!isValidHttpUrl(r.requestedUrl) || !isValidHttpUrl(r.finalUrl) || !a || a.schemaVersion !== 2
    || typeof a.summary !== 'string' || a.summary.length > 6000 || !Array.isArray(a.clauses) || a.clauses.length > 60
    || !a.meta || !['Low', 'Medium', 'High'].includes(a.risk?.level)
    || typeof a.extraction?.complete !== 'boolean'
    || !Number.isInteger(a.risk?.score) || a.risk.score < 0 || a.risk.score > 100
    || !Number.isSafeInteger(a.extraction.analyzedChars) || a.extraction.analyzedChars < 0 || a.extraction.analyzedChars > 60_000
    || !Number.isSafeInteger(a.extraction.sourceChars) || a.extraction.sourceChars < a.extraction.analyzedChars || a.extraction.sourceChars > 5_000_000
    || !Number.isSafeInteger(a.extraction.omittedChars) || a.extraction.omittedChars < 0 || a.extraction.omittedChars > 5_000_000
    || !a.categories || typeof a.categories !== 'object' || Array.isArray(a.categories)
    || (a.careAbout !== undefined && (!Array.isArray(a.careAbout) || a.careAbout.length > 20
      || a.careAbout.some((item) => !item || typeof item !== 'object'
        || typeof item.title !== 'string' || item.title.length > 200
        || typeof item.detail !== 'string' || item.detail.length > 600
        || !['Low', 'Medium', 'High'].includes(item.severity))))) fail();
  const surface = r.observations?.staticPage;
  if (!surface || surface.coverage !== 'static-html-only'
    || !Array.isArray(surface.thirdPartyScripts) || surface.thirdPartyScripts.length > 25
    || surface.thirdPartyScripts.some((item) => !item
      || typeof item.host !== 'string' || item.host.length > 253
      || typeof item.classification !== 'string' || item.classification.length > 80)
    || !Array.isArray(surface.embeds) || surface.embeds.length > 25
    || surface.embeds.some((item) => !item || typeof item.host !== 'string' || item.host.length > 253)
    || !surface.forms || !Number.isInteger(surface.forms.count) || surface.forms.count < 0 || surface.forms.count > 10000
    || !Array.isArray(surface.forms.fieldKinds) || surface.forms.fieldKinds.length > 10
    || !Array.isArray(surface.policyLinks) || surface.policyLinks.length > 20
    || surface.policyLinks.some((item) => !item
      || !isValidHttpUrl(item.href)
      || typeof item.label !== 'string'
      || item.label.length > 100)) fail();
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
  const root = getElementById('history-list'); root.replaceChildren();
  for (const [index, record] of records.entries()) {
    const li = createElement('li', '', 'history-row');
    li.append(createElement('span', `${sanitizeReportUrl(record.report.finalUrl || record.report.requestedUrl)} · ${new Date(record.savedAt).toLocaleString()}`));
    const actions = createElement('span');
    const open = createElement('button', 'Open');
    open.type = 'button';
    open.addEventListener('click', () => {
      renderReport(record.report);
      renderProfile(record);
    });
    const remove = createElement('button', 'Delete');
    remove.type = 'button';
    remove.addEventListener('click', () => {
      const current = readHistory();
      current.splice(index, 1);
      saveHistory(current);
      renderHistory();
    });
    actions.append(open, remove); li.append(actions); root.append(li);
  }
  if (!records.length) root.append(createElement('li', 'No locally saved reports.'));
  renderComparison(records);
}
getElementById('scan-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const target = getElementById('policy-url').value.trim();
  const service = getElementById('service-url').value.trim().replace(/\/$/, '');
  const tokenInput = getElementById('service-token');
  const scannerToken = tokenInput.value.trim();
  const scanConsent = getElementById('scan-consent');
  if (!scanConsent.checked) {
    getElementById('status').textContent = 'Confirm that you want to send this policy URL to the configured scan service.';
    return;
  }
  if (!isValidHttpUrl(target) || !isValidServiceUrl(service)) {
    getElementById('status').textContent = 'Enter a public HTTP or HTTPS policy URL and a trusted HTTPS scan service (or the local loopback service), without embedded credentials.';
    scanConsent.checked = false;
    return;
  }
  const serviceHost = new URL(service).hostname;
  const loopbackService = serviceHost === 'localhost' || serviceHost.endsWith('.localhost')
    || serviceHost === '[::1]' || /^127\./.test(serviceHost);
  if (!loopbackService && !scannerToken) {
    getElementById('status').textContent = 'Enter the access token for the remote scan service. Do not use a public scanner without authentication.';
    scanConsent.checked = false;
    return;
  }
  scanConsent.checked = false;
  getElementById('status').textContent = 'Submitting the URL to the configured scan service…';
  const submit = event.currentTarget.querySelector('button[type="submit"]'); submit.disabled = true;
  scanConsent.disabled = true;
  try {
    const controller = new AbortController();
    const requestTimer = setTimeout(() => controller.abort(), 35_000);
    let response; let payload;
    try {
      response = await fetch(`${service}/api/scan`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(scannerToken ? { authorization: `Bearer ${scannerToken}` } : {}),
        },
        body: JSON.stringify({ url: target }),
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        signal: controller.signal,
      });
      payload = await readJsonLimited(response);
    } finally { clearTimeout(requestTimer); }
    if (!response.ok) throw new Error(String(payload?.error?.message || `Scan failed (${response.status}).`).slice(0, 250));
    const report = validateScanPayload(payload);
    renderReport(report);
    const record = {
      savedAt: Date.now(),
      report: {
        ...report,
        requestedUrl: sanitizeReportUrl(report.requestedUrl),
        finalUrl: sanitizeReportUrl(report.finalUrl),
      },
    };
    if (getElementById('save-result').checked) {
      const saved = saveHistory([record, ...readHistory()].slice(0, MAX_HISTORY));
      renderHistory(); renderProfile(record);
      getElementById('status').textContent = saved
        ? 'Analysis complete. The result was saved in this browser.'
        : 'Analysis complete. Browser storage could not save this report; the current result remains visible.';
    } else {
      renderProfile(record);
      getElementById('status').textContent = 'Analysis complete. This report was not saved to local history.';
    }
  } catch (error) {
    const guidance = 'Check that the configured TermsGuard scan service is running and allows this page origin.';
    getElementById('status').textContent = `Could not analyze this URL: ${error.message}. ${guidance}`;
  } finally {
    tokenInput.value = '';
    submit.disabled = false;
    scanConsent.disabled = false;
    scanConsent.checked = false;
  }
});
getElementById('clear-history').addEventListener('click', () => {
  try {
    localStorage.removeItem(HISTORY_KEY);
    if (localStorage.getItem(HISTORY_KEY) !== null) throw new Error('History remains in browser storage.');
  } catch {
    setHistoryStatus('Could not confirm that local history was cleared. Browser storage may be unavailable; no success was recorded.');
    getElementById('status').textContent = 'Local history could not be cleared. Check browser storage access and try again.';
    return;
  }
  setHistoryStatus('');
  renderHistory();
  renderProfile(null);
  getElementById('report-view').replaceChildren(createElement('p', 'No report yet.'));
  getElementById('status').textContent = 'Local TermsGuard web history cleared.';
});
renderHistory();
