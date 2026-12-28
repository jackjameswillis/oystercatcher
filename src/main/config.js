// Shared configuration for Oystercatcher (Electron-free so CLI scripts can use it).
// Platform-aware: per-OS user dirs, hotkey defaults, binary names, vendor paths.
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildSystemPrompt } from './prompt.js';
import { collectInstalledApps, formatAppsHint, pickInstalledApps } from './installedapps.js';
import { DEFAULT_MODEL_SETTINGS } from './llm.js';

const HOME = os.homedir();
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// Dev fallback: models/binaries from the liquid-omni bundle. A populated
// vendor/ dir (bundled at build time) takes precedence.
const DEV_ROOT = path.join(HOME, 'liquid-omni');

// Base plain-reply prompt; loadConfig() expands it with the installed-apps hint
// and tool instructions unless the user overrides systemPrompt explicitly.
export const SYSTEM_PROMPT = [
  "You are Oystercatcher, a conversational voice assistant running locally on the user's computer.",
  'The user speaks to you by voice; your reply is shown as a short text popup.',
  'Always respond directly to what the user asks or says; never transcribe, repeat, or quote',
  'their words. Answer with one short, natural sentence (under 30 words).',
  'Plain text only — no markdown, no lists, no code, no tool syntax.',
].join(' ');

export function getPaths({ platform = process.platform, env = process.env, home = HOME } = {}) {
  let configDir;
  let dataDir;
  if (platform === 'darwin') {
    const base = path.join(home, 'Library', 'Application Support', 'oystercatcher');
    configDir = base;
    dataDir = base;
  } else if (platform === 'win32') {
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    configDir = path.join(appData, 'oystercatcher');
    dataDir = configDir;
  } else {
    const configHome = env.XDG_CONFIG_HOME || path.join(home, '.config');
    const dataHome = env.XDG_DATA_HOME || path.join(home, '.local', 'share');
    configDir = path.join(configHome, 'oystercatcher');
    dataDir = path.join(dataHome, 'oystercatcher');
  }
  if (env.OYSTER_CONFIG_DIR) configDir = env.OYSTER_CONFIG_DIR;
  if (env.OYSTER_DATA_DIR) dataDir = env.OYSTER_DATA_DIR;
  return {
    configDir,
    dataDir,
    settingsPath: path.join(configDir, 'settings.json'),
    logDir: path.join(dataDir, 'logs'),
    auditLogPath: path.join(dataDir, 'audit.jsonl'),
  };
}

export function resolveVendorRoot({
  env = process.env,
  resourcesPath = process.resourcesPath,
  repoRoot = REPO_ROOT,
} = {}) {
  const candidates = [];
  if (env.OYSTER_VENDOR_DIR) candidates.push(env.OYSTER_VENDOR_DIR);
  if (resourcesPath) candidates.push(path.join(resourcesPath, 'vendor'));
  candidates.push(path.join(repoRoot, 'vendor'));
  for (const dir of candidates) {
    try {
      if (fs.statSync(dir).isDirectory()) return dir;
    } catch { /* keep looking */ }
  }
  return null;
}

export function defaultHotkeys(platform = process.platform) {
  if (platform === 'darwin') {
    return { toggle: 'Cmd+Option+A', newSession: 'Cmd+Option+B', transcribe: 'Cmd+Option+C' };
  }
  return { toggle: 'Ctrl+Alt+A', newSession: 'Ctrl+Alt+B', transcribe: 'Ctrl+Alt+C' };
}

export function defaultConfig(opts = {}) {
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? HOME;
  const env = opts.env ?? process.env;
  const paths = getPaths({ platform, env, home });
  const vendorRoot = resolveVendorRoot({ env });
  const exe = platform === 'win32' ? '.exe' : '';
  const vendorLlama = vendorRoot
    ? path.join(vendorRoot, 'bin', `llama-server${exe}`)
    : null;
  const vendorModelDir = vendorRoot ? path.join(vendorRoot, 'models') : null;
  const vendorLfm = vendorModelDir
    ? path.join(vendorModelDir, 'LFM3-1.7B-Q4_K_M.gguf')
    : null;
  const vendorCohere = vendorModelDir
    ? path.join(vendorModelDir, 'cohere-transcribe-2.0-nano-Q4_K_M.gguf')
    : null;
  const drafterCandidates = [
    vendorModelDir ? path.join(vendorModelDir, 'LFM3-1.7B-DSpark-Q4_K_M.gguf') : null,
    path.join(HOME, 'oyster-research', 'models', 'LFM3-1.7B-DSpark-Q4_K_M.gguf'),
    path.join(DEV_ROOT, 'models', 'liquid', 'lfm3-1.7b', 'LFM3-1.7B-DSpark-Q4_K_M.gguf'),
  ].filter(Boolean);
  const drafterModelPath = drafterCandidates.find((p) => fs.existsSync(p)) ?? null;

  return {
    platform,
    host: '127.0.0.1',
    port: 8082,
    threads: os.cpus().length, // measured best: threads = cores
    ctx: 8192,
    llamaBin: vendorLlama && fs.existsSync(vendorLlama)
      ? vendorLlama
      : path.join(DEV_ROOT, 'bin', 'llama-b13735', `llama-server${exe}`),
    // Text/agent model: LFM3-1.7B Q4_K_M (text-only; no mmproj/drafter).
    modelDir: vendorLfm && fs.existsSync(vendorLfm)
      ? vendorModelDir
      : path.join(DEV_ROOT, 'models', 'liquid', 'lfm3-1.7b'),
    modelFile: 'LFM3-1.7B-Q4_K_M.gguf',
    // Optional LFM3 DSpark drafter (speculative decoding). Off by default until
    // benchmarked on the target workload; enable with OYSTER_DRAFTER=1 or settings.
    drafterModelPath,
    drafterEnabled: false,
    drafterMax: 9,
    // Separate ASR model: Cohere Transcribe 2 Nano Q4_K_M via transcribe.cpp.
    asrModelPath: vendorCohere && fs.existsSync(vendorCohere)
      ? vendorCohere
      : path.join(DEV_ROOT, 'models', 'cohere', 'cohere-transcribe-2.0-nano-Q4_K_M.gguf'),
    asrLanguage: 'en',
    asrStyle: 'verbatim',
    ...paths,
    // Ctrl+Alt family on Linux/Windows; Cmd+Option on macOS. Super/Win-based
    // chords are unusable under GNOME Wayland (shell intercepts them).
    // All keys user-configurable via settings.json.
    hotkeys: defaultHotkeys(platform),
    // M1 agent tool settings.
    toolTimeoutMs: 30_000,
    toolMaxIterations: 5,
    toolCwd: home,
    toolMaxOutputBytes: 4096,
    maxReplyTokens: 240,
    guiLaunchWaitMs: 1500, // settle delay after auto-backgrounding a GUI app launch
    systemPrompt: SYSTEM_PROMPT,
    // Text model provider: bundled local model, or a custom OpenAI-compatible
    // endpoint (URL + optional API key + model name). See llm.js.
    model: { ...DEFAULT_MODEL_SETTINGS },
  };
}

// Merge a patch into settings.json (atomic write). `hotkeys` is merged
// per-key so callers can update or clear one shortcut without dropping the
// others or any unrelated user settings.
export function saveSettings(settingsPath, patch) {
  let existing = {};
  try {
    if (fs.existsSync(settingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) existing = parsed;
    }
  } catch { /* corrupt file: replace it */ }
  const merged = { ...existing, ...patch };
  if (patch?.hotkeys && typeof patch.hotkeys === 'object') {
    merged.hotkeys = { ...(existing.hotkeys || {}), ...patch.hotkeys };
  }
  if (patch?.model && typeof patch.model === 'object' && !Array.isArray(patch.model)) {
    merged.model = { ...(existing.model || {}), ...patch.model };
  }
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  const tmp = `${settingsPath}.tmp`;
  // settings.json can contain the custom model's API key: restrict it to the
  // owner (0600). On Windows the mode bits are ignored by Node.
  fs.writeFileSync(tmp, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch { /* not supported on this filesystem */ }
  fs.renameSync(tmp, settingsPath);
  return merged;
}

// Precedence: defaults < env overrides < settings.json < explicit overrides.
export function loadConfig(overrides = {}) {
  const cfg = defaultConfig();
  const env = process.env;
  if (env.OYSTER_PORT) cfg.port = Number(env.OYSTER_PORT);
  if (env.OYSTER_MODEL_DIR) cfg.modelDir = env.OYSTER_MODEL_DIR;
  if (env.OYSTER_LLAMA_BIN) cfg.llamaBin = env.OYSTER_LLAMA_BIN;
  if (env.OYSTER_ASR_MODEL) cfg.asrModelPath = env.OYSTER_ASR_MODEL;
  if (env.OYSTER_ASR_LANG !== undefined) cfg.asrLanguage = env.OYSTER_ASR_LANG;
  if (env.OYSTER_LOG_DIR) cfg.logDir = env.OYSTER_LOG_DIR;
  if (env.OYSTER_AUDIT_LOG) cfg.auditLogPath = env.OYSTER_AUDIT_LOG;
  if (env.OYSTER_DRAFTER !== undefined) {
    cfg.drafterEnabled = /^(1|true|yes|on)$/i.test(env.OYSTER_DRAFTER);
  }
  if (env.OYSTER_DRAFTER_MODEL) cfg.drafterModelPath = env.OYSTER_DRAFTER_MODEL;
  if (env.OYSTER_DRAFTER_MAX) cfg.drafterMax = Number(env.OYSTER_DRAFTER_MAX);
  if (env.OYSTER_MODEL_URL) {
    cfg.model = { ...cfg.model, provider: 'custom', baseUrl: env.OYSTER_MODEL_URL };
  }
  if (env.OYSTER_MODEL_NAME) cfg.model = { ...cfg.model, model: env.OYSTER_MODEL_NAME };
  if (env.OYSTER_MODEL_API_KEY) cfg.model = { ...cfg.model, apiKey: env.OYSTER_MODEL_API_KEY };
  if (env.OYSTER_MODEL_PROVIDER) {
    cfg.model = {
      ...cfg.model,
      provider: env.OYSTER_MODEL_PROVIDER === 'custom' ? 'custom' : 'local',
    };
  }

  try {
    if (fs.existsSync(cfg.settingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfg.settingsPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const { hotkeys, model, ...rest } = parsed;
        Object.assign(cfg, rest);
        if (hotkeys && typeof hotkeys === 'object') {
          cfg.hotkeys = { ...cfg.hotkeys, ...hotkeys };
        }
        if (model && typeof model === 'object' && !Array.isArray(model)) {
          cfg.model = { ...cfg.model, ...model };
        }
      }
    }
  } catch (e) {
    console.warn('[oystercatcher] ignoring bad settings.json:', e.message);
  }

  const merged = { ...cfg, ...overrides };
  if (overrides.hotkeys && typeof overrides.hotkeys === 'object') {
    merged.hotkeys = { ...cfg.hotkeys, ...overrides.hotkeys };
  }
  if (overrides.model && typeof overrides.model === 'object' && !Array.isArray(overrides.model)) {
    merged.model = { ...cfg.model, ...overrides.model };
  }
  let collectedApps = null;
  const getCollectedApps = () => {
    if (!collectedApps) collectedApps = collectInstalledApps({ platform: merged.platform });
    return collectedApps;
  };
  if (!('appLaunchCommands' in overrides)) {
    merged.appLaunchCommands = [...new Set(getCollectedApps().map((a) => a.cmd))];
  }
  if (!('systemPrompt' in overrides)
    && (!merged.systemPrompt || merged.systemPrompt === SYSTEM_PROMPT)) {
    const picked = pickInstalledApps(getCollectedApps());
    const appsHint = formatAppsHint(picked);
    merged.installedAppsHint = appsHint;
    merged.installedApps = picked;
    merged.systemPrompt = buildSystemPrompt({ platform: merged.platform, appsHint });
  }
  return merged;
}
