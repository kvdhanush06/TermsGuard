/**
 * Feature I — AI provider abstraction.
 *
 * The product is never hard-wired to one vendor. Every backend implements the
 * `AIProvider` contract (id / label / requiresKey / isConfigured / complete)
 * and the registry runs an ordered list with automatic fallback.
 *
 * Adding a provider means: implement this interface, then register it in
 * `providers/index.js`. No other file needs to change.
 */

export const PROVIDER_ERRORS = Object.freeze({
  NOT_CONFIGURED: 'NOT_CONFIGURED',
  NETWORK: 'NETWORK',
  RATE_LIMITED: 'RATE_LIMITED',
  AUTH: 'AUTH',
  BAD_RESPONSE: 'BAD_RESPONSE',
  UNSUPPORTED: 'UNSUPPORTED',
});

/** Thrown by providers so the registry can decide whether to try the next one. */
export class ProviderError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.cause = cause;
  }
}

/** Base class. Subclasses implement `buildRequest()` and `parseResponse()`. */
export class AIProvider {
  /**
   * @param {object} options
   * @param {string} [options.apiKey]
   * @param {string} [options.model]
   * @param {number} [options.timeoutMs]
   */
  constructor(options = {}) {
    if (new.target === AIProvider) {
      throw new TypeError('AIProvider is abstract; use a concrete subclass.');
    }
    this.apiKey = typeof options.apiKey === 'string' ? options.apiKey.trim() : '';
    this.model = options.model || this.defaultModel;
    this.timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : this.defaultTimeoutMs;
    this.endpoint = options.endpoint || this.defaultEndpoint;
  }

  static get id() { throw new Error('id is required'); }
  static get label() { throw new Error('label is required'); }
  static get requiresKey() { return true; }
  static get defaultModel() { return ''; }
  static get defaultEndpoint() { return ''; }
  static get defaultTimeoutMs() { return 45000; }

  get id() { return this.constructor.id; }
  get label() { return this.constructor.label; }
  get requiresKey() { return this.constructor.requiresKey; }
  get defaultModel() { return this.constructor.defaultModel; }
  get defaultEndpoint() { return this.constructor.defaultEndpoint; }
  get defaultTimeoutMs() { return this.constructor.defaultTimeoutMs; }

  /** False when the provider cannot run (missing key / missing capability). */
  isConfigured() {
    return this.requiresKey ? this.apiKey.length > 0 : true;
  }

  /** Maps an HTTP status to a ProviderError code. */
  classifyStatus(status) {
    if (status === 401 || status === 403) return PROVIDER_ERRORS.AUTH;
    if (status === 429) return PROVIDER_ERRORS.RATE_LIMITED;
    if (status >= 500) return PROVIDER_ERRORS.NETWORK;
    if (status >= 400) return PROVIDER_ERRORS.BAD_RESPONSE;
    return PROVIDER_ERRORS.BAD_RESPONSE;
  }

  /**
   * @param {{system: string, user: string, maxTokens?: number, temperature?: number, json?: boolean}} request
   * @returns {Promise<string>} raw model text
   */
  async complete(request) {
    if (!this.isConfigured()) {
      throw new ProviderError(
        PROVIDER_ERRORS.NOT_CONFIGURED,
        `${this.label} is not configured. Add an API key in extension options.`,
      );
    }

    const body = this.buildRequest(request);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    let response;
    try {
      response = await fetch(this.endpoint, {
        method: 'POST',
        headers: this.buildHeaders(),
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      const aborted = error?.name === 'AbortError';
      throw new ProviderError(
        PROVIDER_ERRORS.NETWORK,
        aborted
          ? `${this.label} timed out after ${this.timeoutMs}ms.`
          : `${this.label} could not be reached. Check your connection.`,
        error,
      );
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const code = this.classifyStatus(response.status);
      throw new ProviderError(
        code,
        `${this.label} returned HTTP ${response.status}.`,
      );
    }

    const payload = await response.json().catch((error) => {
      throw new ProviderError(PROVIDER_ERRORS.BAD_RESPONSE, `${this.label} returned malformed JSON.`, error);
    });

    return this.parseResponse(payload);
  }

  // eslint-disable-next-line no-unused-vars
  buildHeaders() {
    return { 'Content-Type': 'application/json' };
  }

  // eslint-disable-next-line no-unused-vars
  buildRequest(request) {
    throw new Error('buildRequest must be implemented.');
  }

  // eslint-disable-next-line no-unused-vars
  parseResponse(payload) {
    throw new Error('parseResponse must be implemented.');
  }
}
