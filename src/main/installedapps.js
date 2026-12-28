// Builds a compact "Name = launch command" hint of installed desktop apps.
// Generated once at startup and kept byte-stable in the system prompt.
// Linux parses .desktop entries; macOS/Windows use best-effort app scans.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_APPS = 15;

// ---- Linux .desktop parsing ------------------------------------------------

function parseDesktopFile(file) {
  let txt;
  try { txt = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const kv = {};
  let inEntry = false;
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      inEntry = line === '[Desktop Entry]';
      continue;
    }
    if (!inEntry) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (!(key in kv)) kv[key] = line.slice(eq + 1).trim();
  }
  return kv;
}

// First meaningful token of an Exec line → launch command.
export function parseDesktopExec(exec) {
  if (!exec) return null;
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(exec))) tokens.push(m[1] ?? m[2] ?? m[3]);
  const clean = tokens
    .map((t) => t.replace(/%[fFuUdDnNickvm]/g, '').trim())
    .filter(Boolean);
  let i = 0;
  while (i < clean.length) {
    const t = clean[i];
    if (t === 'env' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { i++; continue; }
    break;
  }
  if (i >= clean.length) return null;
  const first = clean[i];
  const base = path.basename(first);
  if (base === 'flatpak') {
    // `flatpak run [options] <app-id>` → `flatpak run <app-id>`
    for (let j = i + 1; j < clean.length; j++) {
      const t = clean[j];
      if (t === 'run' || t.startsWith('-')) continue;
      return `flatpak run ${t}`;
    }
    return null;
  }
  if (!base) return null;
  return base.replace(/\.exe$/i, '');
}

const CATEGORY_SCORES = [
  ['WebBrowser', 100],
  ['FileManager', 95],
  ['TerminalEmulator', 95],
  ['Calculator', 90],
  ['TextEditor', 90],
  ['InstantMessaging', 72],
  ['Chat', 72],
  ['Office', 66],
  ['WordProcessor', 66],
  ['Spreadsheet', 60],
  ['Presentation', 55],
  ['Development', 60],
  ['IDE', 60],
  ['Graphics', 50],
  ['ImageViewer', 50],
  ['AudioVideo', 45],
  ['Video', 45],
  ['Music', 45],
  ['Game', 30],
];

const SETTINGS_NAMES = new Set(['settings', 'system settings', 'control center', 'preferences']);
const SETTINGS_ID = /(gnome\.Settings|systemsettings|xfce4-settings-manager|mate-control-center|lxqt-config|org\.kde\.systemsettings)/i;

function scoreDesktopApp(kv, fileName) {
  const name = kv.Name || '';
  const cats = (kv.Categories || '').split(';').map((c) => c.trim()).filter(Boolean);
  if (cats.includes('Settings') && fileMatchSettings(kv, fileName, name)) return 85;
  let score = 0;
  for (const c of cats) {
    const found = CATEGORY_SCORES.find(([cat]) => cat === c);
    if (found) score = Math.max(score, found[1]);
  }
  return score;
}

function fileMatchSettings(kv, fileName, name) {
  return SETTINGS_NAMES.has(name.toLowerCase()) || SETTINGS_ID.test(fileName || '');
}

function linuxApps({ home = os.homedir() } = {}) {
  const dirs = [
    path.join(home, '.local/share/applications'),
    path.join(home, '.local/share/flatpak/exports/share/applications'),
    '/var/lib/flatpak/exports/share/applications',
    '/var/lib/snapd/desktop/applications',
    '/usr/local/share/applications',
    '/usr/share/applications',
  ];
  const byName = new Map();
  for (const dir of dirs) {
    let files;
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.desktop')); } catch { continue; }
    for (const file of files) {
      const full = path.join(dir, file);
      const kv = parseDesktopFile(full);
      if (!kv) continue;
      if (kv.Type && kv.Type !== 'Application') continue;
      if ((kv.NoDisplay || '').toLowerCase() === 'true') continue;
      if ((kv.Hidden || '').toLowerCase() === 'true') continue;
      if ((kv.Terminal || '').toLowerCase() === 'true') continue;
      if (kv['X-Oystercatcher-Managed'] === 'true') continue;
      const name = (kv.Name || '').trim();
      if (!name || /oystercatcher/i.test(name) || /oystercatcher/i.test(kv.Exec || '')) continue;
      const cmd = parseDesktopExec(kv.Exec || '');
      if (!name || !cmd) continue;
      const score = scoreDesktopApp(kv, file);
      if (score <= 0) continue;
      const key = name.toLowerCase();
      const existing = byName.get(key);
      if (!existing || score > existing.score) {
        byName.set(key, { name, cmd, score, cats: kv.Categories || '' });
      }
    }
  }
  // Deprioritize sub-apps of an Office suite (e.g. "LibreOffice 26.8 Calc").
  const officeNames = [...byName.values()]
    .filter((a) => a.cats.includes('Office'))
    .map((a) => a.name);
  for (const app of byName.values()) {
    if (officeNames.some((n) => n !== app.name && app.name.startsWith(`${n} `))) {
      app.score -= 25;
    }
  }
  return [...byName.values()];
}

// ---- macOS .app scan (best-effort) -----------------------------------------

function macApps({ home = os.homedir() } = {}) {
  const scans = [
    { dir: path.join(home, 'Applications'), score: 100 },
    { dir: '/Applications', score: 90 },
    { dir: '/System/Applications/Utilities', score: 75 },
    { dir: '/System/Applications', score: 60 },
  ];
  const byName = new Map();
  for (const { dir, score } of scans) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (!ent.isDirectory() || !ent.name.endsWith('.app')) continue;
      const name = ent.name.slice(0, -4).trim();
      if (!name || name.startsWith('.') || /oystercatcher/i.test(name)) continue;
      const key = name.toLowerCase();
      if (!byName.has(key)) {
        byName.set(key, { name, cmd: `open -a "${name}"`, score });
      }
    }
  }
  return [...byName.values()];
}

// ---- Windows Start Menu scan (best-effort) ---------------------------------

const WIN_SKIP = /(uninstall|readme|help|documentation|release notes|licen[cs]e|website|homepage)/i;

function windowsApps({ env = process.env } = {}) {
  const roots = [];
  if (env.APPDATA) {
    roots.push({ dir: path.join(env.APPDATA, 'Microsoft/Windows/Start Menu/Programs'), score: 80 });
  }
  if (env.ProgramData) {
    roots.push({ dir: path.join(env.ProgramData, 'Microsoft/Windows/Start Menu/Programs'), score: 70 });
  }
  const byName = new Map();
  const walk = (dir, depth, score) => {
    if (depth > 3) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) { walk(full, depth + 1, score); continue; }
      if (!ent.name.toLowerCase().endsWith('.lnk')) continue;
      const name = ent.name.slice(0, -4).trim();
      if (!name || name.startsWith('.') || WIN_SKIP.test(name) || /oystercatcher/i.test(name)) continue;
      const key = name.toLowerCase();
      if (byName.has(key)) continue;
      byName.set(key, { name, cmd: `Start-Process "${full}"`, score });
    }
  };
  for (const { dir, score } of roots) walk(dir, 0, score);
  return [...byName.values()];
}

// ---- public API ------------------------------------------------------------

export function collectInstalledApps({
  platform = process.platform,
  home = os.homedir(),
  env = process.env,
} = {}) {
  let apps;
  if (platform === 'win32') apps = windowsApps({ env });
  else if (platform === 'darwin') apps = macApps({ home });
  else apps = linuxApps({ home });
  return apps.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
}

export function pickInstalledApps(allApps, maxApps = MAX_APPS) {
  return [...allApps]
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, maxApps)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(({ name, cmd }) => ({ name, cmd }));
}

export function formatAppsHint(apps) {
  return apps.map((a) => `${a.name} = ${a.cmd}`).join('; ');
}

export function getInstalledApps({
  platform = process.platform,
  home = os.homedir(),
  env = process.env,
  maxApps = MAX_APPS,
} = {}) {
  return pickInstalledApps(collectInstalledApps({ platform, home, env }), maxApps);
}

export function getInstalledAppsHint({
  platform = process.platform,
  home = os.homedir(),
  env = process.env,
  maxApps = MAX_APPS,
} = {}) {
  return formatAppsHint(getInstalledApps({ platform, home, env, maxApps }));
}
