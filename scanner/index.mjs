import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { analyzeLocally } from '../extension/core/local-analyzer.js';
import { evaluateDocument } from '../extension/content/extract.js';

const SAFE_ERRORS = {
  INVALID_URL: ['Invalid URL', 400], BLOCKED_ADDRESS: ['Target address is not public', 400],
  DNS_FAILURE: ['Could not resolve target host', 502], FETCH_FAILED: ['Could not fetch target page', 502],
  TIMEOUT: ['Target page timed out', 504], TOO_LARGE: ['Target page exceeds the size limit', 413],
  TOO_MANY_REDIRECTS: ['Target page redirected too many times', 502],
  UNSUPPORTED_CONTENT_ENCODING: ['Compressed responses are not supported', 415],
  UNSUPPORTED_CONTENT_TYPE: ['Target is not a supported text document', 415],
  HTTP_STATUS: ['Target page returned an unsuccessful response', 502],
  NOT_POLICY: ['Page did not contain strong legal-policy signals', 422],
};
function fail(code) { const error = new Error(SAFE_ERRORS[code]?.[0] || 'Scan failed'); error.code = SAFE_ERRORS[code] ? code : 'FETCH_FAILED'; return error; }

function ipv4Number(ip) {
  const parts = ip.split('.'); if (parts.length !== 4 || parts.some(p => !/^\d{1,3}$/.test(p) || Number(p) > 255)) return null;
  return parts.map(Number);
}
const in4 = (a, b, c, d, x, y, z, w, prefix) => {
  const value = (((a * 256 + b) * 256 + c) * 256 + d) >>> 0;
  const base = (((x * 256 + y) * 256 + z) * 256 + w) >>> 0;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (value & mask) === (base & mask);
};
function ipv6Words(ip) {
  let s = ip.toLowerCase().split('%')[0];
  if (s.includes('.')) {
    const i = s.lastIndexOf(':'); const v4 = ipv4Number(s.slice(i + 1)); if (!v4) return null;
    s = `${s.slice(0, i)}:${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = s.split('::'); if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : []; const right = halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length; if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const parts = [...left, ...Array(missing).fill('0'), ...right];
  if (parts.length !== 8 || parts.some(x => !/^[\da-f]{1,4}$/.test(x))) return null;
  return parts.map(x => parseInt(x, 16));
}
export function isPublicAddress(address) {
  if (typeof address !== 'string' || net.isIP(address) === 0) return false;
  if (net.isIP(address) === 4) {
    const a = ipv4Number(address); if (!a) return false; const [x,y,z,w] = a;
    const ranges = [[0,0,0,0,8],[10,0,0,0,8],[100,64,0,0,10],[127,0,0,0,8],[169,254,0,0,16],[172,16,0,0,12],[192,0,0,0,24],[192,0,2,0,24],[192,88,99,0,24],[192,168,0,0,16],[198,18,0,0,15],[198,51,100,0,24],[203,0,113,0,24],[224,0,0,0,4],[240,0,0,0,4]];
    return !ranges.some(r => in4(x,y,z,w,...r)) && !(x === 255 && y === 255 && z === 255 && w === 255);
  }
  const w = ipv6Words(address); if (!w) return false;
  // Publicly routable IPv6 global unicast only; exclude protocol-assignment and documentation blocks.
  const global = (w[0] & 0xe000) === 0x2000;
  const doc = w[0] === 0x2001 && w[1] === 0x0db8;
  // RFC 9637 reserves 3fff::/20 for documentation; it is inside 2000::/3.
  const documentation3fff = w[0] === 0x3fff && (w[1] & 0xf000) === 0;
  const special2001 = w[0] === 0x2001 && (w[1] === 0 || w[1] === 2 || w[1] === 0x10);
  const sixToFour = w[0] === 0x2002;
  const benchmark = w[0] === 0x2001 && w[1] === 0x0002;
  const mapped = w.slice(0,5).every(n => n === 0) && w[5] === 0xffff;
  const orchid = w[0] === 0x2001 && w[1] === 0x20;
  return global && !doc && !documentation3fff && !special2001 && !sixToFour && !benchmark && !mapped && !orchid;
}

export function validateTargetUrl(input) {
  if (typeof input !== 'string' || input.length > 4096 || /[\u0000-\u0020\\]/.test(input) || /%(?:2f|5c)/i.test(input)) throw fail('INVALID_URL');
  let url; try { url = new URL(input); } catch { throw fail('INVALID_URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw fail('INVALID_URL');
  const port = url.port; if (port && port !== (url.protocol === 'https:' ? '443' : '80')) throw fail('INVALID_URL');
  if (!url.hostname || /[%]/.test(url.hostname)) throw fail('INVALID_URL');
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (net.isIP(hostname)) { if (!isPublicAddress(hostname)) throw fail('BLOCKED_ADDRESS'); }
  else {
    // Numeric legacy IPv4 and local names can bypass address policy when URL parsers normalize them.
    if (!hostname.includes('.') || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') || /^[\d.]+$/.test(hostname)) throw fail('BLOCKED_ADDRESS');
  }
  return url;
}

async function defaultResolve(host) { return dns.lookup(host, { all: true, verbatim: true }); }
function withinDeadline(promise, timeoutMs, code = 'TIMEOUT') {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(fail(code)), Math.max(1, timeoutMs)); }),
  ]).finally(() => clearTimeout(timer));
}
function requestPinned(url, { address, family, servername, timeoutMs, maxBytes }) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    let settled = false; const finish = (fn, value) => { if (!settled) { settled = true; fn(value); } };
    const req = transport.request(url, {
      method: 'GET', agent: false, servername: net.isIP(url.hostname.replace(/^\[|\]$/g,'')) ? undefined : servername,
      lookup: (_host, _opts, cb) => cb(null, address, family),
      headers: { 'user-agent': 'TermsGuard-URL-Scanner/1.0', accept: 'text/html,application/xhtml+xml,text/plain;q=0.9', 'accept-encoding': 'identity', connection: 'close' },
      rejectUnauthorized: true,
    }, response => {
      const chunks = []; let size = 0;
      response.on('data', chunk => { size += chunk.length; if (size > maxBytes) { response.destroy(); req.destroy(fail('TOO_LARGE')); return; } chunks.push(chunk); });
      response.on('end', () => finish(resolve, { statusCode: response.statusCode, headers: response.headers, body: Buffer.concat(chunks), responseBytes: size }));
      response.on('error', e => finish(reject, e.code ? fail(e.code === 'TOO_LARGE' ? 'TOO_LARGE' : 'FETCH_FAILED') : fail('FETCH_FAILED')));
    });
    const timer = setTimeout(() => req.destroy(fail('TIMEOUT')), timeoutMs);
    req.on('close', () => clearTimeout(timer));
    req.setTimeout(timeoutMs, () => { req.destroy(fail('TIMEOUT')); });
    req.on('error', e => finish(reject, e.code === 'TIMEOUT' ? fail('TIMEOUT') : e.code === 'TOO_LARGE' ? fail('TOO_LARGE') : fail('FETCH_FAILED')));
    req.end();
  });
}
const redirectCodes = new Set([301,302,303,307,308]);
export function createSafeFetcher({ resolveAddresses = defaultResolve, requestPinned: request = requestPinned, maxRedirects = 3, maxBytes = 1_500_000, timeoutMs = 12_000, totalTimeoutMs = 25_000 } = {}) {
  return async function fetchPage(target) {
    const started = Date.now(); let current = validateTargetUrl(String(target)); const redirects = [];
    for (let hop = 0; ; hop += 1) {
      if (Date.now() - started > totalTimeoutMs) throw fail('TIMEOUT');
      const host = current.hostname.replace(/^\[|\]$/g, ''); let addresses;
      try {
        addresses = net.isIP(host) ? [{ address: host, family: net.isIP(host) }]
          : await withinDeadline(Promise.resolve().then(() => resolveAddresses(host)), Math.min(timeoutMs, totalTimeoutMs - (Date.now() - started)));
      }
      catch (error) { throw error?.code === 'TIMEOUT' ? error : fail('DNS_FAILURE'); }
      if (Date.now() - started >= totalTimeoutMs) throw fail('TIMEOUT');
      if (!Array.isArray(addresses) || addresses.length === 0 || addresses.some(item => !isPublicAddress(item.address))) throw fail('BLOCKED_ADDRESS');
      const chosen = addresses[0];
      const remainingMs = totalTimeoutMs - (Date.now() - started);
      const result = await withinDeadline(request(current, { address: chosen.address, family: chosen.family || net.isIP(chosen.address), servername: host, timeoutMs: Math.min(timeoutMs, remainingMs), maxBytes }), remainingMs);
      const headers = result.headers || {};
      if (headers['content-encoding'] && String(headers['content-encoding']).toLowerCase() !== 'identity') throw fail('UNSUPPORTED_CONTENT_ENCODING');
      if (redirectCodes.has(result.statusCode)) {
        if (hop >= maxRedirects) throw fail('TOO_MANY_REDIRECTS');
        const location = headers.location; if (typeof location !== 'string' || location.length > 4096) throw fail('FETCH_FAILED');
        let next; try { next = validateTargetUrl(new URL(location, current).href); } catch (e) { throw e.code ? e : fail('INVALID_URL'); }
        redirects.push(safeUrl(current)); current = next; continue;
      }
      if (result.statusCode < 200 || result.statusCode >= 300) throw fail('HTTP_STATUS');
      if (result.body.length > maxBytes) throw fail('TOO_LARGE');
      return { finalUrl: current.href, redirects, contentType: String(headers['content-type'] || '').split(';')[0].trim().toLowerCase(), body: result.body, responseBytes: result.responseBytes ?? result.body.length };
    }
  };
}
function safeUrl(url) { const u = new URL(url); u.username = ''; u.password = ''; u.search = ''; u.hash = ''; return u.href; }
function decodeEntities(s) { return s.replace(/&(?:amp|lt|gt|quot|apos|nbsp);|&#(?:\d+|x[\da-f]+);/gi, entity => { const map = { '&amp;':'&','&lt;':'<','&gt;':'>','&quot;':'"','&apos;':"'",'&nbsp;':' ' }; if (map[entity.toLowerCase()] !== undefined) return map[entity.toLowerCase()]; const n = entity[2]?.toLowerCase() === 'x' ? parseInt(entity.slice(3,-1),16) : parseInt(entity.slice(2,-1),10); return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ' '; }); }
export function extractDocument(body, contentType, maxChars = 60_000) {
  if (!['text/html','application/xhtml+xml','text/plain'].includes(contentType)) throw fail('UNSUPPORTED_CONTENT_TYPE');
  let source = Buffer.isBuffer(body) ? body.toString('utf8') : String(body ?? ''); let title = '';
  if (contentType !== 'text/plain') {
    title = decodeEntities((source.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1] || '').replace(/<[^>]*>/g,' ')).replace(/\s+/g,' ').trim().slice(0,300);
    source = source.replace(/<title\b[^>]*>[\s\S]*?<\/title\s*>/gi, ' ');
    source = source.replace(/<!--[\s\S]*?-->/g,' ').replace(/<(script|style|noscript|template|svg|iframe|canvas|object|nav|footer|header|form)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,' ').replace(/<(script|style|noscript|template|svg|iframe|canvas|object|nav|footer|header|form)\b[^>]*\/?>/gi,' ').replace(/<[^>]*>/g,' ');
  }
  const full = decodeEntities(source).replace(/\s+/gu,' ').trim(); const text = full.slice(0, Math.max(0,maxChars));
  const complete = text.length === full.length;
  return { title, text, extraction: { complete, analyzedChars: text.length, sourceChars: full.length, omittedChars: full.length - text.length, reason: complete ? null : 'character_limit' } };
}

function parseAttributes(tag) {
  const attrs = {};
  const source = tag.replace(/^<\w+/, '').replace(/\/?\s*>$/, '');
  const pattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let match;
  while ((match = pattern.exec(source))) attrs[match[1].toLowerCase()] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? '');
  return attrs;
}
function safeReference(value, base) {
  try {
    const url = new URL(value, base);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    url.search = ''; url.hash = '';
    return url;
  } catch { return null; }
}
function knownScriptClass(host) {
  const rules = [
    [/^(?:www\.)?googletagmanager\.com$|^(?:www\.)?google-analytics\.com$/, 'analytics'],
    [/^connect\.facebook\.net$|^www\.facebook\.com$/, 'advertising/social'],
    [/^(?:static|script)\.hotjar\.com$/, 'analytics/session replay'],
    [/^(?:cdn\.)?segment\.com$/, 'analytics'],
    [/^(?:cdn\.)?mixpanel\.com$/, 'analytics'],
  ];
  return rules.find(([pattern]) => pattern.test(host))?.[1] ?? 'unclassified third-party script';
}

/** Inspects references in static markup only. It never executes scripts or submits forms. */
export function inspectPageSurface(html, pageUrl) {
  const base = new URL(pageUrl);
  const markup = String(html ?? '').slice(0, 1_500_000);
  const scripts = []; const embeds = []; const policyLinks = [];
  const externalScripts = new Set(); const externalEmbeds = new Set();
  const linkTags = markup.match(/<(?:script|iframe|frame|embed|object|img|source|video|audio)\b[^>]*>/gi) || [];
  for (const tag of linkTags) {
    const kind = /^<(\w+)/.exec(tag)?.[1]?.toLowerCase();
    const attrs = parseAttributes(tag);
    const raw = kind === 'script' ? attrs.src : (attrs.src || attrs.data);
    if (!raw || (kind !== 'script' && !['iframe','frame','embed','object'].includes(kind))) continue;
    const url = safeReference(raw, base.href);
    if (!url || url.origin === base.origin) continue;
    const host = url.hostname.toLowerCase();
    if (kind === 'script') externalScripts.add(host);
    else externalEmbeds.add(host);
  }
  for (const host of [...externalScripts].slice(0, 25)) scripts.push({ host, classification: knownScriptClass(host) });
  for (const host of [...externalEmbeds].slice(0, 25)) embeds.push({ host });
  const forms = markup.match(/<form\b[^>]*>[\s\S]*?<\/form\s*>/gi) || [];
  const fieldKinds = new Set(); const externalActionHosts = new Set();
  for (const form of forms.slice(0, 20)) {
    const open = /^<form\b[^>]*>/i.exec(form)?.[0] || '<form>';
    const attrs = parseAttributes(open); const action = safeReference(attrs.action || base.href, base.href);
    if (action && action.origin !== base.origin) externalActionHosts.add(action.hostname.toLowerCase());
    for (const input of form.matchAll(/<(?:input|select|textarea)\b[^>]*>/gi)) {
      const field = parseAttributes(input[0]); const type = (field.type || '').toLowerCase();
      if (type === 'email') fieldKinds.add('email');
      else if (type === 'tel') fieldKinds.add('phone');
      else if (type === 'password') fieldKinds.add('password');
      else if (/card|payment|cvv/.test(`${field.name || ''} ${field.id || ''}`.toLowerCase())) fieldKinds.add('payment');
      else if (/name|birth|address|identity/.test(`${field.name || ''} ${field.id || ''}`.toLowerCase())) fieldKinds.add('identity');
      else fieldKinds.add('other');
    }
  }
  for (const anchor of markup.matchAll(/<a\b[^>]*>[\s\S]*?<\/a\s*>/gi)) {
    if (policyLinks.length >= 20) break;
    const attrs = parseAttributes(/^<a\b[^>]*>/i.exec(anchor[0])?.[0] || '<a>');
    const label = decodeEntities(anchor[0].replace(/^<a\b[^>]*>|<\/a\s*>$/gi, '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, 100);
    if (!/privacy|terms|cookie|data.?policy|legal/i.test(`${attrs.href || ''} ${label}`)) continue;
    const url = safeReference(attrs.href || '', base.href);
    if (!url || url.origin !== base.origin) continue;
    const href = safeUrl(url);
    if (!policyLinks.some((item) => item.href === href)) policyLinks.push({ href, label: label || 'Policy link' });
  }
  return {
    coverage: 'static-html-only',
    thirdPartyScripts: scripts,
    embeds,
    forms: { count: forms.length, sampled: Math.min(forms.length, 20), externalActions: externalActionHosts.size, externalActionHosts: [...externalActionHosts].slice(0, 20), fieldKinds: [...fieldKinds].sort() },
    policyLinks,
    limitations: ['Does not execute scripts or submit forms.', 'Cannot observe cookies, browser storage, or runtime network requests.'],
  };
}

export async function scanUrl(input, { fetchPage = createSafeFetcher(), now = () => new Date(), maxChars = 60_000 } = {}) {
  const requested = validateTargetUrl(String(input)); const page = await fetchPage(requested.href);
  const extracted = extractDocument(page.body, page.contentType, maxChars);
  const finalUrl = safeUrl(new URL(page.finalUrl || requested.href));
  if (!evaluateDocument(extracted.text, finalUrl, extracted.title).ok) throw fail('NOT_POLICY');
  const analysis = analyzeLocally(extracted.text, { url: finalUrl, title: extracted.title, extraction: extracted.extraction });
  // Evidence remains auditable by exact offsets and source hash while quotes and
  // duplicated prose are omitted from the stateless network response.
  for (const value of Object.values(analysis.categories || {})) {
    value.detail = '';
    value.evidence = (value.evidence || []).map(({ quote, start, end, sourceHash, quality }) => ({ quote, start, end, sourceHash, quality }));
  }
  for (const clause of analysis.clauses || []) {
    clause.evidence = (clause.evidence || []).map(({ quote, start, end, sourceHash, quality }) => ({ quote, start, end, sourceHash, quality }));
  }
  analysis.summary = 'Local heuristic analysis of the fetched document.';
  analysis.careAbout = [];
  analysis.keyPoints = [];
  analysis.redFlags = [];
  analysis.retention = { duration: null, deletionConditions: null };
  return {
    requestedUrl: safeUrl(requested), finalUrl, redirects: page.redirects || [], fetchedAt: now().toISOString(),
    contentType: page.contentType, title: extracted.title, extraction: extracted.extraction,
    network: { redirectCount: (page.redirects || []).length, responseBytes: page.responseBytes ?? (Buffer.isBuffer(page.body) ? page.body.length : Buffer.byteLength(String(page.body ?? ''))) },
    analysis, observations: { browserSignals: 'unavailable-server-side', trackerInventoryComplete: false, staticPage: inspectPageSurface(page.body, finalUrl), unknown: ['Browser request and cookie signals are not observable by this server'] },
  };
}

export function createScannerServer({ allowedOrigins = [], maxBodyBytes = 16_384, maxConcurrent = 4, maxPerHost = 2, rateLimit = 20, windowMs = 60_000, scan = url => scanUrl(url) } = {}) {
  const allowed = new Set(allowedOrigins); let active = 0; const activeHosts = new Map(); const requests = new Map();
  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    if (origin && !allowed.has(origin)) { res.writeHead(403, { 'content-type':'application/json; charset=utf-8', vary:'Origin' }).end(JSON.stringify({ok:false,error:{code:'ORIGIN_DENIED',message:'Origin is not allowed'}})); return; }
    if (origin) { res.setHeader('access-control-allow-origin', origin); res.setHeader('vary','Origin'); res.setHeader('access-control-allow-methods','POST, OPTIONS'); res.setHeader('access-control-allow-headers','content-type'); }
    if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
    if (req.method !== 'POST' || req.url !== '/api/scan') { res.writeHead(404, { 'content-type':'application/json; charset=utf-8' }).end(JSON.stringify({ok:false,error:{code:'NOT_FOUND',message:'Not found'}})); return; }
    const ip = req.socket.remoteAddress || 'unknown'; const now = Date.now(); const entries = (requests.get(ip) || []).filter(t => now - t < windowMs);
    if (!requests.has(ip) && requests.size >= 1024) {
      for (const [key, timestamps] of requests) { if (!timestamps.some(t => now - t < windowMs)) requests.delete(key); }
      if (requests.size >= 1024) requests.delete(requests.keys().next().value);
    }
    if (entries.length >= rateLimit) { res.writeHead(429, { 'content-type':'application/json; charset=utf-8' }).end(JSON.stringify({ok:false,error:{code:'RATE_LIMITED',message:'Too many scans'}})); return; }
    entries.push(now); requests.set(ip, entries);
    if (active >= maxConcurrent) { res.writeHead(503, { 'content-type':'application/json; charset=utf-8', 'retry-after':'2' }).end(JSON.stringify({ok:false,error:{code:'BUSY',message:'Scanner is busy'}})); return; }
    let bytes = 0; const chunks = [];
    try {
      for await (const chunk of req) { bytes += chunk.length; if (bytes > maxBodyBytes) { res.writeHead(413, {'content-type':'application/json; charset=utf-8'}).end(JSON.stringify({ok:false,error:{code:'BODY_TOO_LARGE',message:'Request is too large'}})); return; } chunks.push(chunk); }
      if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) throw fail('INVALID_URL');
      let body; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw fail('INVALID_URL'); }
      const url = validateTargetUrl(body?.url); const host = url.hostname.toLowerCase();
      if (activeHosts.get(host) >= maxPerHost) { res.writeHead(503, {'content-type':'application/json; charset=utf-8','retry-after':'2'}).end(JSON.stringify({ok:false,error:{code:'HOST_BUSY',message:'Target host is being scanned'}})); return; }
      active += 1; activeHosts.set(host, (activeHosts.get(host) || 0) + 1);
      let result; try { result = await scan(url.href); } finally { active -= 1; const count = activeHosts.get(host) - 1; if (count) activeHosts.set(host,count); else activeHosts.delete(host); }
      res.writeHead(200, {'content-type':'application/json; charset=utf-8','cache-control':'no-store'}).end(JSON.stringify({ok:true,scan:result}));
    } catch (error) {
      if (res.headersSent) return;
      const code = SAFE_ERRORS[error?.code] ? error.code : 'FETCH_FAILED';
      const [message,defaultStatus] = SAFE_ERRORS[code];
      const status = code === 'BLOCKED_ADDRESS' ? 502 : defaultStatus;
      res.writeHead(status, {'content-type':'application/json; charset=utf-8','cache-control':'no-store'}).end(JSON.stringify({ok:false,error:{code,message}}));
    }
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.maxRequestsPerSocket = 100;
  return { server, listen: (port = 8787, host = '127.0.0.1') => new Promise((resolve,reject) => { server.once('error',reject); server.listen(port,host,() => { server.off('error',reject); resolve(server.address()); }); }) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const origins = String(process.env.SCANNER_ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  const app = createScannerServer({ allowedOrigins: origins });
  app.listen(Number(process.env.SCANNER_PORT || 8787), process.env.SCANNER_HOST || '127.0.0.1').then(address => process.stdout.write(`TermsGuard scanner listening on ${address.address}:${address.port}\n`));
}
