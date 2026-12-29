import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  LLAMA_TAG, MODELS, pickLlamaAsset, defaultVendorDir, parseArgs,
  sha256File, matchesFile, downloadFile, extractLlamaArchive,
} from '../scripts/setup.mjs';

test('pickLlamaAsset maps supported platforms to pinned b13735 assets', () => {
  const cases = [
    ['linux', 'x64', 'llama-b13735-bin-ubuntu-x64.tar.gz'],
    ['linux', 'arm64', 'llama-b13735-bin-ubuntu-arm64.tar.gz'],
    ['darwin', 'arm64', 'llama-b13735-bin-macos-arm64.tar.gz'],
    ['win32', 'x64', 'llama-b13735-bin-win-cpu-x64.zip'],
    ['win32', 'arm64', 'llama-b13735-bin-win-cpu-arm64.zip'],
  ];
  for (const [platform, arch, name] of cases) {
    const a = pickLlamaAsset(platform, arch);
    assert.ok(a, `${platform}-${arch} should resolve`);
    assert.equal(a.name, name);
    assert.equal(a.url, `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_TAG}/${name}`);
    assert.match(a.sha256, /^[0-9a-f]{64}$/);
    assert.ok(a.size > 0);
  }
});

test('pickLlamaAsset returns null for platforms with no official binary', () => {
  assert.equal(pickLlamaAsset('darwin', 'x64'), null);
  assert.equal(pickLlamaAsset('linux', 'ia32'), null);
  assert.equal(pickLlamaAsset('freebsd', 'x64'), null);
});

test('MODELS pins the two vendor model files with checksums and licences', () => {
  const names = MODELS.map((m) => m.name).sort();
  assert.deepEqual(names, [
    'LFM3-1.7B-Q4_K_M.gguf',
    'cohere-transcribe-2.0-nano-Q4_K_M.gguf',
  ]);
  for (const m of MODELS) {
    assert.match(m.sha256, /^[0-9a-f]{64}$/);
    assert.ok(m.size > 100_000_000);
    assert.ok(m.url.startsWith('https://huggingface.co/'));
    assert.ok(m.url.endsWith(`/${m.name}`));
    assert.ok(m.license?.file && m.license?.url);
  }
});

test('defaultVendorDir respects OYSTER_VENDOR_DIR and defaults to repo vendor/', () => {
  assert.equal(defaultVendorDir({ env: {}, repoRoot: '/repo' }), path.join('/repo', 'vendor'));
  assert.equal(
    defaultVendorDir({ env: { OYSTER_VENDOR_DIR: '/custom/v' }, repoRoot: '/repo' }),
    path.resolve('/custom/v'),
  );
});

test('parseArgs handles flags and rejects unknown options', () => {
  assert.deepEqual(parseArgs(['--force', '--skip-llama', '--vendor-dir', '/x']), {
    force: true, skipLlama: true, vendorDir: '/x',
  });
  assert.deepEqual(parseArgs(['--skip-models', '-h']), { skipModels: true, help: true });
  assert.throws(() => parseArgs(['--bogus']), /unknown option/);
  assert.throws(() => parseArgs(['--vendor-dir']), /needs a directory/);
});

test('sha256File and matchesFile verify content and size', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oyster-setup-test-'));
  try {
    const file = path.join(tmp, 'blob.gguf');
    const data = Buffer.from('oystercatcher test blob');
    fs.writeFileSync(file, data);
    const sha256 = crypto.createHash('sha256').update(data).digest('hex');
    assert.equal(await sha256File(file), sha256);
    assert.equal(await matchesFile(file, { sha256, size: data.length }), true);
    assert.equal(await matchesFile(file, { sha256: '0'.repeat(64), size: data.length }), false);
    assert.equal(await matchesFile(file, { sha256, size: data.length + 1 }), false);
    assert.equal(await matchesFile(path.join(tmp, 'missing'), { sha256, size: data.length }), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('extractLlamaArchive flattens the top dir and keeps relative symlinks', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oyster-extract-test-'));
  try {
    const srcRoot = path.join(tmp, 'src');
    const src = path.join(srcRoot, `llama-${LLAMA_TAG}`);
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'llama-server'), 'bin', { mode: 0o755 });
    fs.writeFileSync(path.join(src, 'libfoo.so.1.0'), 'lib');
    try {
      fs.symlinkSync('libfoo.so.1.0', path.join(src, 'libfoo.so.1'));
    } catch {
      return; // symlink creation not permitted here (e.g. Windows without privileges)
    }
    const archive = path.join(tmp, 'llama.tar.gz');
    const tar = spawnSync('tar', ['-czf', archive, '-C', srcRoot, `llama-${LLAMA_TAG}`]);
    if (tar.error) return; // no tar on this machine

    const binDir = path.join(tmp, 'vendor', 'bin');
    const n = extractLlamaArchive(archive, binDir, { platform: 'linux' });
    assert.equal(n, 3);
    assert.equal(fs.readFileSync(path.join(binDir, 'llama-server'), 'utf8'), 'bin');
    const link = path.join(binDir, 'libfoo.so.1');
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(link), 'libfoo.so.1.0');
    assert.equal(fs.readFileSync(link, 'utf8'), 'lib');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('downloadFile streams to disk, verifies SHA-256, and rejects bad checksums', async () => {
  const payload = crypto.randomBytes(256 * 1024);
  const good = crypto.createHash('sha256').update(payload).digest('hex');
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    res.writeHead(200, { 'content-length': payload.length });
    res.end(payload);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/model.gguf`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oyster-dl-test-'));
  try {
    const dest = path.join(tmp, 'model.gguf');
    await downloadFile(url, dest, { sha256: good, label: 'model', log: () => {} });
    assert.deepEqual(fs.readFileSync(dest), payload);
    assert.equal(fs.existsSync(`${dest}.part`), false);

    const bad = path.join(tmp, 'bad.gguf');
    await assert.rejects(
      downloadFile(url, bad, { sha256: '0'.repeat(64), label: 'bad', log: () => {}, retries: 3 }),
      /SHA-256 mismatch/,
    );
    assert.equal(fs.existsSync(bad), false);
    assert.equal(fs.existsSync(`${bad}.part`), false);
    // checksum mismatch is not retried
    assert.equal(hits, 2);
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
