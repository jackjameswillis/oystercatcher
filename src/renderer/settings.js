// Hotkey settings panel renderer: records key combos and talks to the main
// process over the preload bridge (settings:ready / settings:save / settings:resize).
import {
  keyEventToAccelerator, modifiersFromEvent,
} from '../helpers/accelerators.mjs';

const api = window.oy;
const ROWS = [
  { name: 'toggle', title: 'Talk', desc: 'Tap to start or stop recording' },
  { name: 'newSession', title: 'New session', desc: 'Cancel recording or reset the conversation' },
  { name: 'transcribe', title: 'Transcribe to clipboard', desc: 'Transcribe without a reply' },
];

const cardEl = document.getElementById('card');
const rowsEl = document.getElementById('rows');
const hintEl = document.getElementById('hint');
const statusEl = document.getElementById('status');
const saveBtn = document.getElementById('save');
const resetBtn = document.getElementById('reset');
const cancelBtn = document.getElementById('cancel');
const closeBtn = document.getElementById('close');

let state = { hotkeys: {}, defaults: {}, platform: 'linux' };
let draft = {};
let recording = null;
let pending = [];
let errors = {};
let saving = false;
const controls = new Map();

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

function clearErrors() {
  errors = {};
  clearStatus();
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
  hintEl.textContent = recording
    ? 'Press the new combination · Esc cancels · Delete clears'
    : 'Click a shortcut and press the new key combination.';
  const locked = saving || !!recording;
  saveBtn.disabled = saving;
  resetBtn.disabled = locked;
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

saveBtn.addEventListener('click', () => {
  if (saving) return;
  recording = null;
  pending = [];
  clearErrors();
  saving = true;
  render();
  api.send('settings:save', { hotkeys: { ...draft } });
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
  recording = null;
  pending = [];
  errors = {};
  saving = false;
  clearStatus();
  render();
});

api.on('settings:result', (res) => {
  saving = false;
  if (res?.ok) {
    state.hotkeys = { ...res.hotkeys };
    draft = { ...res.hotkeys };
    statusEl.textContent = 'Saved';
    statusEl.className = 'status ok';
    render();
    setTimeout(() => api.send('settings:close'), 350);
    return;
  }
  errors = {};
  clearStatus();
  for (const err of res?.errors ?? []) {
    if (err.name && err.name !== '_') errors[err.name] = err.message;
    else statusEl.textContent = err.message;
  }
  if (!statusEl.textContent) statusEl.textContent = 'Could not save — fix the shortcuts above.';
  statusEl.className = 'status err';
  render();
});

buildRows();
render();
api.send('settings:ready');
