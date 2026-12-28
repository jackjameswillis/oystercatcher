// Global hotkeys (Electron globalShortcut): talk toggle, new session, transcribe→clipboard.
import { globalShortcut } from 'electron';

export function registerHotkeys({ hotkeys, onToggle, onNewSession, onTranscribe, onError }) {
  const wanted = [
    ['toggle', hotkeys?.toggle, onToggle],
    ['newSession', hotkeys?.newSession, onNewSession],
    ['transcribe', hotkeys?.transcribe, onTranscribe],
  ];
  for (const [name, accel, fn] of wanted) {
    if (!accel) continue;
    const ok = globalShortcut.register(accel, () => {
      console.log(`[oystercatcher] hotkey ${name} (${accel})`);
      try { fn(); } catch (e) { console.error('[oystercatcher] hotkey handler error:', e); }
    });
    if (ok) {
      console.log(`[oystercatcher] hotkey registered: ${name} = ${accel}`);
    } else {
      onError?.(`${name} hotkey "${accel}" could not be registered (conflict?).`);
    }
  }
}

export function unregisterHotkeys() {
  globalShortcut.unregisterAll();
}
