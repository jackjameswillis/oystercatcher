// Hyprland global-hotkey bridge.
//
// Electron's globalShortcut on Wayland goes through the XDG GlobalShortcuts
// portal. Under Hyprland, xdg-desktop-portal-hyprland registers the app's
// shortcuts with Hyprland (visible in `hyprctl globalshortcuts`) but does not
// bind any keys itself — the user is expected to add
// `bind = ..., global, <app>:<id>` lines to their Hyprland config. This bridge
// does that automatically: after Electron registers a shortcut, it finds the
// matching portal shortcut id and binds the key combination to it at runtime
// via Hyprland's Lua API (`hl.bind(... hl.dsp.global(...))`). Binds are removed
// again when shortcuts change or the app quits, and re-applied after a
// Hyprland config reload (which drops runtime binds).
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { APP_ID } from './desktopentry.js';

// Electron accelerator key token → Hyprland/XKB keysym name.
const HYPR_KEY_NAMES = {
  Space: 'SPACE', Return: 'RETURN', Enter: 'RETURN', Tab: 'TAB', Backspace: 'BACKSPACE', Delete: 'DELETE',
  Insert: 'INSERT', Up: 'UP', Down: 'DOWN', Left: 'LEFT', Right: 'RIGHT',
  Home: 'HOME', End: 'END', PageUp: 'PRIOR', PageDown: 'NEXT', Esc: 'ESCAPE',
  Escape: 'ESCAPE', PrintScreen: 'PRINT', Plus: 'PLUS',
  ';': 'SEMICOLON', '=': 'EQUAL', ',': 'COMMA', '-': 'MINUS', '.': 'PERIOD',
  '/': 'SLASH', '`': 'GRAVE', '[': 'BRACKETLEFT', '\\': 'BACKSLASH',
  ']': 'BRACKETRIGHT', "'": 'APOSTROPHE',
  capslock: 'CAPS_LOCK', numlock: 'NUM_LOCK', scrolllock: 'SCROLL_LOCK',
  numdec: 'KP_DECIMAL', numadd: 'KP_ADD', numsub: 'KP_SUBTRACT',
  nummult: 'KP_MULTIPLY', numdiv: 'KP_DIVIDE',
  volumeup: 'XF86AUDIORAISEVOLUME', volumedown: 'XF86AUDIOLOWERVOLUME',
  volumemute: 'XF86AUDIOMUTE', medianexttrack: 'XF86AUDIONEXT',
  mediaprevioustrack: 'XF86AUDIOPREV', mediastop: 'XF86AUDIOSTOP',
  mediaplaypause: 'XF86AUDIOPLAY',
};

// Hyprland modifier bitmask (SHIFT=1, CAPS=2, CTRL=4, ALT=8, SUPER=64).
const MOD_TOKENS = {
  ctrl: { token: 'CTRL', bit: 4 },
  control: { token: 'CTRL', bit: 4 },
  commandorcontrol: { token: 'CTRL', bit: 4 },
  cmdorctrl: { token: 'CTRL', bit: 4 },
  alt: { token: 'ALT', bit: 8 },
  option: { token: 'ALT', bit: 8 },
  shift: { token: 'SHIFT', bit: 1 },
  super: { token: 'SUPER', bit: 64 },
  meta: { token: 'SUPER', bit: 64 },
  cmd: { token: 'SUPER', bit: 64 },
  command: { token: 'SUPER', bit: 64 },
};

// Convert an Electron accelerator ("Ctrl+Shift+A") into a Hyprland bind spec:
// { keys: "CTRL + SHIFT + A", modmask, key }. Returns null when the token is
// not supported for Hyprland binds.
export function acceleratorToHyprBind(accel) {
  if (typeof accel !== 'string' || !accel.trim()) return null;
  const parts = accel.split('+').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  const rawKey = parts.pop();
  const mods = [];
  let modmask = 0;
  for (const raw of parts) {
    const info = MOD_TOKENS[raw.toLowerCase()];
    if (!info) return null;
    if (!mods.includes(info.token)) {
      mods.push(info.token);
      modmask |= info.bit;
    }
  }
  let key;
  if (/^[a-z0-9]$/i.test(rawKey)) key = rawKey.toUpperCase();
  else if (/^f(?:[1-9]|1[0-9]|2[0-4])$/i.test(rawKey)) key = rawKey.toUpperCase();
  else key = HYPR_KEY_NAMES[rawKey] ?? HYPR_KEY_NAMES[rawKey.toLowerCase()];
  if (!key) return null;
  return { keys: [...mods, key].join(' + '), modmask, key };
}

// Find the portal shortcut id for `accel` in `hyprctl -j globalshortcuts` output.
// Electron registers ids of the form "<hash>-<accelerator>" and descriptions
// like "Oystercatcher shortcut: <accelerator>".
export function findPortalShortcut(shortcuts, appId, accel) {
  const prefix = `${appId}:`;
  const suffix = `-${accel}`.toLowerCase();
  const bare = accel.toLowerCase();
  for (const entry of shortcuts ?? []) {
    const name = typeof entry?.name === 'string' ? entry.name : '';
    if (!name.startsWith(prefix)) continue;
    const id = name.slice(prefix.length);
    const lower = id.toLowerCase();
    const desc = typeof entry?.description === 'string' ? entry.description.toLowerCase() : '';
    if (lower.endsWith(suffix) || desc === bare || desc.endsWith(`: ${bare}`)) return id;
  }
  return null;
}

// Is there an existing Hyprland bind on the same combo that is not ours?
export function findBindConflict(binds, { modmask, key }, ownPrefix = 'Oystercatcher') {
  const keyUpper = key.toUpperCase();
  for (const b of binds ?? []) {
    if (Number(b?.modmask) !== modmask) continue;
    if (String(b?.key ?? '').toUpperCase() !== keyUpper) continue;
    if (b?.catch_all) continue;
    const desc = typeof b?.description === 'string' ? b.description : '';
    if (desc.startsWith(ownPrefix)) continue; // our own dynamic bind
    return b;
  }
  return null;
}

export function hyprEventSocketPath(env = process.env) {
  const sig = env.HYPRLAND_INSTANCE_SIGNATURE;
  if (!sig) return null;
  const runtime = env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`;
  const candidates = [
    path.join(runtime, 'hypr', sig, '.socket2.sock'),
    path.join('/tmp', 'hypr', sig, '.socket2.sock'),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

function defaultHyprctl(args) {
  return execFileSync('hyprctl', args, {
    encoding: 'utf8',
    timeout: 3000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class HyprlandHotkeys {
  static isSupported({ env = process.env, platform = process.platform } = {}) {
    if (platform !== 'linux' || !env.HYPRLAND_INSTANCE_SIGNATURE) return false;
    try {
      execFileSync('hyprctl', ['version'], { stdio: 'ignore', timeout: 2000 });
      return true;
    } catch {
      return false;
    }
  }

  constructor({ appId = APP_ID, run = defaultHyprctl, log = console.log } = {}) {
    this.appId = appId;
    this.run = run;
    this.log = log;
    this.active = []; // [{ name, accel, keys }]
    this.disposed = false;
    this.reloadSocket = null;
    this.reloadTimer = null;
  }

  _json(args) {
    const out = String(this.run(args) ?? '').trim();
    if (!out) return [];
    const parsed = JSON.parse(out);
    return Array.isArray(parsed) ? parsed : [];
  }

  _eval(code) {
    const out = String(this.run(['eval', code]) ?? '').trim();
    if (/^error:/im.test(out)) throw new Error(out);
  }

  _unbindActive() {
    for (const entry of this.active) {
      try {
        this._eval(`hl.unbind(${JSON.stringify(entry.keys)})`);
      } catch (e) {
        this.log(`[oystercatcher] hyprland unbind failed (${entry.keys}): ${e.message}`);
      }
    }
    this.active = [];
  }

  // Bind the given Electron shortcuts (already registered with globalShortcut)
  // as Hyprland runtime binds. Any previous binds from this bridge are removed
  // first. Returns failures in the same shape as registerHotkeys().
  //
  // Electron's globalShortcut.register() returns before the portal's
  // BindShortcuts request resolves, so wait (asynchronously — the main process
  // event loop must stay free to service D-Bus) for newly registered shortcuts
  // to show up in `hyprctl globalshortcuts`.
  async sync(hotkeys, { labels = {}, portalTimeoutMs = 2500 } = {}) {
    if (this.disposed) return [];
    this._unbindActive();
    const failures = [];
    let portalShortcuts;
    let binds;
    try {
      portalShortcuts = this._json(['-j', 'globalshortcuts']);
      binds = this._json(['-j', 'binds']);
    } catch (e) {
      for (const [name, accel] of Object.entries(hotkeys ?? {})) {
        if (!accel) continue;
        failures.push({
          name, accel,
          message: `Hyprland hotkey bridge unavailable (${e.message})`,
        });
      }
      return failures;
    }

    const planned = [];
    const seen = new Set();
    for (const [name, accel] of Object.entries(hotkeys ?? {})) {
      if (!accel) continue;
      const parsed = acceleratorToHyprBind(accel);
      if (!parsed) {
        failures.push({
          name, accel,
          message: `"${accel}" can't be bound in Hyprland (use Ctrl/Alt/Super/Shift plus a key)`,
        });
        continue;
      }
      if (seen.has(parsed.keys)) {
        failures.push({ name, accel, message: `"${accel}" is already used by another action` });
        continue;
      }
      const conflict = findBindConflict(binds, parsed);
      if (conflict) {
        const who = conflict.description ? ` by "${conflict.description}"` : '';
        failures.push({ name, accel, message: `"${accel}" is already bound in Hyprland${who}` });
        continue;
      }
      seen.add(parsed.keys);
      planned.push({ name, accel, parsed, id: null });
    }

    const lookup = () => {
      for (const item of planned) {
        if (!item.id) item.id = findPortalShortcut(portalShortcuts, this.appId, item.accel);
      }
    };
    lookup();
    const deadline = Date.now() + portalTimeoutMs;
    while (planned.some((p) => !p.id) && Date.now() < deadline) {
      await sleep(Math.min(80, Math.max(1, deadline - Date.now())));
      try {
        portalShortcuts = this._json(['-j', 'globalshortcuts']);
      } catch { /* keep polling until the deadline */ }
      lookup();
    }
    if (this.disposed) return [];

    const next = [];
    for (const item of planned) {
      if (!item.id) {
        failures.push({
          name: item.name, accel: item.accel,
          message: `"${item.accel}" was registered with the portal but not exposed to Hyprland`,
        });
        continue;
      }
      const globalName = `${this.appId}:${item.id}`;
      const description = `Oystercatcher: ${labels[item.name] ?? item.name}`;
      const code = `hl.bind(${JSON.stringify(item.parsed.keys)}, hl.dsp.global(${JSON.stringify(globalName)}), { description = ${JSON.stringify(description)} })`;
      try {
        this._eval(code);
        next.push({ name: item.name, accel: item.accel, keys: item.parsed.keys });
        this.log(`[oystercatcher] hyprland bind: ${item.parsed.keys} → ${globalName}`);
      } catch (e) {
        failures.push({
          name: item.name, accel: item.accel,
          message: `Hyprland rejected "${item.accel}": ${e.message}`,
        });
      }
    }
    this.active = next;
    return failures;
  }

  // Hyprland's config reload drops runtime binds; re-run `onReload` when that
  // happens so the app can re-register + re-bind its shortcuts.
  watchConfigReload(onReload) {
    const sockPath = hyprEventSocketPath();
    if (!sockPath) return false;
    let buf = '';
    const connect = () => {
      if (this.disposed) return;
      const sock = net.createConnection(sockPath);
      this.reloadSocket = sock;
      sock.setEncoding('utf8');
      sock.on('data', (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line.startsWith('configreloaded>>')) {
            try { onReload(); } catch (e) { this.log('[oystercatcher] hyprland reload handler error:', e.message); }
          }
        }
      });
      sock.on('error', () => {});
      sock.on('close', () => {
        if (this.reloadSocket === sock) this.reloadSocket = null;
        if (this.disposed) return;
        this.reloadTimer = setTimeout(connect, 1000);
        this.reloadTimer.unref?.();
      });
    };
    connect();
    return true;
  }

  dispose() {
    this.disposed = true;
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    this.reloadTimer = null;
    try { this.reloadSocket?.destroy(); } catch { /* noop */ }
    this.reloadSocket = null;
    this._unbindActive();
  }
}
