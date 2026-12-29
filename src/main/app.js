// Oystercatcher — Electron entry point.
// Tray bird + global hotkeys + hidden mic host + llama-server supervisor.
import { app, session, systemPreferences } from 'electron';
import path from 'node:path';
import { loadConfig, saveSettings, defaultHotkeys } from './config.js';

import { ServerSupervisor } from './server.js';
import { Agent } from './agent.js';
import { SessionStore } from './sessions.js';
import { TrayBird } from './tray.js';
import { SettingsWindow } from './settings.js';
import { registerHotkeys, unregisterHotkeys } from './hotkeys.js';
import { HyprlandHotkeys } from './hyprland.js';
import { HOTKEY_NAMES, HOTKEY_LABELS } from '../helpers/accelerators.mjs';
import { Toast } from './toast.js';
import { AudioHost } from './audiohost.js';
import { Transcriber } from './transcriber.js';
import { DESKTOP_FILE, ensureDesktopEntry } from './desktopentry.js';
import {
  resolveLlm, publicModelSettings, validateModelSettings, normalizeBaseUrl,
  resolveProbeKey, resolveSavedKey, listRemoteModels, testRemoteConnection,
} from './llm.js';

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
let settingsWindow = null;
let hyprland = null;
let localServerPromise = null;
let quitting = false;
let applyHotkeysChain = Promise.resolve();

// Start the bundled llama-server unless a custom endpoint is configured.
function ensureLocalServer() {
  if (resolveLlm(cfg.model).provider === 'custom') return Promise.resolve();
  if (supervisor.status === 'ready') return Promise.resolve();
  if (localServerPromise) return localServerPromise;
  if (supervisor.status === 'starting' || supervisor.status === 'restarting') {
    return Promise.resolve();
  }
  localServerPromise = supervisor.start()
    .catch((e) => {
      // A provider switch to a custom endpoint stops the server mid-start.
      if (resolveLlm(cfg.model).provider !== 'custom') {
        toast.show({ kind: 'error', title: 'Server start failed', body: e.message, ttl: 12000 });
      }
    })
    .finally(() => { localServerPromise = null; });
  return localServerPromise;
}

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
    onSettings: () => settingsWindow?.toggle(tray.getBounds()),
    onNewSession: () => agent.newSession(),
    onSimulate: () => agent.simulateTurn(DEFAULT_SIM_WAV),
    onQuit: () => app.quit(),
  });
  agent.on('state', (s) => tray.setState(s));
  agent.on('new-session', () => tray.flap());

  const hotkeyHandlers = {
    onToggle: () => agent.toggle(),
    onNewSession: () => agent.newSession(),
    onTranscribe: () => agent.transcribeToggle(),
  };
  // On Hyprland the portal only exposes shortcuts; bind the keys in Hyprland
  // itself (and drop/re-add them on every change) via the Lua API bridge.
  if (HyprlandHotkeys.isSupported()) {
    hyprland = new HyprlandHotkeys();
    console.log('[oystercatcher] Hyprland detected: bridging global shortcuts to keybinds');
  }
  const applyHotkeys = (hotkeys, onError) => {
    const run = applyHotkeysChain.then(async () => {
      if (quitting) return [];
      const failures = registerHotkeys({ hotkeys, ...hotkeyHandlers });
      if (hyprland) {
        // Only pass shortcuts the portal accepted; the bridge unbinds the previous
        // set first and reports its own failures (conflicts, unsupported keys).
        const ok = {};
        const failed = new Set(failures.map((f) => f.name));
        for (const name of HOTKEY_NAMES) {
          if (!failed.has(name)) ok[name] = hotkeys?.[name] ?? '';
        }
        failures.push(...await hyprland.sync(ok, { labels: HOTKEY_LABELS }));
      }
      if (onError) for (const f of failures) onError(f.message);
      return failures;
    });
    applyHotkeysChain = run.catch(() => {});
    return run;
  };
  await applyHotkeys(cfg.hotkeys, (msg) =>
    toast.show({ kind: 'error', title: 'Hotkey error', body: msg, ttl: 10000 }));
  if (hyprland) {
    hyprland.watchConfigReload(() => {
      console.log('[oystercatcher] Hyprland config reloaded: re-applying hotkeys');
      applyHotkeys(cfg.hotkeys, (msg) => console.warn('[oystercatcher] hotkey re-apply:', msg))
        .catch((e) => console.warn('[oystercatcher] hotkey re-apply failed:', e.message));
    });
  }

  settingsWindow = new SettingsWindow({
    getHotkeys: () => ({ ...cfg.hotkeys }),
    getDefaults: () => defaultHotkeys(cfg.platform),
    getModel: () => publicModelSettings(cfg.model),
    onProbeModel: async ({ model, apiKey, listModels }) => {
      const check = validateModelSettings({ ...model, provider: 'custom' });
      if (!check.ok) return { ok: false, message: check.errors[0].message };
      // Never send the stored key to a different endpoint. Only reuse it when
      // the probe URL normalises to the same base URL it was saved for.
      const key = resolveProbeKey({
        explicitKey: apiKey,
        storedKey: cfg.model?.apiKey,
        storedBaseUrl: cfg.model?.baseUrl,
        targetBaseUrl: check.value.baseUrl,
      });
      if (listModels) {
        try {
          const models = await listRemoteModels({
            baseUrl: check.value.baseUrl, apiKey: key,
          });
          return { ok: true, models };
        } catch (err) {
          return { ok: false, message: err?.message ?? String(err) };
        }
      }
      return testRemoteConnection({
        baseUrl: check.value.baseUrl, apiKey: key, model: check.value.model,
      });
    },
    onSave: async ({ hotkeys, model, apiKey }) => {
      const prevLlm = resolveLlm(cfg.model);
      // Try the new bindings first; roll back to the previous ones on conflict.
      const failures = await applyHotkeys(hotkeys);
      if (failures.length) {
        await applyHotkeys(cfg.hotkeys);
        return {
          ok: false,
          errors: failures.map((f) => ({ name: f.name, message: f.message })),
        };
      }
      // apiKey === null means the user didn't edit the key: keep it only if the
      // endpoint is unchanged. Never write an env-provided key to settings.json;
      // when unchanged, omitting apiKey from the patch preserves any key that
      // was already persisted there.
      const prevBase = normalizeBaseUrl(cfg.model?.baseUrl);
      const nextBase = normalizeBaseUrl(model.baseUrl);
      const prevProvider = cfg.model?.provider === 'custom' ? 'custom' : 'local';
      const modelChanged = model.provider !== prevProvider
        || nextBase !== prevBase
        || model.model !== String(cfg.model?.model ?? '').trim();
      const { key: nextKey, patch: keyPatch } = resolveSavedKey({
        explicitKey: apiKey,
        storedKey: cfg.model?.apiKey,
        prevBaseUrl: cfg.model?.baseUrl,
        nextBaseUrl: model.baseUrl,
      });
      const nextModel = {
        provider: model.provider,
        baseUrl: model.baseUrl,
        model: model.model,
        apiKey: nextKey,
      };
      const nextLlm = resolveLlm(nextModel);
      const settingsPatch = { hotkeys };
      if (modelChanged || apiKey !== null) {
        settingsPatch.model = {
          provider: model.provider,
          baseUrl: model.baseUrl,
          model: model.model,
          ...(keyPatch !== undefined ? { apiKey: keyPatch } : {}),
        };
      }
      try {
        saveSettings(cfg.settingsPath, settingsPatch);
      } catch (e) {
        await applyHotkeys(cfg.hotkeys);
        return { ok: false, errors: [{ name: '_', message: `Could not write settings: ${e.message}` }] };
      }
      cfg.hotkeys = { ...cfg.hotkeys, ...hotkeys };
      cfg.model = nextModel;
      if (prevLlm.provider !== 'custom' && nextLlm.provider === 'custom') {
        await supervisor.stop();
        console.log(`[oystercatcher] model provider: custom ${nextLlm.model} @ ${nextLlm.baseUrl}`);
      } else if (prevLlm.provider === 'custom' && nextLlm.provider === 'local') {
        console.log(`[oystercatcher] model provider: local ${nextLlm.model}`);
        ensureLocalServer();
      } else if (nextLlm.provider === 'custom') {
        console.log(`[oystercatcher] model provider: custom ${nextLlm.model} @ ${nextLlm.baseUrl}`);
      }
      const modelInfo = nextLlm.provider === 'custom'
        ? `${nextLlm.model} @ ${nextLlm.baseUrl}`
        : `local ${nextLlm.model}`;
      toast.show({
        kind: 'info',
        title: 'Settings saved',
        body: `${modelInfo} · ${cfg.hotkeys.toggle || 'not set'} talk · ` +
          `${cfg.hotkeys.newSession || 'not set'} new session · ` +
          `${cfg.hotkeys.transcribe || 'not set'} transcribe`,
        ttl: 7000,
      });
      return { ok: true, hotkeys: { ...cfg.hotkeys }, model: publicModelSettings(cfg.model) };
    },
  });

  // Dev mode: `electron . --settings` opens the settings panel at startup
  // (otherwise click the tray bird or use the tray menu's Settings… item).
  if (process.argv.includes('--settings')) settingsWindow.show(tray.getBounds());

  const llm = resolveLlm(cfg.model);
  console.log(
    `[oystercatcher] config: platform=${cfg.platform} audit=${cfg.auditLogPath} ` +
    `model=${llm.provider === 'custom' ? `${llm.model}@${llm.baseUrl}` : 'local'}`,
  );
  if (llm.provider === 'custom') {
    if (llm.configured) {
      toast.show({
        kind: 'info', title: 'Custom model',
        body: `${llm.model} @ ${llm.baseUrl}`, ttl: 6000,
      });
    } else {
      toast.show({
        kind: 'error', title: 'Custom model not configured',
        body: `${llm.error} Open the bird panel → Model.`, ttl: 10000,
      });
    }
  }
  await audioHost.waitForReady(20000);
  console.log('[oystercatcher] audio host ready');
  await asrReady;

  const serverReady = ensureLocalServer();

  // Dev mode: `electron . --simulate [path/to.wav]` runs one full turn
  // (ASR + text model + toast + bird states) without the mic.
  const ai = process.argv.indexOf('--simulate');
  if (ai !== -1) {
    const arg = process.argv[ai + 1];
    const wav = arg && !arg.startsWith('--') ? arg : DEFAULT_SIM_WAV;
    await serverReady;
    await asrReady;
    const modelReady = resolveLlm(cfg.model).provider === 'custom'
      ? resolveLlm(cfg.model).configured
      : supervisor.status === 'ready';
    if (modelReady && transcriber.ready) {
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

app.on('before-quit', (e) => {
  if (quitting) return;
  quitting = true;
  e.preventDefault();
  try { hyprland?.dispose(); } catch { /* noop */ }
  unregisterHotkeys();
  try { settingsWindow?.destroy(); } catch { /* noop */ }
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
