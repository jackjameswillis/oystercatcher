// Settings panel renderer: two tabs — hotkey recorder and model provider
// (bundled local model or a custom OpenAI-compatible endpoint). Talks to the
// main process over the preload bridge (settings:ready / settings:save /
// settings:resize / settings:probe-model).
import {
  keyEventToAccelerator, modifiersFromEvent,
} from '../helpers/accelerators.mjs';
import {
  PROVIDER_PRESETS, findPresetByBaseUrl, validateBaseUrl, normalizeBaseUrl,
} from '../main/llm.js';

const api = window.oy;
const ROWS = [
  { name: 'toggle', title: 'Talk', desc: 'Tap to start or stop recording' },
  { name: 'newSession', title: 'New session', desc: 'Cancel recording or reset the conversation' },
  { name: 'transcribe', title: 'Transcribe to clipboard', desc: 'Transcribe without a reply' },
];

const cardEl = document.getElementById('card');
const subtitleEl = document.getElementById('subtitle');
const tabHotkeys = document.getElementById('tab-hotkeys');
const tabModel = document.getElementById('tab-model');
const hotkeysPane = document.getElementById('hotkeys-pane');
const modelPane = document.getElementById('model-pane');
const rowsEl = document.getElementById('rows');
const hintEl = document.getElementById('hint');
const statusEl = document.getElementById('status');
const saveBtn = document.getElementById('save');
const resetBtn = document.getElementById('reset');
const cancelBtn = document.getElementById('cancel');
const closeBtn = document.getElementById('close');
const providerLocal = document.getElementById('provider-local');
const providerCustom = document.getElementById('provider-custom');
const choiceLocal = document.getElementById('choice-local');
const choiceCustom = document.getElementById('choice-custom');
const customFields = document.getElementById('custom-fields');
const presetSelect = document.getElementById('model-preset');
const modelUrl = document.getElementById('model-url');
const modelKey = document.getElementById('model-key');
const clearKeyBtn = document.getElementById('clear-key');
const modelSelect = document.getElementById('model-select');
const modelName = document.getElementById('model-name');
const toggleManualBtn = document.getElementById('toggle-manual');
const modelListHint = document.getElementById('model-list-hint');
const fetchModelsBtn = document.getElementById('fetch-models');
const testModelBtn = document.getElementById('test-model');
const modelErrorEl = document.getElementById('model-error');

let state = {
  hotkeys: {}, defaults: {}, platform: 'linux', model: null,
};
let draft = {};
let modelDraft = { provider: 'local', baseUrl: '', model: '' };
let presetId = 'custom';
let modelList = []; // [{ id, label }]
let manualModel = false;
let modelHasKey = false;
let savedBaseUrl = '';
let apiKeyDraft = '';
let apiKeyDirty = false;
let modelErrors = {};
let activeTab = 'hotkeys';
let fetching = false;
let fetchSeq = 0;
let fetchTimer = null;
let testing = false;
let recording = null;
let pending = [];
let errors = {};
let saving = false;
const controls = new Map();

function buildPresets() {
  for (const p of PROVIDER_PRESETS) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.label;
    presetSelect.appendChild(opt);
  }
}

function buildRows() {
  for (const row of ROWS) {
    const el = document.createElement('div');
    el.className = 'field';
    el.innerHTML = `
      <div class="meta">
        <div class="title"></div>
        <div class="desc"></div>
      </div>
      <div class="control">
        <button class="rec" type="button"></button>
        <button class="clear" type="button" aria-label="Clear shortcut" title="Clear">✕</button>
      </div>
      <div class="error" role="alert"></div>`;
    el.querySelector('.title').textContent = row.title;
    el.querySelector('.desc').textContent = row.desc;
    const rec = el.querySelector('.rec');
    const clear = el.querySelector('.clear');
    rec.setAttribute('aria-label', `${row.title} shortcut`);
    rec.addEventListener('click', () => {
      recording = recording === row.name ? null : row.name;
      pending = [];
      clearStatus();
      render();
    });
    clear.addEventListener('click', (e) => {
      e.stopPropagation();
      draft[row.name] = '';
      if (recording === row.name) recording = null;
      pending = [];
      clearErrors();
      render();
    });
    controls.set(row.name, { root: el, rec, clear, err: el.querySelector('.error') });
    rowsEl.appendChild(el);
  }
}

function clearStatus() {
  statusEl.textContent = '';
  statusEl.className = 'status';
}

function showStatus(kind, text) {
  statusEl.textContent = text;
  statusEl.className = kind ? `status ${kind}` : 'status';
}

function clearErrors() {
  errors = {};
  modelErrors = {};
  clearStatus();
}

function setModelError(field, message) {
  if (message) modelErrors[field] = message;
  else delete modelErrors[field];
  clearStatus();
}

function currentModel() {
  return {
    provider: modelDraft.provider === 'custom' ? 'custom' : 'local',
    baseUrl: modelDraft.baseUrl.trim(),
    model: modelDraft.model.trim(),
  };
}

function apiKeyPayload() {
  return apiKeyDirty ? apiKeyDraft.trim() : null;
}

function setTab(tab) {
  if (activeTab === tab) return;
  activeTab = tab;
  recording = null;
  pending = [];
  clearErrors();
  render();
}

function cancelModelFetch() {
  clearTimeout(fetchTimer);
  fetchTimer = null;
  fetchSeq += 1;
  fetching = false;
}

function keyAppliesToCurrentEndpoint() {
  if (!modelHasKey || !savedBaseUrl) return false;
  return normalizeBaseUrl(modelDraft.baseUrl) === normalizeBaseUrl(savedBaseUrl);
}

function effectiveKeyPresent() {
  return apiKeyDirty
    ? apiKeyDraft.trim().length > 0
    : keyAppliesToCurrentEndpoint();
}

function clearKeyDraft() {
  apiKeyDraft = '';
  apiKeyDirty = false;
  modelKey.value = '';
}

function resetEndpointSelection() {
  modelList = [];
  modelSelect.dataset.sig = '';
  manualModel = false;
  modelDraft.model = '';
}

function presetForUrl(raw) {
  return findPresetByBaseUrl(raw);
}

function isLocalUrl(baseUrl) {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === 'localhost'
      || host === '::1' || host === '[::1]'
      || /^127\./.test(host)
      || /^10\./.test(host)
      || /^192\.168\./.test(host)
      || /^172\.(1[6-9]|2\d|3[01])\./.test(host)
      || host.endsWith('.local');
  } catch {
    return false;
  }
}

// Auto-detected model lists: known presets with public /models endpoints, local
// servers, or any endpoint once an API key is available.
function shouldAutoLoadModels() {
  if (modelDraft.provider !== 'custom') return false;
  const check = validateBaseUrl(modelDraft.baseUrl);
  if (!check.ok) return false;
  const preset = presetForUrl(check.baseUrl);
  if (preset?.publicModels) return true;
  if (effectiveKeyPresent()) return true;
  return isLocalUrl(check.baseUrl);
}

function scheduleAutoFetch(delay = 700) {
  clearTimeout(fetchTimer);
  fetchTimer = null;
  if (!shouldAutoLoadModels()) return;
  fetchTimer = setTimeout(() => {
    fetchTimer = null;
    if (shouldAutoLoadModels()) loadModels();
  }, delay);
}

async function loadModels() {
  const check = validateBaseUrl(modelDraft.baseUrl);
  if (!check.ok) {
    if (!modelDraft.baseUrl.trim()) setModelError('baseUrl', 'Endpoint URL is required.');
    return;
  }
  const seq = ++fetchSeq;
  fetching = true;
  clearStatus();
  render();
  let res;
  try {
    res = await api.invoke('settings:probe-model', {
      model: {
        provider: 'custom',
        baseUrl: modelDraft.baseUrl,
        model: modelDraft.model.trim() || 'test',
      },
      apiKey: apiKeyPayload(),
      listModels: true,
    });
  } catch (err) {
    res = { ok: false, message: err?.message ?? String(err) };
  }
  if (seq !== fetchSeq) return; // stale response (URL/key/provider changed)
  fetching = false;
  if (res?.ok) {
    const raw = Array.isArray(res.models) ? res.models : [];
    modelList = raw
      .map((m) => (typeof m === 'string'
        ? { id: m, label: m }
        : { id: String(m?.id ?? ''), label: String(m?.label ?? m?.id ?? '') }))
      .filter((m) => m.id);
    if (!modelList.length) {
      manualModel = true;
      showStatus('warn', 'No models were listed — type the model ID manually.');
    } else {
      manualModel = false;
      const ids = modelList.map((m) => m.id);
      const current = modelDraft.model.trim();
      if (!current || !ids.includes(current)) {
        modelDraft.model = ids[0];
        showStatus('ok', `Found ${ids.length} models — picked ${ids[0]}.`);
      } else {
        showStatus('ok', `Found ${ids.length} model${ids.length === 1 ? '' : 's'}.`);
      }
    }
  } else {
    if (!modelDraft.model.trim()) manualModel = true;
    showStatus('err', res?.message || 'Could not list models — enter the model ID manually.');
  }
  render();
}

function renderModelOptions() {
  const current = modelDraft.model.trim();
  const opts = [];
  if (modelList.length) {
    for (const m of modelList) opts.push({ value: m.id, label: m.label });
    if (current && !modelList.some((m) => m.id === current)) {
      opts.push({ value: current, label: `${current} (current)` });
    }
  } else if (current) {
    opts.push({ value: current, label: current });
  } else {
    opts.push({
      value: '',
      label: fetching ? 'Loading models…' : 'Select a model…',
      disabled: true,
    });
  }
  const sig = opts
    .map((o) => `${o.value}\u0000${o.label}\u0000${o.disabled ? 1 : 0}`)
    .join('\u0001');
  if (modelSelect.dataset.sig !== sig) {
    modelSelect.dataset.sig = sig;
    modelSelect.innerHTML = '';
    for (const o of opts) {
      const el = document.createElement('option');
      el.value = o.value;
      el.textContent = o.label;
      if (o.disabled) el.disabled = true;
      modelSelect.appendChild(el);
    }
  }
  const has = [...modelSelect.options].some((o) => o.value === current);
  modelSelect.value = has ? current : (modelList[0]?.id ?? '');
}

function render() {
  for (const row of ROWS) {
    const { root, rec, clear, err } = controls.get(row.name);
    const val = draft[row.name] ?? '';
    const isRec = recording === row.name;
    root.classList.toggle('recording', isRec);
    root.classList.toggle('invalid', !!errors[row.name]);
    rec.classList.toggle('armed', isRec);
    rec.classList.toggle('empty', !val && !isRec);
    if (isRec) {
      rec.textContent = pending.length ? `${pending.join(' + ')} + …` : 'Press keys…';
    } else {
      rec.textContent = val || 'Not set';
    }
    clear.hidden = isRec || !val;
    err.textContent = errors[row.name] ?? '';
  }

  const isHotkeys = activeTab === 'hotkeys';
  tabHotkeys.classList.toggle('active', isHotkeys);
  tabModel.classList.toggle('active', !isHotkeys);
  tabHotkeys.setAttribute('aria-selected', String(isHotkeys));
  tabModel.setAttribute('aria-selected', String(!isHotkeys));
  hotkeysPane.hidden = !isHotkeys;
  modelPane.hidden = isHotkeys;
  subtitleEl.textContent = isHotkeys ? 'Global hotkeys' : 'Model provider';

  hintEl.textContent = recording
    ? 'Press the new combination · Esc cancels · Delete clears'
    : 'Click a shortcut and press the new key combination.';

  const custom = modelDraft.provider === 'custom';
  providerLocal.checked = !custom;
  providerCustom.checked = custom;
  choiceLocal.classList.toggle('selected', !custom);
  choiceCustom.classList.toggle('selected', custom);
  customFields.hidden = !custom;
  presetSelect.value = presetId;
  if (document.activeElement !== modelUrl) modelUrl.value = modelDraft.baseUrl;
  if (document.activeElement !== modelName) modelName.value = modelDraft.model;
  if (document.activeElement !== modelKey) modelKey.value = apiKeyDraft;
  modelUrl.classList.toggle('invalid', !!modelErrors.baseUrl);
  modelName.classList.toggle('invalid', !!modelErrors.model);
  modelKey.classList.toggle('invalid', !!modelErrors.apiKey);
  modelKey.placeholder = modelHasKey && !apiKeyDirty
    ? (keyAppliesToCurrentEndpoint()
      ? 'Saved (hidden) — type to replace, Clear to remove'
      : 'Saved key is for a different endpoint — enter a key')
    : 'Optional — local servers usually need none';
  clearKeyBtn.hidden = !(modelHasKey || apiKeyDirty || apiKeyDraft);

  modelSelect.hidden = manualModel;
  modelName.hidden = !manualModel;
  renderModelOptions();
  toggleManualBtn.textContent = manualModel ? 'Use list' : 'Enter manually';
  toggleManualBtn.disabled = fetching || testing || saving || (manualModel && !modelList.length);
  modelSelect.classList.toggle('invalid', manualModel && !!modelErrors.model);
  if (fetching) {
    modelListHint.textContent = 'Loading models…';
  } else if (modelList.length) {
    modelListHint.textContent =
      `${modelList.length} model${modelList.length === 1 ? '' : 's'} available`;
  } else if (manualModel) {
    modelListHint.textContent = 'Type the exact model ID your endpoint expects.';
  } else {
    modelListHint.textContent = '';
  }

  modelErrorEl.textContent = [
    modelErrors.baseUrl, modelErrors.model, modelErrors.apiKey, modelErrors._,
  ].filter(Boolean).join(' ');

  fetchModelsBtn.disabled = fetching || testing || saving;
  fetchModelsBtn.textContent = fetching ? 'Loading…' : 'Refresh';
  testModelBtn.disabled = testing || saving;
  testModelBtn.textContent = testing ? 'Testing…' : 'Test connection';
  clearKeyBtn.disabled = testing || saving;

  const locked = saving || !!recording || testing;
  saveBtn.disabled = saving || testing;
  resetBtn.disabled = locked;
  resetBtn.hidden = !isHotkeys;
  reportSize();
}

function reportSize() {
  requestAnimationFrame(() => {
    const h = Math.ceil(cardEl.getBoundingClientRect().height + 16);
    if (h > 0) api.send('settings:resize', h);
  });
}

function plainKey(e) {
  return !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
}

window.addEventListener('keydown', (e) => {
  if (!recording) {
    if (e.key === 'Escape') api.send('settings:close');
    return;
  }
  e.preventDefault();
  e.stopPropagation();
  if (e.repeat) return;
  if (e.key === 'Escape' && plainKey(e)) {
    recording = null;
    pending = [];
    render();
    return;
  }
  if ((e.key === 'Delete' || e.key === 'Backspace') && plainKey(e)) {
    draft[recording] = '';
    recording = null;
    pending = [];
    clearErrors();
    render();
    return;
  }
  const ev = {
    code: e.code, key: e.key,
    ctrlKey: e.ctrlKey, altKey: e.altKey, metaKey: e.metaKey, shiftKey: e.shiftKey,
  };
  pending = modifiersFromEvent(ev, state.platform);
  const res = keyEventToAccelerator(ev, state.platform);
  if (res.ok) {
    draft[recording] = res.accelerator;
    recording = null;
    pending = [];
    clearErrors();
  } else if (res.reason === 'modifier-required') {
    statusEl.textContent = 'Include Ctrl, Alt/Cmd, or use a function key (F1–F24).';
    statusEl.className = 'status warn';
    pending = [];
  }
  render();
});

window.addEventListener('keyup', (e) => {
  if (!recording) return;
  pending = modifiersFromEvent(
    { ctrlKey: e.ctrlKey, altKey: e.altKey, metaKey: e.metaKey, shiftKey: e.shiftKey },
    state.platform,
  );
  render();
});

// Clicking anywhere else in the panel cancels recording mode.
document.addEventListener('mousedown', (e) => {
  if (!recording) return;
  if (e.target.closest('.rec') || e.target.closest('.clear')) return;
  recording = null;
  pending = [];
  render();
});

window.addEventListener('blur', () => {
  if (recording) {
    recording = null;
    pending = [];
    render();
  }
});

tabHotkeys.addEventListener('click', () => setTab('hotkeys'));
tabModel.addEventListener('click', () => setTab('model'));

for (const radio of [providerLocal, providerCustom]) {
  radio.addEventListener('change', () => {
    if (!radio.checked) return;
    modelDraft.provider = radio.value;
    modelErrors = {};
    clearStatus();
    cancelModelFetch();
    render();
    if (radio.value === 'custom') scheduleAutoFetch(0);
  });
}

presetSelect.addEventListener('change', () => {
  const preset = PROVIDER_PRESETS.find((p) => p.id === presetSelect.value);
  if (!preset) return;
  presetId = preset.id;
  modelErrors = {};
  clearStatus();
  cancelModelFetch();
  if (preset.id === 'custom') {
    render();
    modelUrl.focus();
    modelUrl.select();
    return;
  }
  modelDraft.baseUrl = preset.baseUrl;
  modelUrl.value = preset.baseUrl;
  resetEndpointSelection();
  clearKeyDraft();
  render();
  scheduleAutoFetch(0);
});

modelUrl.addEventListener('input', () => {
  const prevBase = normalizeBaseUrl(modelDraft.baseUrl);
  modelDraft.baseUrl = modelUrl.value;
  const nextBase = normalizeBaseUrl(modelUrl.value);
  setModelError('baseUrl', '');
  const found = presetForUrl(modelUrl.value);
  const nextPreset = found ? found.id : 'custom';
  if (nextBase !== prevBase) {
    resetEndpointSelection();
    clearKeyDraft();
  }
  if (nextPreset !== presetId) presetId = nextPreset;
  cancelModelFetch();
  render();
  scheduleAutoFetch();
});

modelName.addEventListener('input', () => {
  modelDraft.model = modelName.value;
  setModelError('model', '');
  render();
});

modelSelect.addEventListener('change', () => {
  modelDraft.model = modelSelect.value;
  setModelError('model', '');
  render();
});

toggleManualBtn.addEventListener('click', () => {
  if (manualModel) {
    if (!modelList.length) return;
    manualModel = false;
  } else {
    manualModel = true;
  }
  clearStatus();
  render();
  if (manualModel) modelName.focus();
  else modelSelect.focus();
});

modelKey.addEventListener('input', () => {
  apiKeyDraft = modelKey.value;
  apiKeyDirty = true;
  clearStatus();
  cancelModelFetch();
  render();
  scheduleAutoFetch();
});

clearKeyBtn.addEventListener('click', () => {
  apiKeyDraft = '';
  apiKeyDirty = true;
  modelKey.value = '';
  clearStatus();
  cancelModelFetch();
  render();
});

fetchModelsBtn.addEventListener('click', () => {
  if (fetching || testing || saving) return;
  cancelModelFetch();
  if (!modelDraft.baseUrl.trim()) {
    setModelError('baseUrl', 'Endpoint URL is required.');
    render();
    return;
  }
  loadModels();
});

testModelBtn.addEventListener('click', async () => {
  if (testing || saving) return;
  if (!modelDraft.baseUrl.trim()) {
    setModelError('baseUrl', 'Endpoint URL is required.');
    render();
    return;
  }
  if (!modelDraft.model.trim()) {
    setModelError('model', 'Model name is required.');
    render();
    return;
  }
  clearStatus();
  testing = true;
  render();
  let res;
  try {
    res = await api.invoke('settings:probe-model', {
      model: { ...currentModel(), provider: 'custom' },
      apiKey: apiKeyPayload(),
      listModels: false,
    });
  } catch (err) {
    res = { ok: false, message: err?.message ?? String(err) };
  }
  testing = false;
  if (res?.ok) showStatus('ok', res.message || 'Connection OK.');
  else showStatus('err', res?.message || 'Connection failed.');
  render();
});

saveBtn.addEventListener('click', () => {
  if (saving || testing) return;
  recording = null;
  pending = [];
  clearErrors();
  saving = true;
  render();
  api.send('settings:save', {
    hotkeys: { ...draft },
    model: currentModel(),
    apiKey: apiKeyPayload(),
  });
});

resetBtn.addEventListener('click', () => {
  draft = { ...state.defaults };
  recording = null;
  pending = [];
  clearErrors();
  render();
  statusEl.textContent = 'Defaults restored — press Save to apply.';
  statusEl.className = 'status';
});

cancelBtn.addEventListener('click', () => api.send('settings:close'));
closeBtn.addEventListener('click', () => api.send('settings:close'));

api.on('settings:state', (s) => {
  state = s ?? state;
  draft = { ...state.hotkeys };
  const m = state.model ?? {};
  modelDraft = {
    provider: m.provider === 'custom' ? 'custom' : 'local',
    baseUrl: typeof m.baseUrl === 'string' ? m.baseUrl : '',
    model: typeof m.model === 'string' ? m.model : '',
  };
  presetId = findPresetByBaseUrl(modelDraft.baseUrl)?.id ?? 'custom';
  savedBaseUrl = typeof m.baseUrl === 'string' ? m.baseUrl : '';
  modelHasKey = !!m.hasApiKey;
  apiKeyDraft = '';
  apiKeyDirty = false;
  modelErrors = {};
  modelList = [];
  modelSelect.dataset.sig = '';
  manualModel = false;
  cancelModelFetch();
  testing = false;
  recording = null;
  pending = [];
  errors = {};
  saving = false;
  clearStatus();
  render();
  scheduleAutoFetch(0);
});

api.on('settings:result', (res) => {
  saving = false;
  if (res?.ok) {
    state.hotkeys = { ...res.hotkeys };
    draft = { ...res.hotkeys };
    if (res.model) {
      state.model = res.model;
      modelHasKey = !!res.model.hasApiKey;
      modelDraft = {
        provider: res.model.provider === 'custom' ? 'custom' : 'local',
        baseUrl: res.model.baseUrl ?? '',
        model: res.model.model ?? '',
      };
      presetId = findPresetByBaseUrl(modelDraft.baseUrl)?.id ?? 'custom';
      savedBaseUrl = res.model.baseUrl ?? '';
      apiKeyDraft = '';
      apiKeyDirty = false;
    }
    statusEl.textContent = 'Saved';
    statusEl.className = 'status ok';
    render();
    setTimeout(() => api.send('settings:close'), 350);
    return;
  }
  errors = {};
  modelErrors = {};
  clearStatus();
  let showModel = false;
  for (const err of res?.errors ?? []) {
    if (!err.name || err.name === '_') {
      statusEl.textContent = err.message;
    } else if (err.name.startsWith('model.')) {
      modelErrors[err.name.slice('model.'.length)] = err.message;
      showModel = true;
    } else {
      errors[err.name] = err.message;
    }
  }
  if (showModel) activeTab = 'model';
  else if (Object.keys(errors).length) activeTab = 'hotkeys';
  if (!statusEl.textContent) statusEl.textContent = 'Could not save — fix the fields above.';
  statusEl.className = 'status err';
  render();
});

buildPresets();
buildRows();
render();
api.send('settings:ready');
