import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIRS = ['src/main', 'src/renderer', 'scripts'];
const EXTS = new Set(['.js', '.mjs', '.cjs']);

function collect(dir) {
  const out = [];
  const full = path.join(ROOT, dir);
  if (!fs.existsSync(full)) return out;
  for (const ent of fs.readdirSync(full, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...collect(p));
    else if (EXTS.has(path.extname(ent.name))) out.push(p);
  }
  return out;
}

test('all source/script files pass node --check', () => {
  const files = [...DIRS.flatMap(collect), 'src/helpers/toast-wayland.mjs'];
  assert.ok(files.length > 10);
  for (const rel of files) {
    const r = spawnSync(process.execPath, ['--check', path.join(ROOT, rel)], {
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, `${rel} failed syntax check:\n${r.stderr}`);
  }
});
