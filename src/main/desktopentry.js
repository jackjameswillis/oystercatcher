// Ensures the GNOME/Wayland portal identity exists: Electron's globalShortcut
// portal path requires a reverse-DNS app id backed by an installed .desktop file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const APP_ID = 'org.oystercatcher.Oystercatcher';
export const DESKTOP_FILE = `${APP_ID}.desktop`;

function quoteExecArg(arg) {
  if (/^[A-Za-z0-9_/:.,=-]+$/.test(arg)) return arg;
  return `"${arg.replace(/(["\\`$])/g, '\\$1')}"`;
}

export function ensureDesktopEntry({ appPath, execPath, packaged = false }) {
  if (process.platform !== 'linux') return null;
  const dir = path.join(os.homedir(), '.local', 'share', 'applications');
  const file = path.join(dir, DESKTOP_FILE);
  const args = [execPath, appPath];
  if (!packaged) args.push('--no-sandbox');
  const content = [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Oystercatcher',
    'Comment=Voice assistant (Cohere ASR + LFM3-1.7B)',
    `Exec=${args.map(quoteExecArg).join(' ')}`,
    `Icon=${path.join(appPath, 'assets', 'bird', 'idle.png')}`,
    'Terminal=false',
    'Categories=Utility;',
    'StartupNotify=false',
    'X-Oystercatcher-Managed=true',
    '',
  ].join('\n');
  try {
    // Refresh only files we manage; leave a user-customised desktop file alone.
    if (fs.existsSync(file)) {
      const current = fs.readFileSync(file, 'utf8');
      if (!current.includes('X-Oystercatcher-Managed=true')) return file;
      if (current === content) return file;
    }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  } catch (e) {
    console.warn('[oystercatcher] could not write desktop entry:', e.message);
    return null;
  }
}
