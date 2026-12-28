// Clipboard write that works on GNOME Wayland background apps.
// Electron's clipboard.writeText() uses wl_data_device.set_selection, which needs
// a focused window/input serial; from a tray app it is silently dropped. On
// Wayland we therefore pipe through `wl-copy` (wl-clipboard), falling back to
// Electron's clipboard on X11/macOS/Windows (or if wl-copy is unavailable).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

function isWaylandSession() {
  return process.platform === 'linux'
    && (!!process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland');
}

export function findWlCopy() {
  const candidates = [];
  if (process.env.OYSTER_WL_COPY) candidates.push(process.env.OYSTER_WL_COPY);
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, 'wl-copy'));
  }
  candidates.push(
    path.join(os.homedir(), '.local', 'bin', 'wl-copy'),
    '/usr/bin/wl-copy',
    '/usr/local/bin/wl-copy',
  );
  for (const p of candidates) {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch { /* keep looking */ }
  }
  return null;
}

function copyWithWlCopy(bin, text) {
  return new Promise((resolve, reject) => {
    // stdio must not keep pipes open: wl-copy forks a background owner process
    // which would inherit them and delay Node's close event until timeout.
    const child = spawn(bin, [], { stdio: ['pipe', 'ignore', 'ignore'] });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* noop */ }
      reject(new Error('wl-copy timed out'));
    }, 4000);
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`wl-copy exited ${signal ? `signal ${signal}` : `code ${code}`}`));
    });
    child.stdin.on('error', () => { /* noop */ });
    child.stdin.end(text);
  });
}

export async function writeClipboard(text) {
  if (isWaylandSession()) {
    const bin = findWlCopy();
    if (bin) {
      try {
        await copyWithWlCopy(bin, text);
        return 'wl-copy';
      } catch (err) {
        console.warn('[oystercatcher] wl-copy failed, falling back to Electron clipboard:', err.message);
      }
    } else {
      console.warn(
        '[oystercatcher] wl-copy not found (install wl-clipboard); ' +
        'falling back to Electron clipboard (may not reach the Wayland clipboard)',
      );
    }
  }
  const { clipboard } = await import('electron');
  await clipboard.writeText(text);
  return 'electron';
}
