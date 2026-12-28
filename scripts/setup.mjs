#!/usr/bin/env node
// Oystercatcher setup: download the pinned llama.cpp server (b13735) and both
// GGUF models into vendor/ (or OYSTER_VENDOR_DIR / --vendor-dir).
// Idempotent: existing files are SHA-256 verified and skipped.
//
// Usage: npm run setup [-- --force] [--skip-llama] [--skip-models] [--vendor-dir DIR]
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const LLAMA_TAG = 'b13735';
const LLAMA_RELEASE_BASE = `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_TAG}`;

// Pinned llama.cpp b13735 release assets (SHA-256 from the GitHub release).
const LLAMA_ASSETS = {
  'linux-x64': {
    name: `llama-${LLAMA_TAG}-bin-ubuntu-x64.tar.gz`,
    size: 24846639,
    sha256: '225f8bc8050b5a897390e2d686dff5c61603c1f830351d2c2563855ad09f9dd5',
  },
  'linux-arm64': {
    name: `llama-${LLAMA_TAG}-bin-ubuntu-arm64.tar.gz`,
    size: 20276449,
    sha256: '1dc76c337e1f57d57fcd62eb429d339a52b83dc3e7acdbc32569e47b4e468261',
  },
  'darwin-arm64': {
    name: `llama-${LLAMA_TAG}-bin-macos-arm64.tar.gz`,
    size: 17927272,
    sha256: '2a8e235b089ba4153fda75624be15b431543e180b1824c9f8c4ea7cc7567d578',
  },
  'win32-x64': {
    name: `llama-${LLAMA_TAG}-bin-win-cpu-x64.zip`,
    size: 27794999,
    sha256: '00c6c040dd4937e81dd1a0c9960a2e7c26d6b72eb80c0c69d4c42e1f679c21fc',
  },
  'win32-arm64': {
    name: `llama-${LLAMA_TAG}-bin-win-cpu-arm64.zip`,
    size: 15614961,
    sha256: 'a524589a0ca44e1f4c99a08d9c0070dced51bdf915c4e1d02c38f9050bfedfe7',
  },
};

// Pinned model files (SHA-256 from Hugging Face LFS metadata).
export const MODELS = [
  {
    name: 'cohere-transcribe-2.0-nano-Q4_K_M.gguf',
    label: 'Cohere Transcribe 2 Nano (Q4_K_M)',
    url: 'https://huggingface.co/handy-computer/cohere-transcribe-2.0-nano-gguf/resolve/main/cohere-transcribe-2.0-nano-Q4_K_M.gguf',
    size: 334728224,
    sha256: '96685bb54510d43e6cd7c729d02931a232466721cc4de3cec5d5d4f3438bcf81',
    license: {
      file: 'cohere-transcribe-2.0-nano-LICENSE.txt',
      url: 'https://www.apache.org/licenses/LICENSE-2.0.txt',
      label: 'Cohere Transcribe 2 Nano licence (Apache-2.0)',
    },
  },
  {
    name: 'LFM3-1.7B-Q4_K_M.gguf',
    label: 'LFM3-1.7B (Q4_K_M)',
    url: 'https://huggingface.co/LiquidAI/LFM3-1.7B-GGUF/resolve/main/LFM3-1.7B-Q4_K_M.gguf',
    size: 1099627808,
    sha256: '3793e1e6e2266919d6e015287221b41100175a98eddaba92e111aed3b05c93c4',
    license: {
      file: 'LFM3-1.7B-LICENSE.txt',
      url: 'https://huggingface.co/LiquidAI/LFM3-1.7B-GGUF/resolve/main/LICENSE',
      label: 'LFM3-1.7B licence (LFM Open Licence v1.0)',
    },
  },
];

const USAGE = `Usage: npm run setup -- [options]

Downloads the pinned llama.cpp ${LLAMA_TAG} server and both models into vendor/
(skipping anything already present and SHA-256 verified).

Options:
  --vendor-dir <dir>   Install into <dir> instead of ./vendor (or OYSTER_VENDOR_DIR)
  --force              Re-download and re-extract everything
  --skip-llama         Do not download/extract llama-server
  --skip-models        Do not download the models
  -h, --help           Show this help`;

export function pickLlamaAsset(platform = process.platform, arch = process.arch) {
  const asset = LLAMA_ASSETS[`${platform}-${arch}`];
  if (!asset) return null;
  return { ...asset, platform, arch, url: `${LLAMA_RELEASE_BASE}/${asset.name}` };
}

export function defaultVendorDir({ env = process.env, repoRoot = REPO_ROOT } = {}) {
  return env.OYSTER_VENDOR_DIR ? path.resolve(env.OYSTER_VENDOR_DIR) : path.join(repoRoot, 'vendor');
}

export function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--force') opts.force = true;
    else if (a === '--skip-llama') opts.skipLlama = true;
    else if (a === '--skip-models') opts.skipModels = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--vendor-dir') {
      const dir = argv[++i];
      if (!dir) throw new Error('--vendor-dir needs a directory');
      opts.vendorDir = dir;
    } else {
      throw new Error(`unknown option: ${a} (try --help)`);
    }
  }
  return opts;
}

export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('error', reject)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')));
  });
}

export async function matchesFile(file, { sha256, size } = {}) {
  let st;
  try { st = fs.statSync(file); } catch { return false; }
  if (!st.isFile()) return false;
  if (size !== undefined && st.size !== size) return false;
  return (await sha256File(file)) === sha256;
}

const mb = (bytes) => `${(bytes / 1048576).toFixed(1)} MB`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Download `url` to `dest`, verifying the SHA-256 of the bytes on the wire before
// renaming the .part file into place. Retries transient network errors.
export async function downloadFile(url, dest, {
  sha256,
  size,
  label = path.basename(dest),
  log = console.log,
  retries = 3,
} = {}) {
  const part = `${dest}.part`;
  const tty = Boolean(process.stdout.isTTY);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        redirect: 'follow',
        signal: AbortSignal.timeout(30 * 60_000),
      });
      if (!res.ok || !res.body) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }
      const total = Number(res.headers.get('content-length')) || size || 0;
      const hash = crypto.createHash('sha256');
      let done = 0;
      const t0 = Date.now();
      let lastDraw = 0;
      const meter = new Transform({
        transform(chunk, _enc, cb) {
          hash.update(chunk);
          done += chunk.length;
          const now = Date.now();
          if (tty && now - lastDraw >= 200) {
            lastDraw = now;
            const pct = total ? ` ${((done / total) * 100).toFixed(1)}%` : '';
            const speed = done / Math.max(0.001, (now - t0) / 1000);
            process.stdout.write(`\r  ${label}:${pct} ${mb(done)}${total ? ` / ${mb(total)}` : ''} (${mb(speed)}/s)   `);
          }
          cb(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(res.body), meter, fs.createWriteStream(part));
      if (tty) process.stdout.write('\r\x1b[2K');
      const got = hash.digest('hex');
      if (sha256 && got !== sha256) {
        const err = new Error(`SHA-256 mismatch (got ${got}, expected ${sha256})`);
        err.noRetry = true;
        throw err;
      }
      fs.renameSync(part, dest);
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      log(`  ${label}: downloaded ${mb(done)} in ${secs}s`);
      return dest;
    } catch (err) {
      if (tty) process.stdout.write('\r\x1b[2K');
      try { fs.rmSync(part, { force: true }); } catch { /* ignore */ }
      lastErr = err;
      if (err.noRetry || attempt === retries) throw err;
      log(`  ${label}: ${err.message} — retrying (${attempt}/${retries - 1})`);
      await sleep(1000 * attempt);
    }
  }
  throw lastErr;
}

// Extract llama.cpp archive (tar.gz, or zip via bsdtar/PowerShell) into `binDir`,
// flattening a single top-level directory (the tar.gz archives wrap files in
// llama-<tag>/; the Windows zip is flat).
export function extractLlamaArchive(archive, binDir, { platform = process.platform } = {}) {
  fs.mkdirSync(binDir, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oyster-llama-'));
  try {
    let res = spawnSync('tar', ['-xf', archive, '-C', tmp], { encoding: 'utf8' });
    if ((res.error || res.status !== 0) && platform === 'win32') {
      const ps = (p) => `'${p.replace(/'/g, "''")}'`;
      res = spawnSync('powershell', [
        '-NoProfile', '-NonInteractive', '-Command',
        `Expand-Archive -LiteralPath ${ps(archive)} -DestinationPath ${ps(tmp)} -Force`,
      ], { encoding: 'utf8' });
    }
    if (res.error || res.status !== 0) {
      const why = res.error?.message ?? (res.stderr?.trim() || `exit ${res.status}`);
      throw new Error(`failed to extract ${path.basename(archive)}: ${why}`);
    }
    const top = fs.readdirSync(tmp);
    const root = top.length === 1 && fs.statSync(path.join(tmp, top[0])).isDirectory()
      ? path.join(tmp, top[0])
      : tmp;
    const entries = fs.readdirSync(root);
    for (const name of entries) {
      // verbatimSymlinks keeps the archives' relative lib symlinks relative
      // (Node otherwise rewrites them to absolute paths inside `tmp`).
      fs.cpSync(path.join(root, name), path.join(binDir, name), {
        recursive: true, force: true, verbatimSymlinks: true,
      });
    }
    return entries.length;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export async function runSetup({
  vendorDir,
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  force = false,
  skipLlama = false,
  skipModels = false,
  log = console.log,
} = {}) {
  const root = path.resolve(vendorDir ?? defaultVendorDir({ env }));
  const binDir = path.join(root, 'bin');
  const modelsDir = path.join(root, 'models');
  const downloadsDir = path.join(root, '.downloads');
  const exe = platform === 'win32' ? '.exe' : '';
  const llamaBin = path.join(binDir, `llama-server${exe}`);
  log(`[setup] vendor dir: ${root}`);
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(modelsDir, { recursive: true });

  const result = { vendorDir: root, llamaBin: null, models: [] };

  if (!skipLlama) {
    if (!force && fs.existsSync(llamaBin)) {
      log(`[setup] llama-server ${LLAMA_TAG}: already installed (${path.relative(root, llamaBin)})`);
      result.llamaBin = llamaBin;
    } else {
      const asset = pickLlamaAsset(platform, arch);
      if (!asset) {
        throw new Error(
          `no llama.cpp ${LLAMA_TAG} release binary for ${platform}-${arch}. `
          + `Install llama-server${exe} into ${binDir} manually, or re-run with --skip-llama.`,
        );
      }
      const archive = path.join(downloadsDir, asset.name);
      if (!force && await matchesFile(archive, asset)) {
        log(`[setup] llama-server ${LLAMA_TAG} (${platform}-${arch}): using cached ${asset.name}`);
      } else {
        log(`[setup] llama-server ${LLAMA_TAG} (${platform}-${arch}): downloading ${asset.name} (${mb(asset.size)})…`);
        await downloadFile(asset.url, archive, {
          sha256: asset.sha256, size: asset.size, label: asset.name, log,
        });
      }
      // Start from a clean bin/ so stale libs from an older build can't linger.
      fs.rmSync(binDir, { recursive: true, force: true });
      fs.mkdirSync(binDir, { recursive: true });
      const n = extractLlamaArchive(archive, binDir, { platform });
      if (platform !== 'win32') fs.chmodSync(llamaBin, 0o755);
      fs.rmSync(downloadsDir, { recursive: true, force: true });
      log(`[setup] llama-server ${LLAMA_TAG}: installed ${n} files into ${path.relative(root, binDir)}/`);
      result.llamaBin = llamaBin;
    }
  }

  if (!skipModels) {
    for (const model of MODELS) {
      const dest = path.join(modelsDir, model.name);
      let ok = false;
      if (!force && fs.existsSync(dest)) {
        log(`[setup] ${model.label}: verifying existing ${model.name}…`);
        ok = await matchesFile(dest, model);
        if (!ok) log(`[setup] ${model.label}: existing file is incomplete or corrupt — re-downloading`);
      }
      if (!ok) {
        log(`[setup] ${model.label}: downloading ${model.name} (${mb(model.size)})…`);
        await downloadFile(model.url, dest, {
          sha256: model.sha256, size: model.size, label: model.name, log,
        });
      } else {
        log(`[setup] ${model.label}: already installed (${mb(model.size)})`);
      }
      if (model.license) {
        const lic = path.join(modelsDir, model.license.file);
        if (force || !fs.existsSync(lic)) {
          try {
            log(`[setup] ${model.license.label}: downloading ${model.license.file}…`);
            await downloadFile(model.license.url, lic, { label: model.license.file, log });
          } catch (e) {
            log(`[setup] warning: could not fetch ${model.license.file}: ${e.message}`);
          }
        }
      }
      result.models.push(dest);
    }
  }

  log(`[setup] done: ${path.relative(process.cwd(), root) || '.'} is ready`);
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(USAGE);
    } else {
      await runSetup(opts);
    }
  } catch (err) {
    console.error(`[setup] error: ${err.message}`);
    process.exit(1);
  }
}
