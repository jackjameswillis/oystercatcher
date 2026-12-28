// Small frameless passive toast (top-center) for status/reply/error cards.
// Linux Wayland: uses a tiny gjs/GTK3 override-redirect POPUP helper under
// XWayland (top-center position, never takes focus, click-through) because
// Electron toplevels cannot position themselves on Wayland and steal focus
// when mapped. Other platforms (and Wayland fallback without gjs): a mapped-
// once, transparent, focusable:false, click-through Electron window whose
// renderer shows/hides the card without remapping.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BrowserWindow, screen } from 'electron';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HELPER = path.join(__dirname, '..', 'helpers', 'toast-wayland.mjs');

const WIDTH = 400;
const HEIGHT = 170;
const TOP_MARGIN = 14;

function isWayland() {
  return process.platform === 'linux'
    && (!!process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland');
}

function findGjs() {
  const candidates = [];
  if (process.env.OYSTER_GJS) candidates.push(process.env.OYSTER_GJS);
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, 'gjs'));
  }
  candidates.push('/usr/bin/gjs', '/usr/local/bin/gjs');
  for (const p of candidates) {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch { /* keep looking */ }
  }
  return null;
}

export class Toast {
  constructor() {
    this.win = null;
    this.timer = null;
    this.pending = null;
    this.loaded = false;
    this.mode = null; // 'helper' | 'window'
    this.helper = null;
    this.helperReady = false;
    this.helperQueue = [];
    this.helperFailed = false;
    this.lastPayload = null;
  }

  // Start the helper / map the fallback window eagerly at app startup so no
  // toast event later has to map a window.
  init() {
    if (this.mode) return;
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
    if (this.mode === 'window') return this.win;
    if (this.win && !this.win.isDestroyed()) return this.win;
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
      this.loaded = true;
      if (this.pending) {
        const p = this.pending;
        this.pending = null;
        if (!win.isDestroyed()) win.webContents.send('toast', p);
      }
      // Map once (transparent/empty). Never mapped again on toast events.
      try { win.showInactive(); } catch { /* noop */ }
    });
    win.loadFile(path.join(__dirname, '..', 'renderer', 'toast.html'));
    return win;
  }

  _sendWindow(payload) {
    const win = this._ensureWindow();
    if (!this.loaded) {
      this.pending = payload;
      return;
    }
    if (!win.isDestroyed()) win.webContents.send('toast', payload);
  }

  _send(payload) {
    this.lastPayload = payload;
    if (!this.mode) this.init();
    if (this.mode === 'helper' && this.helper) {
      if (this.helperReady) this._writeHelper(payload);
      else this.helperQueue.push(payload);
      return;
    }
    this._sendWindow(payload);
  }

  show({ title, body, kind = 'info', ttl = 6000 }) {
    clearTimeout(this.timer);
    this._send({ action: 'show', title, body, kind, streaming: false });
    if (ttl > 0) this.timer = setTimeout(() => this.hide(), ttl);
  }

  // Progressive update while the final reply is streaming in.
  stream({ title, body, kind = 'info', ttl = 15000 }) {
    clearTimeout(this.timer);
    this._send({ action: 'show', title, body, kind, streaming: true });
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
