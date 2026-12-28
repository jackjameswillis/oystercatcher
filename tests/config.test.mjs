import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getPaths, defaultHotkeys, defaultConfig, resolveVendorRoot, saveSettings, loadConfig,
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

test('model settings persist with owner-only permissions and merge per-key', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oyster-model-'));
  try {
    const file = path.join(tmp, 'settings.json');
    const def = defaultConfig({ platform: 'linux', home: tmp, env: {} });
    assert.deepEqual(def.model, { provider: 'local', baseUrl: '', model: '', apiKey: '' });

    saveSettings(file, {
      model: { provider: 'custom', baseUrl: 'https://api.example.com/v1', model: 'm1' },
      hotkeys: { toggle: 'Ctrl+Alt+A' },
    });
    saveSettings(file, { model: { apiKey: 'sk-test' } });
    saveSettings(file, { hotkeys: { transcribe: 'Ctrl+Alt+C' } });
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(parsed.model, {
      provider: 'custom', baseUrl: 'https://api.example.com/v1', model: 'm1', apiKey: 'sk-test',
    });
    assert.deepEqual(parsed.hotkeys, { toggle: 'Ctrl+Alt+A', transcribe: 'Ctrl+Alt+C' });
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('loadConfig merges saved model settings and honours model env overrides', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oyster-load-'));
  const keys = [
    'OYSTER_CONFIG_DIR', 'OYSTER_MODEL_PROVIDER', 'OYSTER_MODEL_URL',
    'OYSTER_MODEL_NAME', 'OYSTER_MODEL_API_KEY',
  ];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    saveSettings(path.join(tmp, 'settings.json'), {
      model: { provider: 'custom', baseUrl: 'https://api.example.com/v1', model: 'm1', apiKey: 'sk-1' },
    });
    for (const k of keys.slice(1)) delete process.env[k];
    process.env.OYSTER_CONFIG_DIR = tmp;

    let cfg = loadConfig({ platform: 'linux', home: tmp });
    assert.deepEqual(cfg.model, {
      provider: 'custom', baseUrl: 'https://api.example.com/v1', model: 'm1', apiKey: 'sk-1',
    });

    // env fills in when settings.json has no model section (settings wins otherwise)
    fs.unlinkSync(path.join(tmp, 'settings.json'));
    process.env.OYSTER_MODEL_URL = 'http://localhost:11434';
    process.env.OYSTER_MODEL_NAME = 'llama3.2';
    process.env.OYSTER_MODEL_API_KEY = 'env-key';
    cfg = loadConfig({ platform: 'linux', home: tmp });
    assert.equal(cfg.model.provider, 'custom');
    assert.equal(cfg.model.baseUrl, 'http://localhost:11434');
    assert.equal(cfg.model.model, 'llama3.2');
    assert.equal(cfg.model.apiKey, 'env-key');

    process.env.OYSTER_MODEL_PROVIDER = 'local';
    cfg = loadConfig({ platform: 'linux', home: tmp });
    assert.equal(cfg.model.provider, 'local');
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
