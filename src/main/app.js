// Oystercatcher — Electron entry point.
// Tray bird + global hotkeys + hidden mic host + llama-server supervisor.
import { app, session, systemPreferences } from 'electron';
import path from 'node:path';
import { loadConfig } from './config.js';

import { ServerSupervisor } from './server.js';
import { Agent } from './agent.js';
import { SessionStore } from './sessions.js';
import { TrayBird } from './tray.js';
import { registerHotkeys, unregisterHotkeys } from './hotkeys.js';
import { Toast } from './toast.js';
import { AudioHost } from './audiohost.js';
import { Transcriber } from './transcriber.js';
import { DESKTOP_FILE, ensureDesktopEntry } from './desktopentry.js';

// GNOME Wayland binds globalShortcut via the XDG GlobalShortcuts portal, which
// requires a reverse-DNS app id matching an installed .desktop file. Must be
// set before the ready event.
if (process.platform === 'linux') {
  app.setDesktopName(DESKTOP_FILE);
  ensureDesktopEntry({
    appPath: app.getAppPath(),
    execPath: process.execPath,
    packaged: app.isPackaged,
  });
}

const cfg = loadConfig();
const DEFAULT_SIM_WAV = path.join(
  app.getPath('home'), 'liquid-omni', 'bench', 'assets', 'voicemail_order.wav',
);

let supervisor = null;
let transcriber = null;
let agent = null;
let toast = null;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  console.log('[oystercatcher] another instance is running; exiting');
  app.quit();
} else {
  app.whenReady()
    .then(main)
    .catch((e) => { console.error('[oystercatcher] fatal:', e); app.exit(1); });
}

async function main() {
  app.setName('Oystercatcher');
  if (process.platform === 'darwin' && app.dock) app.dock.hide(); // tray-only app
  if (process.platform === 'darwin') {
    try { await systemPreferences.askForMediaAccess('microphone'); } catch { /* handled by getUserMedia */ }
  }

  // Mic access for the hidden audio host window.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => {
    cb(permission === 'media');
  });
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => {
    return permission === 'media';
  });

  toast = new Toast();
  toast.init();

  const audioHost = new AudioHost();
  audioHost.create();

  transcriber = new Transcriber({
    modelPath: cfg.asrModelPath,
    threads: cfg.threads,
    language: cfg.asrLanguage,
    style: cfg.asrStyle,
  });
  const asrReady = transcriber.start().catch((e) => {
    console.error('[oystercatcher] asr start failed:', e.message);
    toast.show({ kind: 'error', title: 'Transcription model failed', body: e.message, ttl: 12000 });
  });

  const sessions = new SessionStore();
  supervisor = new ServerSupervisor(cfg);
  supervisor.on('status', (s, extra) => {
    console.log('[oystercatcher] server:', s, extra?.message ?? '');
    if (s === 'ready') {
      toast.show({
        kind: 'info', title: 'Model server ready',
        body: `${cfg.hotkeys.toggle} talk · ${cfg.hotkeys.newSession} new session · ` +
          `${cfg.hotkeys.transcribe} transcribe`,
        ttl: 8000,
      });
      agent?.warmPromptCache();
    }
    if (s === 'error') {
      toast.show({ kind: 'error', title: 'Model server failed', body: extra?.message ?? '', ttl: 12000 });
    }
  });

  agent = new Agent({ supervisor, sessions, audioHost, transcriber, toast, cfg });

  const tray = new TrayBird({
    onNewSession: () => agent.newSession(),
    onSimulate: () => agent.simulateTurn(DEFAULT_SIM_WAV),
    onQuit: () => app.quit(),
  });
  agent.on('state', (s) => tray.setState(s));
  agent.on('new-session', () => tray.flap());

  registerHotkeys({
    hotkeys: cfg.hotkeys,
    onToggle: () => agent.toggle(),
    onNewSession: () => agent.newSession(),
    onTranscribe: () => agent.transcribeToggle(),
    onError: (msg) => toast.show({ kind: 'error', title: 'Hotkey error', body: msg, ttl: 10000 }),
  });

  console.log(`[oystercatcher] config: platform=${cfg.platform} audit=${cfg.auditLogPath}`);
  await audioHost.waitForReady(20000);
  console.log('[oystercatcher] audio host ready');
  await asrReady;

  const serverReady = supervisor.start().catch((e) => {
    toast.show({ kind: 'error', title: 'Server start failed', body: e.message, ttl: 12000 });
  });

  // Dev mode: `electron . --simulate [path/to.wav]` runs one full turn
  // (ASR + text model + toast + bird states) without the mic.
  const ai = process.argv.indexOf('--simulate');
  if (ai !== -1) {
    const arg = process.argv[ai + 1];
    const wav = arg && !arg.startsWith('--') ? arg : DEFAULT_SIM_WAV;
    await serverReady;
    await asrReady;
    if (supervisor.status === 'ready' && transcriber.ready) {
      console.log(`[oystercatcher] --simulate: ${wav}`);
      await agent.simulateTurn(wav);
    }
  }

  // Dev mode: `electron . --transcribe-test [path/to.wav]` runs ASR + clipboard
  // (the Ctrl+Alt+C path) without the mic.
  const ti = process.argv.indexOf('--transcribe-test');
  if (ti !== -1) {
    const arg = process.argv[ti + 1];
    const wav = arg && !arg.startsWith('--') ? arg : DEFAULT_SIM_WAV;
    await asrReady;
    if (transcriber.ready) {
      console.log(`[oystercatcher] --transcribe-test: ${wav}`);
      await agent.simulateTranscribe(wav);
    }
  }

  // Dev mode: `electron . --record-test [seconds]` captures from the real mic
  // and saves the WAV (verifies getUserMedia in the hidden window + encoding).
  const ri = process.argv.indexOf('--record-test');
  if (ri !== -1) {
    const arg = process.argv[ri + 1];
    const secs = Number(arg) > 0 ? Number(arg) : 5;
    const outPath = '/tmp/opencode/oystercatcher-mic-test.wav';
    await serverReady;
    agent.recordOnly = true;
    agent.recordOnlyPath = outPath;
    console.log(`[oystercatcher] --record-test: recording ${secs}s from mic → ${outPath}`);
    audioHost.once('recording-stopped', () => {
      setTimeout(() => app.quit(), 500); // let the file write settle, then clean shutdown
    });
    agent.startRecording();
    setTimeout(() => agent.stopRecording(), secs * 1000);
  }
}

let quitting = false;
app.on('before-quit', (e) => {
  if (quitting) return;
  quitting = true;
  e.preventDefault();
  unregisterHotkeys();
  try { toast?.destroy(); } catch { /* noop */ }
  try { transcriber?.stop(); } catch { /* noop */ }
  Promise.resolve(supervisor?.stop()).finally(() => app.exit(0));
});

app.on('window-all-closed', () => {
  // Tray app: stay alive with no windows.
});

process.on('unhandledRejection', (e) => {
  console.error('[oystercatcher] unhandled rejection:', e);
  toast?.show({ kind: 'error', title: 'Internal error', body: String(e?.message ?? e), ttl: 8000 });
});
