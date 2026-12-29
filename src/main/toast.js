// Small frameless passive toast (top-center) for status/reply/error cards.
// Pick a backend at startup:
//   - Hyprland sessions: native desktop notifications via notify-send(1)
//     (Omarchy/Quickshell's notification daemon). A transparent fullscreen
//     Electron overlay gets blurred by Hyprland/Omarchy window rules (the whole
//     desktop goes hazy) and has to be closed as a window, so never use it
//     there. Streaming previews are skipped; the final reply/status is shown
//     as a normal notification (replacing the previous one).
//   - Other Linux Wayland: a tiny gjs/GTK3 override-redirect POPUP helper
//     under XWayland (top-center, never takes focus, click-through).
//   - Fallback (and macOS/Windows): a mapped-once transparent, focusable:false,
//     click-through Electron overlay whose renderer shows/hides the card.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BrowserWindow, screen } from 'electron';
import { notifySendArgs } from '../helpers/notify.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HELPER = path.join(__dirname, '..', 'helpers', 'toast-wayland.mjs');

const WIDTH = 400;
const HEIGHT = 170;
const TOP_MARGIN = 14;

function isWayland() {
  return process.platform === 'linux'
    && (!!process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland');
}

function findExecutable(name, envOverride) {
  const candidates = [];
  if (envOverride && process.env[envOverride]) candidates.push(process.env[envOverride]);
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, name));
  }
  candidates.push(path.join('/usr/bin', name), path.join('/usr/local/bin', name));
  for (const p of candidates) {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch { /* keep looking */ }
  }
  return null;
}

function findGjs() {
  return findExecutable('gjs', 'OYSTER_GJS');
}

// Is a FreeDesktop notification daemon (org.freedesktop.Notifications) on the
// session bus? If gdbus is unavailable, assume yes when notify-send exists.
function hasNotificationDaemon() {
  const gdbus = findExecutable('gdbus');
  if (!gdbus) return true;
  try {
    const r = spawnSync(gdbus, [
      'call', '--session',
      '--dest', 'org.freedesktop.Notifications',
      '--object-path', '/org/freedesktop/Notifications',
      '--method', 'org.freedesktop.Notifications.GetServerInformation',
    ], { stdio: 'ignore', timeout: 2000 });
    return !r.error && r.status === 0;
  } catch {
    return false;
  }
}

export class Toast {
  constructor() {
    this.win = null;
    this.timer = null;
    this.pending = null;
    this.loaded = false;
    this.mode = null; // 'notify' | 'helper' | 'window'
    this.helper = null;
    this.helperReady = false;
    this.helperQueue = [];
    this.helperFailed = false;
    this.lastPayload = null;
    this.notifySend = null;
    this.notifyId = null;
    this.notifyChain = Promise.resolve();
    this.notifyIcon = path.join(__dirname, '..', '..', 'assets', 'bird', 'idle.png');
  }

  // Pick the toast backend: native notifications on Hyprland, the gjs helper
  // on other Linux Wayland sessions with DISPLAY, else the Electron overlay.
  init() {
    if (this.mode) return;
    if (process.platform === 'linux' && process.env.HYPRLAND_INSTANCE_SIGNATURE) {
      const notifySend = findExecutable('notify-send', 'OYSTER_NOTIFY_SEND');
      if (notifySend && hasNotificationDaemon()) {
        this.mode = 'notify';
        this.notifySend = notifySend;
        console.log('[oystercatcher] toast mode: native notifications (notify-send)');
        return;
      }
      console.warn('[oystercatcher] Hyprland detected but no notification daemon/notify-send; using overlay');
    }
    if (!this.helperFailed && isWayland() && process.env.DISPLAY) {
      const gjs = findGjs();
      if (gjs && this._startHelper(gjs)) return;
    }
    this._ensureWindow();
  }

  _startHelper(gjs) {
    try {
      const child = spawn(gjs, ['-m', HELPER], {
        env: { ...process.env, GDK_BACKEND: 'x11' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.mode = 'helper';
      this.helper = child;
      this.helperReady = false;
      this.helperQueue = [];
      let outBuf = '';
      child.stdout.on('data', (chunk) => {
        outBuf += chunk.toString();
        let nl;
        while ((nl = outBuf.indexOf('\n')) !== -1) {
          const line = outBuf.slice(0, nl).trim();
          outBuf = outBuf.slice(nl + 1);
          if (line === 'ready') {
            this.helperReady = true;
            for (const p of this.helperQueue) this._writeHelper(p);
            this.helperQueue = [];
          }
        }
      });
      child.stderr.on('data', (chunk) => {
        const msg = chunk.toString().trim();
        if (msg) console.warn('[oystercatcher] toast helper:', msg);
      });
      child.on('error', (err) => this._helperFailed(err));
      child.on('exit', (code, signal) => {
        if (this.helper === child) this._helperFailed(
          new Error(`helper exited (${code ?? signal})`),
        );
      });
      child.stdin.on('error', () => { /* handled via exit */ });
      return true;
    } catch (err) {
      this._helperFailed(err);
      return false;
    }
  }

  _writeHelper(payload) {
    if (!this.helper?.stdin?.writable) return;
    try {
      this.helper.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch (err) {
      this._helperFailed(err);
    }
  }

  _helperFailed(err) {
    if (this.helperFailed) return;
    this.helperFailed = true;
    const child = this.helper;
    this.helper = null;
    this.mode = null;
    this.helperReady = false;
    this.helperQueue = [];
    if (child) { try { child.kill(); } catch { /* noop */ } }
    console.warn('[oystercatcher] Wayland toast helper unavailable, using Electron toast:', err?.message ?? err);
    this._ensureWindow();
    if (this.lastPayload) {
      if (this.loaded) this._sendWindow(this.lastPayload);
      else this.pending = this.lastPayload;
    }
  }

  _bounds() {
    const display = screen.getPrimaryDisplay();
    if (isWayland()) {
      // Fallback overlay: Wayland ignores client positions, so cover the
      // display and place the card top-center in CSS.
      return {
        x: display.bounds.x,
        y: display.bounds.y,
        width: display.bounds.width,
        height: display.bounds.height,
      };
    }
    const { workArea } = display;
    return {
      x: Math.round(workArea.x + (workArea.width - WIDTH) / 2),
      y: workArea.y + TOP_MARGIN,
      width: WIDTH,
      height: HEIGHT,
    };
  }

  _ensureWindow() {
    if (this.win && !this.win.isDestroyed()) {
      this.mode = 'window';
      return this.win;
    }
    // Previous overlay window was closed/crashed: forget it and recreate.
    this.win = null;
    this.loaded = false;
    this.mode = 'window';
    const opts = {
      ...this._bounds(),
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      focusable: false,
      acceptFirstMouse: false,
      hasShadow: false,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    };
    const win = new BrowserWindow(opts);
    this.win = win;
    this.loaded = false;
    try { win.setAlwaysOnTop(true, 'screen-saver'); } catch { /* noop */ }
    try { win.setFocusable(false); } catch { /* noop */ }
    try { win.setIgnoreMouseEvents(true); } catch { /* noop */ }
    win.webContents.on('did-finish-load', () => {
      if (this.win !== win || win.isDestroyed()) return;
      this.loaded = true;
      if (this.pending) {
        const p = this.pending;
        this.pending = null;
        win.webContents.send('toast', p);
      }
      this._map(win);
    });
    const forget = () => {
      if (this.win !== win) return;
      this.win = null;
      this.loaded = false;
      this.mode = null;
    };
    win.webContents.on('render-process-gone', forget);
    win.on('closed', forget);
    win.loadFile(path.join(__dirname, '..', 'renderer', 'toast.html'));
    return win;
  }

  // (Re)assert the always-on-top, click-through overlay mapping. Normally done
  // once at load; also called before each toast in case the compositor dropped
  // the mapping or the window was hidden.
  _map(win) {
    if (!win || win.isDestroyed()) return;
    try { win.setFocusable(false); } catch { /* noop */ }
    try { win.setIgnoreMouseEvents(true); } catch { /* noop */ }
    try { win.setAlwaysOnTop(true, 'screen-saver'); } catch { /* noop */ }
    if (!win.isVisible()) {
      try { win.showInactive(); } catch { /* noop */ }
      console.log('[oystercatcher] toast overlay mapped');
    }
  }

  _sendWindow(payload) {
    const win = this._ensureWindow();
    if (!win || win.isDestroyed()) return;
    this._map(win);
    if (!this.loaded) {
      this.pending = payload;
      return;
    }
    win.webContents.send('toast', payload);
  }

  // ---- native notifications (Hyprland/Omarchy) -------------------------------
  // Shell out to notify-send, serialised so replacement ids are known before
  // the next call. A failure falls back to the Electron overlay permanently.
  _notify(payload) {
    this.notifyChain = this.notifyChain
      .then(() => this._spawnNotify(payload))
      .catch(() => {});
  }

  _spawnNotify(payload) {
    if (this.mode !== 'notify' || !this.notifySend) return undefined;
    if (this._notifyFailed) return undefined;
    const args = notifySendArgs({
      title: payload.title,
      body: payload.body,
      ttl: payload.ttl ?? 6000,
      replaceId: this.notifyId,
      iconPath: fs.existsSync(this.notifyIcon) ? this.notifyIcon : null,
    });
    return new Promise((resolve) => {
      let out = '';
      let settled = false;
      const done = (ok, err) => {
        if (settled) return;
        settled = true;
        if (ok) {
          const id = out.trim();
          if (id) this.notifyId = id;
        } else {
          this._notifyFailed = true;
          console.warn(`[oystercatcher] notify-send failed (${err?.message ?? 'error'}); falling back to overlay toast`);
          this.mode = null;
          this.notifySend = null;
          this.notifyId = null;
          this._sendWindow(payload);
        }
        resolve();
      };
      let child;
      try {
        child = spawn(this.notifySend, args, { stdio: ['ignore', 'pipe', 'ignore'] });
      } catch (e) {
        done(false, e);
        return;
      }
      child.stdout.on('data', (d) => { out += d.toString(); });
      child.on('error', (e) => done(false, e));
      // 'close' fires after stdout has been drained, unlike 'exit' which can
      // race with the notification id still buffered on stdout.
      child.on('close', (code, signal) => {
        done(code === 0, new Error(signal ? `signal ${signal}` : `exit ${code}`));
      });
    });
  }

  _closeNotify() {
    const id = this.notifyId;
    this.notifyId = null;
    if (!id) return;
    const gdbus = findExecutable('gdbus');
    if (!gdbus) return;
    try {
      const child = spawn(gdbus, [
        'call', '--session',
        '--dest', 'org.freedesktop.Notifications',
        '--object-path', '/org/freedesktop/Notifications',
        '--method', 'org.freedesktop.Notifications.CloseNotification', String(id),
      ], { stdio: 'ignore' });
      child.on('error', () => {});
    } catch { /* noop */ }
  }

  _send(payload) {
    this.lastPayload = payload;
    if (!this.mode) this.init();
    if (this.mode === 'notify') {
      if (payload.action === 'hide') {
        // Queued behind pending notify-send calls so a toast shown just before
        // the hide is still closed.
        this.notifyChain = this.notifyChain
          .then(() => { if (this.mode === 'notify') this._closeNotify(); })
          .catch(() => {});
      } else if (!payload.streaming) {
        // Streaming previews are skipped: notifications appear once when final.
        this._notify(payload);
      }
      return;
    }
    if (this.mode === 'helper' && this.helper) {
      if (this.helperReady) this._writeHelper(payload);
      else this.helperQueue.push(payload);
      return;
    }
    this._sendWindow(payload);
  }

  show({ title, body, kind = 'info', ttl = 6000 }) {
    clearTimeout(this.timer);
    this._send({ action: 'show', title, body, kind, streaming: false, ttl });
    if (ttl > 0) this.timer = setTimeout(() => this.hide(), ttl);
  }

  // Progressive update while the final reply is streaming in.
  stream({ title, body, kind = 'info', ttl = 15000 }) {
    clearTimeout(this.timer);
    this._send({ action: 'show', title, body, kind, streaming: true, ttl });
    if (ttl > 0) this.timer = setTimeout(() => this.hide(), ttl);
  }

  hide() {
    clearTimeout(this.timer);
    this.timer = null;
    this._send({ action: 'hide' });
  }

  destroy() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.mode === 'notify') {
      try { this._closeNotify(); } catch { /* noop */ }
      this.notifySend = null;
      this.mode = null;
    }
    if (this.helper) {
      try { this.helper.stdin?.end(); } catch { /* noop */ }
      try { this.helper.kill(); } catch { /* noop */ }
      this.helper = null;
    }
    if (this.win && !this.win.isDestroyed()) {
      try { this.win.destroy(); } catch { /* noop */ }
    }
    this.win = null;
    this.mode = null;
  }
}
