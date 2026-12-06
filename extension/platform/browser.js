/** Identify the browser API namespace exposed to this extension. */
export function detectBrowser(env = globalThis) {
  if (env?.browser?.runtime) return 'firefox';
  if (env?.chrome?.runtime) return 'chromium';
  return 'unknown';
}

/** Read the current resource-timing snapshot from a single user-selected tab. */
export async function readActiveTabResources(tabId, api = globalThis.browser ?? globalThis.chrome) {
  if (!Number.isInteger(tabId) || tabId < 0) throw new TypeError('A valid active tab id is required.');
  if (typeof api?.scripting?.executeScript !== 'function') throw new Error('This browser does not support active-tab resource observation.');
  const results = await api.scripting.executeScript({
    target: { tabId },
    func: () => performance.getEntriesByType('resource').slice(0, 1000).map(({ name, initiatorType }) => ({ name, initiatorType })),
  });
  const snapshot = Array.isArray(results) ? results[0]?.result : results?.result;
  return Array.isArray(snapshot) ? snapshot : [];
}
