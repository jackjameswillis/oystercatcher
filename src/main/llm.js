// LLM provider helpers (Electron-free): validate/normalize a custom
// OpenAI-compatible endpoint, build request URLs/headers, and probe remote
// models for the settings panel. The bundled local model uses llama-server.
export const LOCAL_MODEL_ALIAS = 'LFM3-1.7B';
export const USER_AGENT = 'Oystercatcher/0.1.0';

export const DEFAULT_MODEL_SETTINGS = {
  provider: 'local', // 'local' | 'custom'
  baseUrl: '',
  model: '',
  apiKey: '',
};

// Known OpenAI-compatible providers. The settings UI uses these to auto-fill
// the endpoint URL (and to decide whether /models can be fetched without a key).
//
// `sampling` holds provider-specific chat-completion defaults (sent as-is in
// the request body). An empty object means "omit sampling fields and let the
// endpoint/model use its own defaults" — important for providers whose models
// reject llama.cpp-style values like temperature=0 or seed.
// `maxTokensField` selects the token-limit parameter name for that provider.
export const PROVIDER_PRESETS = [
  {
    id: 'opencode-go',
    label: 'OpenCode Go',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    publicModels: true,
    sampling: {},
  },
  {
    id: 'opencode-console',
    label: 'OpenCode Console (pay-as-you-go)',
    baseUrl: 'https://opencode.ai/inference/openai/v1',
    publicModels: true,
    sampling: {},
  },
  {
    id: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    sampling: {},
    maxTokensField: 'max_completion_tokens',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    sampling: {},
  },
  {
    id: 'ollama',
    label: 'Ollama (local)',
    baseUrl: 'http://localhost:11434/v1',
    publicModels: true,
    sampling: { temperature: 0, seed: 42 },
  },
  {
    id: 'lmstudio',
    label: 'LM Studio (local)',
    baseUrl: 'http://localhost:1234/v1',
    publicModels: true,
    sampling: { temperature: 0, seed: 42 },
  },
  { id: 'custom', label: 'Custom endpoint…', baseUrl: '', sampling: {} },
];

// Normalize a base URL to the OpenAI SDK convention: keep path, strip trailing
// slashes and a pasted /chat/completions suffix, and append /v1 when no path
// was given (e.g. https://api.openai.com -> https://api.openai.com/v1,
// http://localhost:11434 -> http://localhost:11434/v1).
export function normalizeBaseUrl(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) s = `http://${s}`;
  let u;
  try { u = new URL(s); } catch { return ''; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
  let pathname = u.pathname.replace(/\/+$/, '');
  pathname = pathname.replace(/\/chat\/completions$/i, '');
  if (!pathname) pathname = '/v1';
  u.pathname = pathname;
  u.search = '';
  u.hash = '';
  return u.toString().replace(/\/+$/, '');
}

export function validateBaseUrl(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return { ok: false, error: 'Endpoint URL is required.' };
  const baseUrl = normalizeBaseUrl(s);
  if (!baseUrl) return { ok: false, error: 'Enter a valid http(s) URL.' };
  try {
    const u = new URL(baseUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return { ok: false, error: 'URL must start with http:// or https://.' };
    }
  } catch {
    return { ok: false, error: 'Enter a valid http(s) URL.' };
  }
  return { ok: true, baseUrl };
}

export function chatCompletionsUrl(baseUrl) {
  const base = normalizeBaseUrl(baseUrl);
  return base ? `${base}/chat/completions` : '';
}

export function modelsUrl(baseUrl) {
  const base = normalizeBaseUrl(baseUrl);
  return base ? `${base}/models` : '';
}

export function authHeaders(apiKey) {
  const key = String(apiKey ?? '').trim();
  return key ? { Authorization: `Bearer ${key}` } : {};
}

// Identify the client (OpenCode Go asks for a real user agent rather than a
// generic HTTP library one) and optionally attach a stable conversation id.
export function requestHeaders(apiKey, { sessionId } = {}) {
  const headers = { 'User-Agent': USER_AGENT, ...authHeaders(apiKey) };
  if (sessionId) headers['x-opencode-session'] = String(sessionId);
  return headers;
}

export function isOpencodeEndpoint(baseUrl) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) return false;
  try {
    const u = new URL(base);
    return /(^|\.)opencode\.ai$/i.test(u.hostname) && /^\/inference(\/|$)/.test(u.pathname);
  } catch {
    return false;
  }
}

export function findPresetByBaseUrl(baseUrl) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) return null;
  return PROVIDER_PRESETS.find((p) => p.baseUrl && normalizeBaseUrl(p.baseUrl) === base) ?? null;
}

// Validate a model settings object from the UI/settings.json. Returns
// { ok, errors: [{ field, message }], value: { provider, baseUrl, model } }.
// The API key is handled separately (never validated or normalized here).
export function validateModelSettings(input) {
  const provider = input?.provider === 'custom' ? 'custom' : 'local';
  const baseUrlRaw = typeof input?.baseUrl === 'string' ? input.baseUrl.trim() : '';
  const model = typeof input?.model === 'string' ? input.model.trim() : '';
  const errors = [];
  // Endpoint fields are only required for custom mode, but keep whatever the
  // user typed when switching back to local so it isn't lost.
  let baseUrl = baseUrlRaw;
  const check = validateBaseUrl(baseUrlRaw);
  if (provider === 'custom' || baseUrlRaw) {
    if (check.ok) baseUrl = check.baseUrl;
    else if (provider === 'custom') errors.push({ field: 'baseUrl', message: check.error });
  }
  if (provider === 'custom' && !model) {
    errors.push({ field: 'model', message: 'Model name is required.' });
  }
  return {
    ok: errors.length === 0,
    errors,
    value: { provider, baseUrl, model },
  };
}

// Describe what the agent should talk to. `configured: false` means a custom
// endpoint was selected but is missing/invalid.
export function resolveLlm(modelSettings) {
  if (modelSettings?.provider === 'custom') {
    const v = validateModelSettings(modelSettings);
    if (!v.ok) {
      return {
        provider: 'custom',
        configured: false,
        error: v.errors[0]?.message ?? 'Custom model is not configured.',
        baseUrl: '',
        model: '',
        apiKey: '',
      };
    }
    const preset = findPresetByBaseUrl(v.value.baseUrl);
    return {
      provider: 'custom',
      configured: true,
      baseUrl: v.value.baseUrl,
      model: v.value.model,
      apiKey: typeof modelSettings?.apiKey === 'string' ? modelSettings.apiKey.trim() : '',
      presetId: preset?.id ?? 'custom',
      sampling: { ...(preset?.sampling ?? {}) },
      maxTokensField: preset?.maxTokensField ?? 'max_tokens',
    };
  }
  return {
    provider: 'local',
    configured: true,
    baseUrl: null,
    model: LOCAL_MODEL_ALIAS,
    apiKey: '',
    sampling: { temperature: 0, seed: 42 },
    maxTokensField: 'max_tokens',
  };
}

// Model settings safe to send to the renderer (never echoes the API key).
export function publicModelSettings(model) {
  const provider = model?.provider === 'custom' ? 'custom' : 'local';
  return {
    provider,
    baseUrl: typeof model?.baseUrl === 'string' ? model.baseUrl : '',
    model: typeof model?.model === 'string' ? model.model : '',
    hasApiKey: typeof model?.apiKey === 'string' && model.apiKey.trim().length > 0,
  };
}

// Key to attach to a probe/list request. An explicit (typed) key wins; an
// untouched key is reused only when the target URL is the same endpoint it was
// stored for, so a saved key is never sent to a different host.
export function resolveProbeKey({
  explicitKey = null, storedKey = '', storedBaseUrl = '', targetBaseUrl = '',
} = {}) {
  if (typeof explicitKey === 'string') return explicitKey.trim();
  const stored = normalizeBaseUrl(storedBaseUrl);
  const target = normalizeBaseUrl(targetBaseUrl);
  if (!stored || !target || stored !== target) return '';
  return String(storedKey ?? '').trim();
}

// Key handling for a model settings save. An explicit key (string) sets or
// clears it. An untouched key (null) is kept only while the endpoint URL is
// unchanged; the returned `patch` is undefined in that case so an env-provided
// key is never written to settings.json, while the existing persisted value is
// preserved by the settings merge.
export function resolveSavedKey({
  explicitKey = null, storedKey = '', prevBaseUrl = '', nextBaseUrl = '',
} = {}) {
  if (typeof explicitKey === 'string') {
    const key = explicitKey.trim();
    return { key, patch: key };
  }
  const sameEndpoint = normalizeBaseUrl(prevBaseUrl) === normalizeBaseUrl(nextBaseUrl);
  if (sameEndpoint) return { key: String(storedKey ?? ''), patch: undefined };
  return { key: '', patch: '' };
}

// Returns [{ id, label }] for chat models the endpoint lists. Non-chat models
// (embeddings, decision, media, or anything that reports tools as unsupported)
// are skipped when the API includes that metadata.
export async function listRemoteModels({
  baseUrl, apiKey = '', fetchImpl = fetch, timeoutMs = 10000,
}) {
  const url = modelsUrl(baseUrl);
  if (!url) throw new Error('Enter a valid http(s) URL.');
  const r = await fetchImpl(url, {
    headers: { Accept: 'application/json', ...requestHeaders(apiKey) },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) {
    const body = (await r.text().catch(() => '')).slice(0, 200);
    throw new Error(`HTTP ${r.status}${body ? `: ${body}` : ''}`);
  }
  const j = await r.json();
  const list = Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : [];
  const out = [];
  const seen = new Set();
  for (const m of list) {
    if (typeof m === 'string') {
      if (m.trim() && !seen.has(m)) { out.push({ id: m, label: m }); seen.add(m); }
      continue;
    }
    if (!m || typeof m !== 'object') continue;
    const id = m.id || m.name || m.model;
    if (typeof id !== 'string' || !id.trim() || seen.has(id)) continue;
    if (typeof m.type === 'string' && /^(decision|embedding|image|audio|speech|video|moderation|rerank)/i.test(m.type)) {
      continue;
    }
    if (m.capabilities?.tools?.supported === false) continue;
    const name = typeof m.name === 'string' ? m.name.trim() : '';
    out.push({ id, label: name && name !== id ? `${name} (${id})` : id });
    seen.add(id);
  }
  return out;
}

export async function testRemoteConnection({
  baseUrl, apiKey = '', model, fetchImpl = fetch, timeoutMs = 20000,
}) {
  const url = chatCompletionsUrl(baseUrl);
  if (!url) return { ok: false, message: 'Enter a valid http(s) URL.' };
  if (!model) return { ok: false, message: 'Model name is required.' };
  const preset = findPresetByBaseUrl(baseUrl);
  const maxTokensField = preset?.maxTokensField ?? 'max_tokens';
  const t0 = Date.now();
  const sessionId = isOpencodeEndpoint(baseUrl)
    ? `ses_${globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)}`
    : undefined;
  let r;
  try {
    r = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...requestHeaders(apiKey, { sessionId }),
      },
      body: JSON.stringify({
        ...(preset?.sampling ?? {}),
        model,
        messages: [{ role: 'user', content: 'Reply with OK.' }],
        [maxTokensField]: 4,
        stream: false,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const msg = err?.name === 'TimeoutError' ? 'Connection timed out.'
      : (err?.cause?.message || err?.message || String(err));
    return { ok: false, message: msg };
  }
  if (!r.ok) {
    const body = (await r.text().catch(() => '')).slice(0, 200);
    return { ok: false, message: `HTTP ${r.status}${body ? `: ${body}` : ''}` };
  }
  try {
    await r.json();
  } catch {
    return { ok: false, message: 'Endpoint did not return valid JSON.' };
  }
  return { ok: true, message: `Connected in ${Date.now() - t0} ms.` };
}
