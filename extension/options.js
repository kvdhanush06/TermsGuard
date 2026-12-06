/**
 * TermsGuard options page.
 *
 * Configures the provider chain and the privacy controls. Every change is saved
 * immediately; there is no save button, because an unsaved privacy setting is a
 * privacy setting that is off.
 */

import { PROVIDER_CATALOG, isKnownProvider } from './providers/index.js';
import { escapeHtml } from './core/util.js';
import { DEFAULT_SETTINGS, sanitizeSettings } from './core/storage.js';

const THEME_KEY = 'prefs';

const getElementById = (id) => document.getElementById(id);

const storageGet = (keys) => new Promise((resolve, reject) => {
  try {
    chrome.storage.local.get(keys, (items) => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(`Browser storage read failed: ${error.message}`));
      else resolve(items ?? {});
    });
  } catch (error) {
    reject(error);
  }
});

const storageSet = (items) => new Promise((resolve, reject) => {
  try {
    chrome.storage.local.set(items, () => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(`Browser storage write failed: ${error.message}`));
      else resolve();
    });
  } catch (error) {
    reject(error);
  }
});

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

let settings = null;
/** API keys live only in this variable, never in the rendered HTML. */
let apiKeys = {};

function setStatus(message, kind = '') {
  const node = getElementById('status');
  node.textContent = message;
  node.className = `status ${kind}`.trim();
}

async function loadSettings() {
  const response = await sendMessage({ action: 'getSettings' });
  const stored = await storageGet('settings');
  if (stored.settings && typeof stored.settings === 'object') {
    settings = sanitizeSettings(stored.settings);
    apiKeys = { ...settings.apiKeys };
    return;
  }
  if (response?.ok) {
    settings = { ...DEFAULT_SETTINGS, ...response.settings, apiKeys: {} };
    apiKeys = {};
    return;
  }
  throw new Error(response?.error || 'Saved settings are unavailable.');
}

async function persist(patch) {
  const nextSettings = { ...settings, ...patch, apiKeys: { ...apiKeys } };
  const response = await sendMessage({ action: 'saveSettings', settings: nextSettings });
  if (response?.ok) {
    settings = response.settings;
    return true;
  }
  try {
    await storageSet({ settings: nextSettings });
    settings = nextSettings;
    return true;
  } catch (error) {
    setStatus(`Could not save settings: ${error.message}`, 'error');
    return false;
  }
}

/** Providers in the user's chosen order, followed by any not yet added. */
function orderedProviders() {
  const order = (settings.providerOrder ?? []).filter(isKnownProvider);
  for (const entry of PROVIDER_CATALOG) {
    if (!order.includes(entry.id)) order.push(entry.id);
  }
  return order;
}

function renderProviders() {
  const list = getElementById('provider-list');
  list.innerHTML = '';

  orderedProviders().forEach((id, index, all) => {
    const meta = PROVIDER_CATALOG.find((entry) => entry.id === id);
    if (!meta) return;

    const item = document.createElement('li');
    item.className = 'provider';
    item.draggable = true;
    item.dataset.id = id;
    item.innerHTML = `
      <div class="provider-head">
        <span class="provider-name">${escapeHtml(meta.label)}</span>
        <span class="badge ${meta.hosted ? 'hosted' : 'local'}">${meta.hosted ? 'Sends data' : 'On device'}</span>
        <span class="provider-actions">
          <button type="button" data-act="up"   aria-label="Move ${escapeHtml(meta.label)} up"   ${index === 0 ? 'disabled' : ''}>&#9650;</button>
          <button type="button" data-act="down" aria-label="Move ${escapeHtml(meta.label)} down" ${index === all.length - 1 ? 'disabled' : ''}>&#9660;</button>
        </span>
      </div>
      <div class="provider-body">
        <p class="hint">${escapeHtml(meta.help)}</p>
        ${meta.hosted ? `
          <label class="field privacy-toggle" for="consent-${escapeHtml(meta.id)}">
            <input type="checkbox" id="consent-${escapeHtml(meta.id)}" data-act="consent"
                   ${settings.providerConsents?.[meta.id]?.version === 1 ? 'checked' : ''}>
            <span><strong>Allow ${escapeHtml(meta.label)} to receive policy text</strong>
              <small>Required before this provider can be used. You can revoke this at any time.</small></span>
          </label>` : ''}
        ${meta.requiresKey ? `
          <div class="provider-row">
            <input type="password" id="key-${escapeHtml(meta.id)}" autocomplete="off"
                   spellcheck="false" placeholder="${escapeHtml(meta.keyHint || 'API key')}"
                   aria-label="${escapeHtml(meta.label)} API key">
            <button type="button" data-act="clear">Remove</button>
          </div>` : ''}
        <div class="provider-row">
          <input type="text" id="model-${escapeHtml(meta.id)}" autocomplete="off"
                 placeholder="Model (optional)" aria-label="${escapeHtml(meta.label)} model"
                 value="${escapeHtml(settings.models?.[meta.id] ?? '')}">
        </div>
      </div>`;

    list.appendChild(item);
  });

  syncKeyInputs();
}

/** Restores the in-memory keys into the password fields. */
function syncKeyInputs() {
  for (const entry of PROVIDER_CATALOG) {
    if (!entry.requiresKey) continue;
    const input = getElementById(`key-${entry.id}`);
    if (!input) continue;
    input.value = '';
    input.placeholder = apiKeys[entry.id] ? 'Saved locally; enter a new key to replace' : entry.keyHint;
  }
}

async function moveProvider(id, delta) {
  const order = orderedProviders();
  const index = order.indexOf(id);
  const next = index + delta;
  if (index === -1 || next < 0 || next >= order.length) return;
  [order[index], order[next]] = [order[next], order[index]];
  if (!await persist({ providerOrder: order })) return;
  renderProviders();
  setStatus('Provider order saved.', 'ok');
}

async function refreshFootprint() {
  const response = await sendMessage({ action: 'getStorageFootprint' });
  if (!response?.ok) {
    getElementById('footprint').textContent = 'Stored data: unavailable.';
    return;
  }
  const kb = (response.bytes / 1024).toFixed(1);
  const docs = response.documents ?? 0;
  getElementById('footprint').textContent =
    `Stored locally: ${docs} document${docs === 1 ? '' : 's'}, about ${kb} KB across ${response.keys} key${response.keys === 1 ? '' : 's'}. `
    + 'Nothing is sent to a TermsGuard server, because there is no TermsGuard server.';
}

function applyTheme(dark) {
  document.body.classList.toggle('dark', dark);
  getElementById('theme-toggle').innerHTML = dark ? '&#9788;' : '&#9789;';
}

async function init() {
  let stored = {};
  try {
    stored = await storageGet(THEME_KEY);
  } catch (error) {
    setStatus(`Could not read the saved appearance setting: ${error.message}`, 'error');
  }
  const prefersDark = globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
  const dark = typeof stored.prefs?.darkMode === 'boolean' ? stored.prefs.darkMode : prefersDark;
  applyTheme(dark);

  try {
    await loadSettings();
  } catch (error) {
    settings = { ...DEFAULT_SETTINGS };
    setStatus(`Could not load saved settings: ${error.message}. Reload the extension before changing settings.`, 'error');
    return;
  }
  renderProviders();

  getElementById('local-only').checked = Boolean(settings.localOnly);
  getElementById('retention').value = String(settings.retentionDays ?? 90);
  getElementById('highlight-page').checked = settings.highlightPage !== false;
  getElementById('notify-on-change').checked = settings.notifyOnChange !== false;
  getElementById('notify-on-high').checked = settings.notifyOnHighRisk !== false;

  getElementById('version-line').textContent =
    `TermsGuard ${chrome.runtime.getManifest().version} - all analysis is stored in this browser only.`;

  await refreshFootprint();

  getElementById('export-data').addEventListener('click', async () => {
    const response = await sendMessage({ action: 'exportLocalData' });
    if (!response?.ok || !response.data) {
      setStatus('Could not export local data. Try reloading the extension.', 'error');
      return;
    }
    const blob = new Blob([JSON.stringify(response.data, null, 2)], { type: 'application/json' });
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = `termsguard-export-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    URL.revokeObjectURL(objectUrl);
    setStatus('Local data export downloaded. API keys were excluded.', 'ok');
  });

  // --- Provider list interactions ---
  getElementById('provider-list').addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-act]');
    if (!button) return;
    const id = button.closest('.provider').dataset.id;

    if (button.dataset.act === 'up') await moveProvider(id, -1);
    else if (button.dataset.act === 'down') await moveProvider(id, 1);
    else if (button.dataset.act === 'clear') {
      const previousKey = apiKeys[id];
      delete apiKeys[id];
      const input = getElementById(`key-${id}`);
      if (input) input.value = '';
      if (!await persist({ apiKeys: { ...apiKeys } })) {
        if (previousKey) apiKeys[id] = previousKey;
        if (input) input.placeholder = previousKey ? 'Saved locally; enter a new key to replace' : '';
        return;
      }
      if (input) input.placeholder = PROVIDER_CATALOG.find((entry) => entry.id === id)?.keyHint ?? '';
      setStatus('API key removed.', 'ok');
    }
  });

  getElementById('provider-list').addEventListener('change', async (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || input.dataset.act !== 'consent') return;
    const id = input.closest('.provider')?.dataset.id;
    if (!id) return;
    const providerConsents = { ...(settings.providerConsents ?? {}) };
    if (input.checked) providerConsents[id] = { version: 1, grantedAt: Date.now() };
    else delete providerConsents[id];
    if (!await persist({ providerConsents })) {
      input.checked = !input.checked;
      return;
    }
    setStatus(input.checked
      ? `${PROVIDER_CATALOG.find((entry) => entry.id === id)?.label} consent saved.`
      : 'Provider consent revoked. Future analyses stay on device unless another provider is consented.', 'ok');
  });

  // Keys and models are written on blur so a partial value is never stored.
  getElementById('provider-list').addEventListener('blur', async (event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) return;
    const id = target.closest('.provider')?.dataset.id;
    if (!id) return;

    if (target.id === `key-${id}`) {
      const value = target.value.trim();
      if (value && value !== '********') {
        const previousKey = apiKeys[id];
        apiKeys[id] = value;
        if (!await persist({ apiKeys: { ...apiKeys } })) {
          if (previousKey) apiKeys[id] = previousKey;
          else delete apiKeys[id];
          target.value = '';
          target.placeholder = previousKey ? 'Saved locally; enter a new key to replace' : '';
          return;
        }
        target.value = '';
        target.placeholder = 'Saved locally; enter a new key to replace';
        setStatus('API key saved locally.', 'ok');
      }
    } else if (target.id === `model-${id}`) {
      const previousValue = settings.models?.[id] ?? '';
      const value = target.value.trim();
      const models = { ...(settings.models ?? {}) };
      if (value) models[id] = value;
      else delete models[id];
      if (!await persist({ models })) target.value = previousValue;
    }
  }, true);

  // Drag and drop reordering.
  getElementById('provider-list').addEventListener('dragstart', (event) => {
    const item = event.target.closest('.provider');
    if (!item) return;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', item.dataset.id);
    item.classList.add('is-dragging');
  });

  getElementById('provider-list').addEventListener('dragover', (event) => event.preventDefault());

  getElementById('provider-list').addEventListener('drop', async (event) => {
    event.preventDefault();
    const dragged = event.dataTransfer.getData('text/plain');
    const targetItem = event.target.closest('.provider');
    if (!dragged || !targetItem || targetItem.dataset.id === dragged) return;

    const order = orderedProviders().filter((id) => id !== dragged);
    const at = order.indexOf(targetItem.dataset.id);
    order.splice(at, 0, dragged);
    if (!await persist({ providerOrder: order })) return;
    renderProviders();
    setStatus('Provider order saved.', 'ok');
  });

  getElementById('provider-list').addEventListener('dragend', (event) => {
    event.target.closest('.provider')?.classList.remove('is-dragging');
  });

  // --- Privacy controls ---
  getElementById('local-only').addEventListener('change', async (event) => {
    if (!await persist({ localOnly: event.target.checked })) {
      event.target.checked = settings.localOnly;
      return;
    }
    setStatus(event.target.checked
      ? 'Local only mode on. Documents will not be sent to any provider.'
      : 'Local only mode off.', 'ok');
  });

  getElementById('retention').addEventListener('change', async (event) => {
    if (!await persist({ retentionDays: Number(event.target.value) })) {
      event.target.value = String(settings.retentionDays);
      return;
    }
    setStatus('Retention period saved.', 'ok');
  });

  for (const [id, key] of [
    ['highlight-page', 'highlightPage'],
    ['notify-on-change', 'notifyOnChange'],
    ['notify-on-high', 'notifyOnHighRisk'],
  ]) {
    getElementById(id).addEventListener('change', async (event) => {
      if (!await persist({ [key]: event.target.checked })) {
        event.target.checked = settings[key];
      }
    });
  }

  // --- Deletion ---
  getElementById('delete-all').addEventListener('click', async () => {
    if (!globalThis.confirm('Delete all TermsGuard data stored in this browser? This cannot be undone.')) return;
    const response = await sendMessage({ action: 'deleteAllData' });
    if (response?.ok) {
      apiKeys = {};
      setStatus('All TermsGuard data deleted.', 'ok');
      await refreshFootprint();
      renderProviders();
    } else {
      setStatus('Could not delete data. Try reloading the extension.', 'error');
    }
  });

  getElementById('theme-toggle').addEventListener('click', async () => {
    const previousDark = document.body.classList.contains('dark');
    const dark = !previousDark;
    applyTheme(dark);
    try {
      await storageSet({ [THEME_KEY]: { darkMode: dark } });
    } catch (error) {
      applyTheme(previousDark);
      setStatus(`Could not save the appearance setting: ${error.message}`, 'error');
    }
  });
}

void init().catch((error) => setStatus(`Options page failed to initialize: ${error.message}`, 'error'));
