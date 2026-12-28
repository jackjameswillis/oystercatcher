// Tray bird: swaps pixel-art frames on agent state changes.
// THINKING alternates closed/open beak; new-session flaps the wings briefly.
// Clicking the bird opens the hotkey settings panel (macOS menu bar, Windows
// and supported Linux trays); right-click / the tray menu carries the rest.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Tray, Menu, nativeImage } from 'electron';
import { STATE } from './agent.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIRD_DIR = path.join(__dirname, '..', '..', 'assets', 'bird');

const FRAME = {
  [STATE.IDLE]: 'idle.png',
  [STATE.LISTENING]: 'listening.png',
  [STATE.PROCESSING]: 'thinking.png',
};

const TIP = {
  [STATE.IDLE]: 'Oystercatcher — standing by',
  [STATE.LISTENING]: 'Oystercatcher — listening…',
  [STATE.PROCESSING]: 'Oystercatcher — thinking…',
};

// Continuous two-frame animation per agent state.
const STATE_ANIM = {
  [STATE.PROCESSING]: ['thinking.png', 'thinking-open.png'],
};
const STATE_ANIM_INTERVAL_MS = 200;

const FLAP_FRAMES = ['new-session-1.png', 'new-session-2.png'];
const FLAP_TICKS = 12;
const FLAP_INTERVAL_MS = 140;

export class TrayBird {
  constructor({ onSettings, onNewSession, onSimulate, onQuit }) {
    this.state = STATE.IDLE;
    this.animTimer = null;
    this.flapTimer = null;
    this.tray = new Tray(this._icon(FRAME[STATE.IDLE]));
    this.tray.setToolTip(TIP[STATE.IDLE]);
    this.menu = Menu.buildFromTemplate([
      { label: 'Oystercatcher', enabled: false },
      { type: 'separator' },
      { label: 'Hotkeys…', click: () => onSettings?.() },
      { label: 'New session', click: onNewSession },
      { label: 'Simulate turn (dev)', click: onSimulate },
      { type: 'separator' },
      { label: 'Quit', click: onQuit },
    ]);
    if (process.platform === 'darwin') {
      // macOS: left-click opens the hotkey panel, right-click shows the menu.
      // (setContextMenu would make every click open the menu instead.)
      this.tray.on('click', () => onSettings?.());
      this.tray.on('right-click', () => this.tray.popUpContextMenu(this.menu));
    } else {
      // Linux (AppIndicator) always opens the menu on click; the menu's first
      // item is Hotkeys…. Windows: right-click menu, left-click panel.
      this.tray.setContextMenu(this.menu);
      this.tray.on('click', () => onSettings?.());
    }
  }

  getBounds() {
    try {
      return this.tray.getBounds();
    } catch {
      return null;
    }
  }

  _icon(file) {
    let img = nativeImage.createFromPath(path.join(BIRD_DIR, file));
    // macOS menu bar expects ~22pt images.
    if (process.platform === 'darwin') img = img.resize({ width: 22, height: 22 });
    return img;
  }

  _apply(file, tip) {
    this.tray.setImage(this._icon(file));
    this.tray.setToolTip(tip);
  }

  _stopAnim() {
    if (this.animTimer) {
      clearInterval(this.animTimer);
      this.animTimer = null;
    }
  }

  _stopFlap() {
    if (this.flapTimer) {
      clearInterval(this.flapTimer);
      this.flapTimer = null;
    }
  }

  setState(state) {
    this.state = state;
    this._stopFlap();
    this._stopAnim();
    const file = FRAME[state] ?? 'idle.png';
    const tip = TIP[state] ?? 'Oystercatcher';
    this._apply(file, tip);
    const animFrames = STATE_ANIM[state];
    if (animFrames) {
      let frame = 0;
      this.animTimer = setInterval(() => {
        frame = (frame + 1) % animFrames.length;
        this._apply(animFrames[frame], tip);
      }, STATE_ANIM_INTERVAL_MS);
    }
  }

  // Brief wing-flap animation (new session feedback); returns to current state.
  flap() {
    this._stopFlap();
    this._stopAnim();
    let tick = 0;
    this._apply(FLAP_FRAMES[0], 'Oystercatcher — new session');
    this.flapTimer = setInterval(() => {
      tick += 1;
      if (tick >= FLAP_TICKS) {
        this._stopFlap();
        this.setState(this.state);
        return;
      }
      this._apply(FLAP_FRAMES[tick % FLAP_FRAMES.length], 'Oystercatcher — new session');
    }, FLAP_INTERVAL_MS);
  }
}
