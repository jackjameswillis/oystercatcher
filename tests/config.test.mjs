import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getPaths, defaultHotkeys, defaultConfig, resolveVendorRoot, saveSettings,
} from '../src/main/config.js';

test('getPaths uses XDG dirs on Linux', () => {
  const p = getPaths({
    platform: 'linux',
    env: { XDG_CONFIG_HOME: '/x/cfg', XDG_DATA_HOME: '/x/data' },
    home: '/home/u',
  });
  assert.equal(p.settingsPath, path.join('/x/cfg', 'oystercatcher', 'settings.json'));
  assert.equal(p.logDir, path.join('/x/data', 'oystercatcher', 'logs'));
  assert.equal(p.auditLogPath, path.join('/x/data', 'oystercatcher', 'audit.jsonl'));
});

test('getPaths uses XDG defaults on Linux', () => {
  const p = getPaths({ platform: 'linux', env: {}, home: '/home/u' });
  assert.equal(p.configDir, path.join('/home/u', '.config', 'oystercatcher'));
  assert.equal(p.dataDir, path.join('/home/u', '.local', 'share', 'oystercatcher'));
});

test('getPaths uses Application Support on macOS', () => {
  const p = getPaths({ platform: 'darwin', env: {}, home: '/Users/u' });
  const base = path.join('/Users/u', 'Library', 'Application Support', 'oystercatcher');
  assert.equal(p.configDir, base);
  assert.equal(p.dataDir, base);
  assert.equal(p.settingsPath, path.join(base, 'settings.json'));
});

test('getPaths uses APPDATA on Windows', () => {
  const appData = path.join('C:', 'Users', 'u', 'AppData', 'Roaming');
  const p = getPaths({ platform: 'win32', env: { APPDATA: appData }, home: 'C:\\Users\\u' });
  assert.equal(p.configDir, path.join(appData, 'oystercatcher'));
  assert.equal(p.logDir, path.join(appData, 'oystercatcher', 'logs'));
});

test('defaultHotkeys are per-platform', () => {
  assert.deepEqual(defaultHotkeys('linux'), {
    toggle: 'Ctrl+Alt+A', newSession: 'Ctrl+Alt+B', transcribe: 'Ctrl+Alt+C',
  });
  assert.deepEqual(defaultHotkeys('win32'), defaultHotkeys('linux'));
  assert.deepEqual(defaultHotkeys('darwin'), {
    toggle: 'Cmd+Option+A', newSession: 'Cmd+Option+B', transcribe: 'Cmd+Option+C',
  });
});

test('defaultConfig picks platform binary name and vendor files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oyster-cfg-'));
  try {
    const vendor = path.join(tmp, 'vendor');
    fs.mkdirSync(path.join(vendor, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(vendor, 'models'), { recursive: true });
    const platform = 'linux';
    fs.mkdirSync(path.join(vendor, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(vendor, 'models'), { recursive: true });
    fs.writeFileSync(path.join(vendor, 'bin', 'llama-server'), '');
    fs.writeFileSync(path.join(vendor, 'models', 'LFM3-1.7B-Q4_K_M.gguf'), '');
    fs.writeFileSync(path.join(vendor, 'models', 'cohere-transcribe-2.0-nano-Q4_K_M.gguf'), '');
    assert.equal(resolveVendorRoot({ env: { OYSTER_VENDOR_DIR: vendor } }), vendor);
    const cfg = defaultConfig({
      platform,
      home: path.join(tmp, 'home'),
      env: { OYSTER_VENDOR_DIR: vendor },
    });
    assert.equal(cfg.llamaBin, path.join(vendor, 'bin', 'llama-server'));
    assert.equal(cfg.modelDir, path.join(vendor, 'models'));
    assert.equal(cfg.asrModelPath, path.join(vendor, 'models', 'cohere-transcribe-2.0-nano-Q4_K_M.gguf'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('defaultConfig Windows binary name and hotkeys', () => {
  const cfg = defaultConfig({
    platform: 'win32',
    home: 'C:\\Users\\u',
    env: {},
  });
  assert.ok(cfg.llamaBin.endsWith('llama-server.exe'));
  assert.equal(cfg.hotkeys.toggle, 'Ctrl+Alt+A');
  assert.equal(cfg.platform, 'win32');
});

test('defaultConfig macOS hotkeys and paths', () => {
  const cfg = defaultConfig({ platform: 'darwin', home: '/Users/u', env: {} });
  assert.equal(cfg.hotkeys.toggle, 'Cmd+Option+A');
  assert.ok(cfg.settingsPath.includes('Application Support'));
});

test('saveSettings merges hotkeys per-key and preserves other settings', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oyster-settings-'));
  try {
    const file = path.join(tmp, 'nested', 'settings.json');
    // creates missing directories
    saveSettings(file, { hotkeys: { toggle: 'Cmd+Shift+Space' } });
    let parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(parsed.hotkeys, { toggle: 'Cmd+Shift+Space' });

    // unrelated keys and sibling hotkeys survive a partial update
    fs.writeFileSync(file, JSON.stringify({
      hotkeys: { toggle: 'Cmd+Shift+Space', newSession: 'Cmd+Option+B' },
      drafterEnabled: true,
      systemPrompt: 'custom',
    }));
    saveSettings(file, { hotkeys: { transcribe: 'Cmd+Option+C', newSession: '' } });
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(parsed.drafterEnabled, true);
    assert.equal(parsed.systemPrompt, 'custom');
    assert.deepEqual(parsed.hotkeys, {
      toggle: 'Cmd+Shift+Space', newSession: '', transcribe: 'Cmd+Option+C',
    });
    assert.equal(fs.existsSync(`${file}.tmp`), false);

    // corrupt settings.json is replaced rather than crashing
    fs.writeFileSync(file, '{not json');
    saveSettings(file, { hotkeys: { toggle: 'Ctrl+Alt+A' } });
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(parsed.hotkeys, { toggle: 'Ctrl+Alt+A' });

    // saved hotkeys load back through defaultConfig
    const cfg = defaultConfig({ platform: 'linux', home: '/nonexistent-home', env: { OYSTER_CONFIG_DIR: path.dirname(file) } });
    assert.equal(cfg.hotkeys.toggle, 'Ctrl+Alt+A');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
