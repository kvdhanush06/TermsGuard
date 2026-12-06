const MAX_RESOURCE_ENTRIES = 1000;

/** Summarize browser-visible resource timing data without making tracker claims. */
export function summarizeResourceObservations(entries, pageUrl, options = {}) {
  let pageAddress;
  try {
    pageAddress = new URL(pageUrl);
  } catch {
    return { scanned: false, coverage: 'unavailable', domains: [], limitations: ['A readable HTTP(S) page URL is required.'] };
  }
  if (!['http:', 'https:'].includes(pageAddress.protocol)) {
    return { scanned: false, coverage: 'unavailable', domains: [], limitations: ['A readable HTTP(S) page URL is required.'] };
  }

  const observedDomains = new Map();
  for (const entry of (Array.isArray(entries) ? entries : []).slice(0, MAX_RESOURCE_ENTRIES)) {
    let resourceAddress;
    try {
      resourceAddress = new URL(entry?.name);
    } catch {
      continue;
    }
    if (!['http:', 'https:'].includes(resourceAddress.protocol)
      || resourceAddress.origin === pageAddress.origin) continue;

    const observedDomain = observedDomains.get(resourceAddress.hostname)
      ?? { host: resourceAddress.hostname, requests: 0, initiatorTypes: [] };
    observedDomain.requests += 1;

    const initiatorType = String(entry?.initiatorType ?? '').slice(0, 40);
    if (initiatorType && !observedDomain.initiatorTypes.includes(initiatorType)) {
      observedDomain.initiatorTypes.push(initiatorType);
    }
    observedDomains.set(resourceAddress.hostname, observedDomain);
  }
  return {
    scanned: true,
    coverage: 'partial',
    observedAt: Number.isFinite(options.observedAt) ? options.observedAt : Date.now(),
    pageHost: pageAddress.hostname,
    durationMs: Number.isFinite(options.durationMs) ? Math.max(0, options.durationMs) : null,
    domains: [...observedDomains.values()]
      .sort((first, second) => first.host.localeCompare(second.host))
      .map((domain) => ({ ...domain, classification: 'unclassified' })),
    limitations: [
      'This is a partial snapshot of resource timing entries visible to the browser.',
      'Some requests may be omitted or unavailable; observed domains have no behavioral classification.',
    ],
  };
}
