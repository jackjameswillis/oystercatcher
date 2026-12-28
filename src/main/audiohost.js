// Hidden renderer window that owns mic capture (getUserMedia + AudioWorklet).
// Main talks to it via 'cmd' messages; it replies on the channels wired up here.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserWindow, ipcMain } from 'electron';
import { EventEmitter } from 'node:events';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export class AudioHost extends EventEmitter {
  constructor() {
    super();
    this.win = null;
    this.ready = false;
  }

  create() {
    this.win = new BrowserWindow({
      show: false,
      width: 200,
      height: 120,
      x: -400, // off-screen, but a real window so capture stays live
      y: -400,
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false, // hidden window must keep the worklet running
      },
    });
    this.win.loadFile(path.join(__dirname, '..', 'renderer', 'audio-host.html'));

    ipcMain.on('audio-host-ready', () => {
      this.ready = true;
      this.emit('ready');
    });
    ipcMain.on('recording-started', (e, p) => this.emit('recording-started', p));
    ipcMain.on('recording-stopped', (e, p) => this.emit('recording-stopped', p));
    ipcMain.on('recording-error', (e, p) => this.emit('recording-error', p));
    return this.win;
  }

  send(cmd) {
    this.win?.webContents.send('cmd', cmd);
  }

  waitForReady(timeoutMs = 20000) {
    if (this.ready) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('audio host not ready')), timeoutMs);
      this.once('ready', () => { clearTimeout(t); resolve(); });
    });
  }
}
