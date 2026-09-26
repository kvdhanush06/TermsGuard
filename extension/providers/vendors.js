/**
 * Concrete AI providers.
 *
 * Each file implements the AIProvider contract from ./base.js. All three are
 * OpenAI-compatible wire formats, which keeps the code small while still
 * allowing genuinely different vendors to be added later.
 */

import { AIProvider, ProviderError, PROVIDER_ERRORS } from './base.js';

/** Groq — OpenAI-compatible chat completions. */
export class GroqProvider extends AIProvider {
  static get id() { return 'groq'; }
  static get label() { return 'Groq'; }
  static get defaultModel() { return 'openai/gpt-oss-120b'; }
  static get defaultEndpoint() { return 'https://api.groq.com/openai/v1/chat/completions'; }

  buildHeaders() {
    return { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` };
  }

  buildRequest(request) {
    return {
      model: this.model,
      messages: [
        { role: 'system', content: request.system },
        { role: 'user', content: request.user },
      ],
      temperature: request.temperature ?? 0.2,
      max_tokens: request.maxTokens ?? 3000,
      top_p: 1,
      stream: false,
      response_format: { type: 'json_object' },
    };
  }

  parseResponse(payload) {
    return payload?.choices?.[0]?.message?.content ?? '';
  }
}

/** OpenAI — OpenAI-compatible chat completions. */
export class OpenAIProvider extends AIProvider {
  static get id() { return 'openai'; }
  static get label() { return 'OpenAI'; }
  static get defaultModel() { return 'gpt-4o-mini'; }
  static get defaultEndpoint() { return 'https://api.openai.com/v1/chat/completions'; }

  buildHeaders() {
    return { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` };
  }

  buildRequest(request) {
    return {
      model: this.model,
      messages: [
        { role: 'system', content: request.system },
        { role: 'user', content: request.user },
      ],
      temperature: request.temperature ?? 0.2,
      max_tokens: request.maxTokens ?? 3000,
      response_format: { type: 'json_object' },
      stream: false,
    };
  }

  parseResponse(payload) {
    return payload?.choices?.[0]?.message?.content ?? '';
  }
}

/** Google Gemini — uses a different wire format, proving the abstraction holds. */
export class GeminiProvider extends AIProvider {
  static get id() { return 'gemini'; }
  static get label() { return 'Google Gemini'; }
  static get defaultModel() { return 'gemini-1.5-flash'; }
  static get defaultEndpoint() { return 'https://generativelanguage.googleapis.com/v1beta/models'; }

  buildHeaders() {
    return { 'Content-Type': 'application/json', 'x-goog-api-key': this.apiKey };
  }

  buildRequest(request) {
    return {
      systemInstruction: { parts: [{ text: request.system }] },
      contents: [{ role: 'user', parts: [{ text: request.user }] }],
      generationConfig: {
        temperature: request.temperature ?? 0.2,
        maxOutputTokens: request.maxTokens ?? 3000,
        responseMimeType: 'application/json',
      },
    };
  }

  parseResponse(payload) {
    return payload?.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
  }
}

/**
 * Ollama — a local model on localhost. This is the strongest privacy option:
 * the document never leaves the machine, and no API key exists at all.
 */
export class OllamaProvider extends AIProvider {
  static get id() { return 'ollama'; }
  static get label() { return 'Ollama (local)'; }
  static get requiresKey() { return false; }
  static get defaultModel() { return 'llama3.1'; }
  static get defaultEndpoint() { return 'http://localhost:11434/api/chat'; }
  static get defaultTimeoutMs() { return 120000; }

  isConfigured() { return true; }

  buildHeaders() {
    return { 'Content-Type': 'application/json' };
  }

  buildRequest(request) {
    return {
      model: this.model,
      messages: [
        { role: 'system', content: request.system },
        { role: 'user', content: request.user },
      ],
      stream: false,
      format: 'json',
      options: { temperature: request.temperature ?? 0.2, num_predict: request.maxTokens ?? 3000 },
    };
  }

  parseResponse(payload) {
    return payload?.message?.content ?? '';
  }
}

/** Validates that a provider response is usable before it reaches the schema. */
export function assertUsableText(provider, text) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new ProviderError(
      PROVIDER_ERRORS.BAD_RESPONSE,
      `${provider.label} returned an empty response.`,
    );
  }
  return text;
}
