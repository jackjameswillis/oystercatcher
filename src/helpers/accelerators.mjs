// Pure hotkey helpers (Electron-free): keyboard event → Electron accelerator
// string, validation, and duplicate detection. Shared by the settings window
// renderer, the main process, and unit tests.

export const HOTKEY_NAMES = ['toggle', 'newSession', 'transcribe'];

export const HOTKEY_LABELS = {
  toggle: 'Talk',
  newSession: 'New session',
  transcribe: 'Transcribe to clipboard',
};

// KeyboardEvent.code → Electron accelerator key token (physical keys, so the
// combo is layout-independent and Option-combinations on macOS stay stable).
const CODE_KEYS = {
  Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\',
  Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Backquote: '`',
  Space: 'Space', Enter: 'Return', NumpadEnter: 'Return', Tab: 'Tab',
  Backspace: 'Backspace', Delete: 'Delete', Insert: 'Insert',
  Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
  ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
  Escape: 'Esc', PrintScreen: 'PrintScreen', CapsLock: 'Capslock',
  NumLock: 'Numlock', ScrollLock: 'Scrolllock',
  NumpadAdd: 'Plus', NumpadSubtract: '-', NumpadMultiply: 'nummult', NumpadDivide: '/',
  NumpadDecimal: '.',
};

export function acceleratorKeyFromCode(code) {
  if (!code) return null;
  let m = /^Key([A-Z])$/.exec(code);
  if (m) return m[1];
  m = /^(?:Digit|Numpad)([0-9])$/.exec(code);
  if (m) return m[1];
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
  return CODE_KEYS[code] ?? null;
}

// Modifier tokens held in a keyboard event, in canonical Electron order.
// macOS uses Cmd / Option (keyboard: ⌘ / ⌥); other platforms Ctrl / Alt / Super.
export function modifiersFromEvent(ev, platform = 'linux') {
  const mods = [];
  if (platform === 'darwin') {
    if (ev.metaKey) mods.push('Cmd');
    if (ev.ctrlKey) mods.push('Ctrl');
    if (ev.altKey) mods.push('Option');
  } else {
    if (ev.ctrlKey) mods.push('Ctrl');
    if (ev.altKey) mods.push('Alt');
    if (ev.metaKey) mods.push('Super');
  }
  if (ev.shiftKey) mods.push('Shift');
  return mods;
}

// Convert a KeyboardEvent-like object into { ok: true, accelerator }, or
// { ok: false, pending: true } for modifier-only keydowns, or
// { ok: false, reason: 'modifier-required' } when a plain key is pressed.
export function keyEventToAccelerator(ev, platform = 'linux') {
  const key = acceleratorKeyFromCode(ev?.code);
  if (!key) return { ok: false, pending: true };
  const mods = modifiersFromEvent(ev, platform);
  const hasMainModifier = Boolean(ev.ctrlKey || ev.altKey || ev.metaKey);
  const isFunctionKey = /^F([1-9]|1[0-9]|2[0-4])$/.test(key);
  if (!hasMainModifier && !isFunctionKey) return { ok: false, reason: 'modifier-required' };
  return { ok: true, accelerator: [...mods, key].join('+') };
}

const MODIFIER_RE = /^(?:commandorcontrol|cmdorctrl|command|cmd|control|ctrl|option|alt|altgr|shift|super|meta)$/i;
const MAIN_MODIFIER_RE = /^(?:commandorcontrol|cmdorctrl|command|cmd|control|ctrl|option|alt|super|meta)$/i;
const FUNCTION_KEY_RE = /^f(?:[1-9]|1[0-9]|2[0-4])$/i;
const KEY_RE = /^(?:[a-z0-9]|f(?:[1-9]|1[0-9]|2[0-4])|plus|space|tab|capslock|numlock|scrolllock|backspace|delete|insert|return|enter|up|down|left|right|home|end|pageup|pagedown|escape|esc|printscreen|numdec|numadd|numsub|nummult|numdiv|volumeup|volumedown|volumemute|medianexttrack|mediaprevioustrack|mediastop|mediaplaypause|[;=,.\-\/\[\]\\`'])$/i;

export function isValidAccelerator(accel) {
  if (typeof accel !== 'string') return false;
  const parts = accel.split('+').map((p) => p.trim());
  if (parts.length === 0 || parts.some((p) => !p)) return false;
  const key = parts[parts.length - 1];
  if (!KEY_RE.test(key) || MODIFIER_RE.test(key)) return false;
  const mods = parts.slice(0, -1);
  if (!mods.every((m) => MODIFIER_RE.test(m))) return false;
  if (!mods.some((m) => MAIN_MODIFIER_RE.test(m)) && !FUNCTION_KEY_RE.test(key)) return false;
  const lower = mods.map((m) => m.toLowerCase());
  if (new Set(lower).size !== lower.length) return false;
  return true;
}

// Normalise modifier aliases so duplicates like "Cmd+Option+A" / "Command+Alt+A"
// are treated as the same binding.
function normToken(tok) {
  const t = tok.toLowerCase();
  const map = {
    commandorcontrol: 'cmd', cmdorctrl: 'cmd', command: 'cmd', cmd: 'cmd',
    control: 'ctrl', ctrl: 'ctrl', option: 'alt', alt: 'alt',
    super: 'super', meta: 'super',
  };
  return map[t] ?? t;
}

function normalizeAccelerator(accel) {
  const parts = accel.split('+').map((p) => normToken(p.trim()));
  const key = parts.pop();
  return [...new Set(parts)].sort().concat(key).join('+');
}

// Validate a { toggle, newSession, transcribe } map. Missing/null values mean
// "disabled" and are allowed. Returns [{ name, message }] (empty = valid).
export function validateHotkeys(hotkeys) {
  const errors = [];
  const seen = new Map();
  for (const name of HOTKEY_NAMES) {
    const raw = hotkeys?.[name];
    if (raw === undefined || raw === null || raw === '') continue;
    if (!isValidAccelerator(raw)) {
      errors.push({ name, message: 'Not a valid shortcut' });
      continue;
    }
    const norm = normalizeAccelerator(raw);
    if (seen.has(norm)) {
      errors.push({ name, message: `Already used for ${HOTKEY_LABELS[seen.get(norm)] ?? seen.get(norm)}` });
    } else {
      seen.set(norm, name);
    }
  }
  return errors;
}
