/**
 * Provider registry with ordered fallback.
 *
 * The user's configured provider order is authoritative. If the preferred
 * provider fails for any reason — missing key, network, rate limit, bad
 * response — the next configured provider is tried automatically, and the
 * attempt log is attached to the result so the UI can show *why* a fallback
 * provider was used.
 *
 * When `localOnly` is set, no network call is attempted at all and the local
 * heuristic engine is used instead.
 */

import { GroqProvider, OpenAIProvider, GeminiProvider, OllamaProvider, assertUsableText } from './vendors.js';
import { ProviderError } from './base.js';
import { analyzeLocally } from '../core/local-analyzer.js';
import { normalizeAnalysis, isValidAnalysis } from '../core/schema.js';
import { extractJsonObject } from '../core/util.js';
import { buildAnalysisRequest } from './prompt.js';

export const PROVIDER_CLASSES = Object.freeze({
  groq: GroqProvider,
  openai: OpenAIProvider,
  gemini: GeminiProvider,
  ollama: OllamaProvider,
});

export const PROVIDER_CATALOG = Object.freeze([
  {
    id: 'groq',
    label: 'Groq',
    requiresKey: true,
    hosted: true,
    keyHint: 'Starts with gsk_',
    help: 'The extracted policy text and document context are sent to Groq when you analyze with this provider.',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    requiresKey: true,
    hosted: true,
    keyHint: 'Starts with sk-',
    help: 'The extracted policy text and document context are sent to OpenAI when you analyze with this provider.',
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    requiresKey: true,
    hosted: true,
    keyHint: 'Google AI Studio key',
    help: 'The extracted policy text and document context are sent to Google when you analyze with this provider.',
  },
  {
    id: 'ollama',
    label: 'Ollama (local)',
    requiresKey: false,
    hosted: false,
    keyHint: '',
    help: 'Runs a model on this computer. No data leaves your device.',
  },
]);

export function isKnownProvider(id) {
  return Object.hasOwn(PROVIDER_CLASSES, id);
}

function instantiate(id, config = {}) {
  const ProviderClass = PROVIDER_CLASSES[id];
  if (!ProviderClass) return null;
  return new ProviderClass({
    apiKey: config.apiKey,
    model: config.model,
    timeoutMs: config.timeoutMs,
    endpoint: config.endpoint,
  });
}

/**
 * @param {object} settings
 * @param {string[]} settings.providerOrder  ordered provider ids to try
 * @param {Record<string,string>} settings.apiKeys
 * @param {Record<string,string>} settings.models
 * @param {boolean} settings.localOnly
 */
export function resolveProviders(settings = {}) {
  const { providerOrder = ['groq'], apiKeys = {}, models = {} } = settings;
  const resolved = [];
  for (const id of providerOrder) {
    if (!isKnownProvider(id)) continue;
    const instance = instantiate(id, { apiKey: apiKeys[id], model: models[id] });
    if (instance && instance.isConfigured()) resolved.push(instance);
  }
  return resolved;
}

/**
 * Runs `request` against the configured providers until one succeeds.
 *
 * @returns {Promise<{text: string|null, provider: string|null, attempts: object[], fallbackUsed: boolean, error: string|null}>}
 */
export async function completeWithFallback(settings, request) {
  const attempts = [];
  const providers = resolveProviders(settings);

  if (providers.length === 0) {
    return {
      text: null,
      provider: null,
      attempts,
      fallbackUsed: false,
      error: 'NO_PROVIDER_CONFIGURED',
    };
  }

  for (const provider of providers) {
    try {
      const text = assertUsableText(provider, await provider.complete(request));
      attempts.push({ provider: provider.id, label: provider.label, ok: true, model: provider.model });
      return {
        text,
        provider: provider.id,
        providerLabel: provider.label,
        model: provider.model,
        attempts,
        fallbackUsed: attempts.filter((a) => a.ok).length > 1 || attempts.some((a) => !a.ok),
        error: null,
      };
    } catch (error) {
      const code = error instanceof ProviderError ? error.code : 'UNKNOWN';
      attempts.push({
        provider: provider.id,
        label: provider.label,
        ok: false,
        code,
        message: error?.message ?? String(error),
      });
    }
  }

  return {
    text: null,
    provider: null,
    attempts,
    fallbackUsed: true,
    error: 'ALL_PROVIDERS_FAILED',
  };
}

/**
 * Full analysis pipeline: try AI providers in order, and fall back to the
 * local engine so the user always receives a result.
 */
export async function runAnalysis({ text, context = {}, settings = {} }) {
  const request = buildAnalysisRequest(text, context);

  if (settings.localOnly) {
    return finalizeLocal(text, context, [{ provider: 'local', label: 'Local engine', ok: true }]);
  }

  const outcome = await completeWithFallback(settings, request);

  if (outcome.text) {
    const parsed = extractJsonObject(outcome.text);
    if (parsed && typeof parsed === 'object') {
      const analysis = normalizeAnalysis(parsed, {
        ...context,
        text,
        provider: outcome.provider,
        providerLabel: outcome.providerLabel,
        engine: 'ai',
      });
      if (isValidAnalysis(analysis)) {
        return { ...analysis, meta: { ...analysis.meta, providerAttempts: outcome.attempts } };
      }
    }
    // Provider answered but with unusable JSON: record it and fall through.
    outcome.attempts.push({ provider: outcome.provider, ok: false, code: 'BAD_JSON' });
  }

  return finalizeLocal(text, context, outcome.attempts, outcome.error);
}

function finalizeLocal(text, context, attempts, error = null) {
  const analysis = analyzeLocally(text, context);
  return {
    ...analysis,
    meta: {
      ...analysis.meta,
      providerAttempts: attempts,
      fallbackReason: error,
    },
  };
}
