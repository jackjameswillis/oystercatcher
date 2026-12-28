// Settings panel: a small frameless window opened by clicking the tray bird
// (or "Settings…" in the tray menu). Two tabs: global hotkeys and the text
// model provider (local bundled model or a custom OpenAI-compatible endpoint).
// app.js owns registration + persistence via the onSave/probe callbacks.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserWindow, ipcMain, screen } from 'electron';
import { HOTKEY_NAMES, validateHotkeys } from '../helpers/accelerators.mjs';
import { validateModelSettings } from './llm.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WIDTH = 404;
const HEIGHT = 440;

function isWayland() {
  return process.platform === 'linux'
    && (!!process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland');
}

export class SettingsWindow {
  constructor({ getHotkeys, getDefaults, getModel, onSave, onProbeModel }) {
    this.getHotkeys = getHotkeys;
    this.getDefaults = getDefaults;
    this.getModel = getModel;
    this.onSave = onSave;
    this.onProbeModel = onProbeModel;
    this.win = null;
    this.anchor = null;

    this._onReady = (ev) => {
      if (!this._fromWin(ev)) return;
      ev.sender.send('settings:state', this._state());
    };
    this._onSave = async (ev, payload) => {
      if (!this._fromWin(ev)) return;
      const input = payload?.hotkeys ?? {};
      const hotkeys = {};
      for (const name of HOTKEY_NAMES) {
        const v = typeof input[name] === 'string' ? input[name].trim() : '';
        hotkeys[name] = v;
      }
      const modelCheck = validateModelSettings(payload?.model ?? {});
      const apiKey = typeof payload?.apiKey === 'string' ? payload.apiKey : null;
      const errors = validateHotkeys(hotkeys);
      for (const e of modelCheck.errors) {
        errors.push({ name: `model.${e.field}`, message: e.message });
      }
      let result;
      if (errors.length) {
        result = { ok: false, errors };
      } else {
        try {
          result = await this.onSave({ hotkeys, model: modelCheck.value, apiKey });
        } catch (err) {
          result = { ok: false, errors: [{ name: '_', message: err?.message ?? String(err) }] };
        }
      }
      if (!ev.sender.isDestroyed()) ev.sender.send('settings:result', result);
    };
    this._onProbe = async (ev, payload) => {
      if (!this._fromWin(ev)) return { ok: false, message: 'Invalid window.' };
      if (!this.onProbeModel) return { ok: false, message: 'Not available.' };
      try {
        return await this.onProbeModel(payload ?? {});
      } catch (err) {
        return { ok: false, message: err?.message ?? String(err) };
      }
    };
    this._onResize = (ev, height) => {
      if (!this._fromWin(ev)) return;
      const h = Math.round(Number(height));
      if (!Number.isFinite(h) || h <= 0) return;
      this.win.setContentSize(WIDTH, Math.max(280, Math.min(640, h)));
      if (!isWayland()) this._position();
    };
    this._onClose = (ev) => {
      if (this._fromWin(ev)) this.hide();
    };
    ipcMain.on('settings:ready', this._onReady);
    ipcMain.on('settings:save', this._onSave);
    ipcMain.on('settings:resize', this._onResize);
    ipcMain.on('settings:close', this._onClose);
    ipcMain.handle('settings:probe-model', this._onProbe);
  }

  _fromWin(ev) {
    return !!this.win && !this.win.isDestroyed() && ev.sender === this.win.webContents;
  }

  _state() {
    return {
      hotkeys: this.getHotkeys(),
      defaults: this.getDefaults(),
      platform: process.platform,
      model: this.getModel ? this.getModel() : null,
    };
  }

  toggle(bounds) {
    const visible = !!this.win && !this.win.isDestroyed() && this.win.isVisible();
    if (visible) {
      this.hide();
      return;
    }
    this.show(bounds);
  }

  show(anchor) {
    if (anchor) this.anchor = anchor;
    if (!this.win || this.win.isDestroyed()) {
      this._create();
      return;
    }
    this._position();
    this.win.show();
    this.win.focus();
    this.win.webContents.send('settings:state', this._state());
  }

  hide() {
    if (this.win && !this.win.isDestroyed()) this.win.hide();
  }

  destroy() {
    ipcMain.removeListener('settings:ready', this._onReady);
    ipcMain.removeListener('settings:save', this._onSave);
    ipcMain.removeListener('settings:resize', this._onResize);
    ipcMain.removeListener('settings:close', this._onClose);
    ipcMain.removeHandler('settings:probe-model');
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
  }

  _create() {
    const win = new BrowserWindow({
      width: WIDTH,
      height: HEIGHT,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      show: false,
      hasShadow: true,
      title: 'Oystercatcher Settings',
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    this.win = win;
    win.loadFile(path.join(__dirname, '..', 'renderer', 'settings.html'));
    win.once('ready-to-show', () => {
      this._position();
      win.show();
      win.focus();
    });
    // Deliberately no hide-on-blur: moving the cursor toward the panel (or
    // compositor focus quirks on Wayland) must never make it disappear. Close
    // it with Esc, the ✕ button, Cancel, Save, or the tray bird toggle.
    win.on('closed', () => {
      if (this.win === win) this.win = null;
    });
  }

  // Place the panel below the tray icon (above it when the tray sits at the
  // bottom of the screen), clamped to the display's work area.
  _position() {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    if (isWayland()) return; // compositor places toplevels; Electron cannot position them
    const { width: w, height: h } = win.getBounds();
    const anchor = this.anchor;
    const display = anchor && anchor.width > 0
      ? screen.getDisplayNearestPoint({ x: Math.round(anchor.x), y: Math.round(anchor.y) })
      : screen.getPrimaryDisplay();
    const wa = display.workArea;
    let x = Math.round(wa.x + (wa.width - w) / 2);
    let y = Math.round(wa.y + (wa.height - h) / 2);
    if (anchor && anchor.width > 0) {
      x = Math.round(anchor.x + anchor.width / 2 - w / 2);
      y = Math.round(anchor.y + anchor.height + 8);
      if (y + h > wa.y + wa.height) y = Math.round(anchor.y - h - 8);
    }
    x = Math.max(wa.x + 8, Math.min(x, wa.x + wa.width - w - 8));
    y = Math.max(wa.y + 8, Math.min(y, wa.y + wa.height - h - 8));
    win.setPosition(x, y, false);
  }
}
