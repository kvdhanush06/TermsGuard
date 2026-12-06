const MAX_RESOURCE_ENTRIES = 1000;

/** Summarize browser-visible resource timing data without making tracker claims. */
export function summarizeResourceObservations(entries, pageUrl, options = {}) {
  let page;
  try {
    page = new URL(pageUrl);
  } catch {
    return { scanned: false, coverage: 'unavailable', domains: [], limitations: ['A readable HTTP(S) page URL is required.'] };
  }
  if (!['http:', 'https:'].includes(page.protocol)) {
    return { scanned: false, coverage: 'unavailable', domains: [], limitations: ['A readable HTTP(S) page URL is required.'] };
  }

  const domains = new Map();
  for (const entry of (Array.isArray(entries) ? entries : []).slice(0, MAX_RESOURCE_ENTRIES)) {
    let resource;
    try { resource = new URL(entry?.name); } catch { continue; }
    if (!['http:', 'https:'].includes(resource.protocol) || resource.origin === page.origin) continue;
    const prior = domains.get(resource.hostname) ?? { host: resource.hostname, requests: 0, initiatorTypes: [] };
    prior.requests += 1;
    const type = String(entry?.initiatorType ?? '').slice(0, 40);
    if (type && !prior.initiatorTypes.includes(type)) prior.initiatorTypes.push(type);
    domains.set(resource.hostname, prior);
  }
  return {
    scanned: true,
    coverage: 'partial',
    observedAt: Number.isFinite(options.observedAt) ? options.observedAt : Date.now(),
    pageHost: page.hostname,
    durationMs: Number.isFinite(options.durationMs) ? Math.max(0, options.durationMs) : null,
    domains: [...domains.values()].sort((a, b) => a.host.localeCompare(b.host)).map((domain) => ({ ...domain, classification: 'unclassified' })),
    limitations: [
      'This is a partial snapshot of resource timing entries visible to the browser.',
      'Some requests may be omitted or unavailable; observed domains have no behavioral classification.',
    ],
  };
}
