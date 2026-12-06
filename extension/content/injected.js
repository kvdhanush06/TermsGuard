/*
 * Self-contained active-tab entry point. This classic script is injected only
 * after the user presses “Analyse this page now”; it has no load-time reads or
 * network/storage effects. Keep URL and body detection aligned with
 * content/extract.js.
 */
(() => {
  const API_VERSION = 2;
  if (globalThis.__termsGuard?.version === API_VERSION) return;

  const MAX_TEXT_CHARS = 60000;
  const NOISE_SELECTOR = 'script, style, noscript, iframe, nav, footer, header, form, button, svg, canvas, [aria-hidden="true"]';
  const LEGAL_SIGNALS = [
    /\bprivacy polic(?:y|ies)\b/i,
    /\bterms (?:of|and) (?:service|use)\b/i,
    /\bcookie polic(?:y|notice)\b/i,
    /\bend[- ]user license agreement\b|\bEULA\b/i,
    /\bmaster (?:services? )?agreement\b/i,
    /\buser agreement\b/i,
    /\bdata (?:processing|protection) (?:policy|notice)\b/i,
    /\bsub[- ]?processor list\b/i,
    /\brefund(?:s)? polic(?:y|ies)\b/i,
    /\bacceptable use polic(?:y|ies)\b/i,
  ];
  const POLICY_SUBSTANCE_SIGNALS = [
    /\b(?:we|our (?:company|service)|the service)\s+(?:collect|process|use|share|retain|disclose|delete)\b/i,
    /\b(?:policy|notice|terms)\s+(?:explains|describes|sets out|govern|covers)\s+(?:the\s+)?(?:collection|use|processing|sharing|retention|rights|terms)\b/i,
    /\bpersonal (?:data|information)\b/i,
    /\b(?:govern|governs|governing)\s+(?:your\s+)?(?:use|access|relationship)\b/i,
    /\b(?:you agree|rights and obligations|limitation of liability|arbitration|terminate your account)\b/i,
    /\b(?:cookies?|tracking technologies)\s+(?:we|may|are|and)\b/i,
  ];
  const URL_SIGNAL = /\/(privacy|terms|tos|legal|cookie|eula|policy|policies|agreement|agreements|licence|license|refund|sub-?processors?)(\/|$|[?#.-])/i;
  const TITLE_WINDOW_CHARS = 1200;
  const MIN_DOCUMENT_CHARS = 500;
  const MIN_TEXT_SIGNAL_CHARS = 1200;
  const STYLE_ID = 'termsguard-active-style';
  const BANNER_ID = 'termsguard-active-banner';

  function extractText() {
    const source = document.querySelector('main, article, [role="main"]') || document.body;
    if (!source) return '';
    const clone = source.cloneNode(true);
    for (const node of clone.querySelectorAll(NOISE_SELECTOR)) node.remove();
    return String(clone.textContent ?? clone.innerText ?? '');
  }

  function isLegalDocument(text, url, title) {
    const body = String(text ?? '').trim();
    if (!/^https?:/i.test(String(url ?? ''))) return false;
    if (body.length < MIN_DOCUMENT_CHARS) return false;
    const opening = body.slice(0, TITLE_WINDOW_CHARS);
    const identifiesDocument = LEGAL_SIGNALS.some((pattern) => pattern.test(`${String(title ?? '').slice(0, 500)} ${opening}`));
    const hasSubstance = POLICY_SUBSTANCE_SIGNALS.some((pattern) => pattern.test(opening));
    const urlSignal = URL_SIGNAL.test(url);
    return identifiesDocument && hasSubstance && (urlSignal || body.length >= MIN_TEXT_SIGNAL_CHARS);
  }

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

  function collectEvidence(analysis) {
    const output = [];
    const seen = new Set();
    const add = (text, severity) => {
      const quote = typeof text === 'string' ? text.trim() : (typeof text?.quote === 'string' ? text.quote.trim() : '');
      if (quote.length < 25 || seen.has(quote.toLowerCase()) || output.length >= 24) return;
      seen.add(quote.toLowerCase());
      output.push({ quote, severity: severity || 'Low' });
    };
    for (const clause of analysis?.clauses ?? []) {
      for (const quote of clause.evidence ?? []) add(quote, clause.severity);
    }
    for (const bucket of Object.values(analysis?.categories ?? {})) {
      if (!bucket?.present) continue;
      for (const quote of bucket.evidence ?? []) add(quote, bucket.severity);
    }
    return output;
  }

  function addStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      .termsguard-active-mark{border-radius:3px;padding:1px 2px;box-decoration-break:clone}
      .termsguard-active-mark[data-severity="High"]{background:#fde2e1;box-shadow:inset 0 -2px #dc2626;color:inherit}
      .termsguard-active-mark[data-severity="Medium"]{background:#fdf1cf;box-shadow:inset 0 -2px #d97706;color:inherit}
      .termsguard-active-mark[data-severity="Low"]{background:#dbeafe;box-shadow:inset 0 -2px #3b82f6;color:inherit}
      #${BANNER_ID}{position:fixed;inset:auto 16px 16px;z-index:2147483647;display:flex;gap:12px;align-items:center;max-width:520px;margin:auto;padding:12px 14px;border:1px solid #94a3b8;border-radius:10px;background:#fff;color:#0f172a;font:14px/1.45 system-ui,sans-serif;box-shadow:0 10px 30px #0f172a30}
      #${BANNER_ID} .tg-message{flex:1}
      #${BANNER_ID} button{padding:4px 8px}
      @media(prefers-reduced-motion:reduce){#${BANNER_ID}{scroll-behavior:auto}}
    `;
    (document.head || document.documentElement).append(style);
  }

  function clearAnnotations() {
    document.getElementById(BANNER_ID)?.remove();
    for (const mark of document.querySelectorAll('mark.termsguard-active-mark')) {
      const parent = mark.parentNode;
      if (!parent) continue;
      parent.replaceChild(document.createTextNode(mark.textContent ?? ''), mark);
      parent.normalize?.();
    }
  }

  function highlightEvidence(analysis) {
    const root = document.querySelector('main, article, [role="main"]') || document.body;
    if (!root || !document.createTreeWalker) return 0;
    addStyles();
    const nodes = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue?.trim()) return NodeFilter.FILTER_REJECT;
        if (node.parentElement?.closest('script,style,noscript,textarea,input,button,select,[contenteditable="true"],mark.termsguard-active-mark')) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    while (walker.nextNode()) nodes.push(walker.currentNode);
    let marks = 0;
    for (const evidence of collectEvidence(analysis)) {
      if (marks >= 24) break;
      for (const node of nodes) {
        const value = node.nodeValue ?? '';
        const start = value.toLocaleLowerCase().indexOf(evidence.quote.toLocaleLowerCase());
        if (start < 0) continue;
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + evidence.quote.length);
        const mark = document.createElement('mark');
        mark.className = 'termsguard-active-mark';
        mark.dataset.severity = evidence.severity;
        mark.append(range.extractContents());
        range.insertNode(mark);
        marks += 1;
        break;
      }
    }
    return marks;
  }

  function showBanner(analysis, diff) {
    document.getElementById(BANNER_ID)?.remove();
    const banner = document.createElement('div');
    banner.id = BANNER_ID;
    banner.setAttribute('role', 'status');
    const message = document.createElement('span');
    message.className = 'tg-message';
    message.textContent = diff?.changed
      ? `This policy changed: ${diff.totalChanges} update${diff.totalChanges === 1 ? '' : 's'} since your last analysis.`
      : String(analysis?.careAbout?.[0]?.title || analysis?.summary || 'Analysis complete').slice(0, 180);
    const close = document.createElement('button');
    close.type = 'button';
    close.setAttribute('aria-label', 'Dismiss TermsGuard notice');
    close.textContent = 'Dismiss';
    close.addEventListener('click', () => banner.remove());
    banner.append(message, close);
    document.body?.append(banner);
  }

  async function analyzeCurrentPage(options = {}) {
    const url = window.location.href;
    const sourceText = extractText();
    const text = sourceText.replace(/\s+/g, ' ').trim();
    if (!isLegalDocument(text, url, document.title)) return { ok: false, skipped: 'no-legal-signal' };
    const canonicalHref = document.querySelector('link[rel~="canonical"]')?.href;
    let canonicalUrl = null;
    if (canonicalHref) {
      try {
        const candidate = new URL(canonicalHref, url);
        if (['http:', 'https:'].includes(candidate.protocol)) {
          candidate.username = '';
          candidate.password = '';
          candidate.search = '';
          candidate.hash = '';
          canonicalUrl = candidate.href;
        }
      } catch {}
    }
    const response = await sendMessage({
      action: 'analyze',
      text,
      url,
      title: String(document.title ?? '').slice(0, 500),
      allowHosted: options.allowHosted === true,
      source: {
        canonicalUrl,
        language: String(document.documentElement?.lang ?? '').slice(0, 35),
        retrievedAt: new Date().toISOString(),
      },
      extraction: {
        complete: sourceText.length <= MAX_TEXT_CHARS,
        analyzedChars: Math.min(text.length, MAX_TEXT_CHARS),
        sourceChars: sourceText.length,
        omittedChars: Math.max(0, text.length - MAX_TEXT_CHARS),
        reason: sourceText.length > MAX_TEXT_CHARS ? 'character-limit' : null,
      },
    });
    if (!response?.ok || !response.analysis) return response ?? { ok: false, error: 'NO_RESPONSE' };

    const settingsResponse = await sendMessage({ action: 'getSettings' });
    if (settingsResponse?.settings?.highlightPage !== false) {
      clearAnnotations();
      highlightEvidence(response.analysis);
      showBanner(response.analysis, response.diff);
    } else {
      clearAnnotations();
    }
    return response;
  }

  globalThis.__termsGuard = Object.freeze({ version: API_VERSION, analyze: analyzeCurrentPage, clear: clearAnnotations });
})();
