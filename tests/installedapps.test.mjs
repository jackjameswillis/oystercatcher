import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseDesktopExec, collectInstalledApps, getInstalledApps, getInstalledAppsHint,
  pickInstalledApps, formatAppsHint,
} from '../src/main/installedapps.js';

test('parseDesktopExec handles common Exec lines', () => {
  assert.equal(parseDesktopExec('/snap/bin/firefox %u'), 'firefox');
  assert.equal(parseDesktopExec('nautilus --new-window %U'), 'nautilus');
  assert.equal(parseDesktopExec('env FOO=1 /usr/bin/gnome-calculator %U'), 'gnome-calculator');
  assert.equal(
    parseDesktopExec('/usr/bin/flatpak run --branch=stable org.mozilla.firefox %U'),
    'flatpak run org.mozilla.firefox',
  );
  assert.equal(parseDesktopExec('"/opt/My App/bin/myapp" %F'), 'myapp');
  assert.equal(parseDesktopExec(''), null);
});

test('Linux scanner reads .desktop files from ~/.local/share/applications', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oyster-apps-linux-'));
  try {
    const dir = path.join(tmp, '.local', 'share', 'applications');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'oystertest.desktop'), [
      '[Desktop Entry]',
      'Type=Application',
      'Name=AaOysterTestApp',
      'Exec=/usr/bin/oyster-testapp --open %U',
      'Categories=Utility;WebBrowser;',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(dir, 'hidden.desktop'), [
      '[Desktop Entry]',
      'Type=Application',
      'Name=HiddenOysterApp',
      'Exec=/usr/bin/hidden-app',
      'Categories=Utility;WebBrowser;',
      'NoDisplay=true',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(dir, 'managed.desktop'), [
      '[Desktop Entry]',
      'Type=Application',
      'Name=Oystercatcher',
      'Exec=/usr/bin/oystercatcher',
      'Categories=Utility;',
      'X-Oystercatcher-Managed=true',
      '',
    ].join('\n'));
    const all = collectInstalledApps({ platform: 'linux', home: tmp });
    const testApp = all.find((a) => a.name === 'AaOysterTestApp');
    assert.ok(testApp, 'fake desktop app should be discovered');
    assert.equal(testApp.cmd, 'oyster-testapp');
    assert.ok(!all.some((a) => a.name === 'HiddenOysterApp'));
    assert.ok(!all.some((a) => a.name === 'Oystercatcher'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('macOS scanner finds .app bundles in ~/Applications', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oyster-apps-mac-'));
  try {
    fs.mkdirSync(path.join(tmp, 'Applications', 'AaMacTest.app'), { recursive: true });
    const picked = getInstalledApps({ platform: 'darwin', home: tmp });
    const app = picked.find((a) => a.name === 'AaMacTest');
    assert.ok(app, 'fake .app should be discovered');
    assert.equal(app.cmd, 'open -a "AaMacTest"');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Windows scanner finds Start Menu .lnk files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oyster-apps-win-'));
  try {
    const appData = path.join(tmp, 'AppData', 'Roaming');
    const programs = path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
    fs.mkdirSync(programs, { recursive: true });
    fs.writeFileSync(path.join(programs, 'AaWinTest.lnk'), '');
    fs.writeFileSync(path.join(programs, 'Uninstall AaWinTest.lnk'), '');
    const picked = getInstalledApps({ platform: 'win32', env: { APPDATA: appData } });
    const app = picked.find((a) => a.name === 'AaWinTest');
    assert.ok(app, 'fake .lnk should be discovered');
    assert.equal(app.cmd, `Start-Process "${path.join(programs, 'AaWinTest.lnk')}"`);
    assert.ok(!picked.some((a) => /uninstall/i.test(a.name)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('hint formatting and cap', () => {
  const apps = Array.from({ length: 20 }, (_, i) => ({
    name: `App${String(i).padStart(2, '0')}`,
    cmd: `app${i}`,
    score: 100 - i,
  }));
  const picked = pickInstalledApps(apps, 15);
  assert.equal(picked.length, 15);
  assert.equal(picked[0].name, 'App00');
  const hint = formatAppsHint(getInstalledApps({ platform: 'linux', home: '/nonexistent-ordering' }).slice(0, 2));
  assert.ok(hint.includes(' = ') || hint === '');
});
