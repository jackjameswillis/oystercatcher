// Global hotkeys (Electron globalShortcut): talk toggle, new session, transcribe→clipboard.
// registerHotkeys() replaces any existing bindings and returns the ones that failed.
import { globalShortcut } from 'electron';

const ACTIONS = [
  ['toggle', 'onToggle'],
  ['newSession', 'onNewSession'],
  ['transcribe', 'onTranscribe'],
];

export function registerHotkeys({ hotkeys, onToggle, onNewSession, onTranscribe, onError }) {
  unregisterHotkeys();
  const handlers = { onToggle, onNewSession, onTranscribe };
  const failures = [];
  for (const [name, handlerKey] of ACTIONS) {
    const accel = hotkeys?.[name];
    if (!accel) continue;
    const fn = handlers[handlerKey];
    let ok = false;
    try {
      ok = globalShortcut.register(accel, () => {
        console.log(`[oystercatcher] hotkey ${name} (${accel})`);
        try { fn(); } catch (e) { console.error('[oystercatcher] hotkey handler error:', e); }
      });
    } catch (e) {
      failures.push({ name, accel, message: `"${accel}" is not a valid shortcut (${e.message})` });
      continue;
    }
    if (ok) {
      console.log(`[oystercatcher] hotkey registered: ${name} = ${accel}`);
    } else {
      const message = `${name} hotkey "${accel}" could not be registered (conflict?)`;
      failures.push({ name, accel, message });
      onError?.(message);
    }
  }
  return failures;
}

export function unregisterHotkeys() {
  globalShortcut.unregisterAll();
}
