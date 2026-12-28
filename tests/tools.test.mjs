import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  runBash, scrubEnv, truncateTail, appendAuditLog,
  maybeBackgroundGuiCommand, isGuiLaunchCommand, getShellSpec, buildBashTool,
} from '../src/main/tools.js';

const isWin = process.platform === 'win32';

test('scrubEnv drops secrets but keeps display/host vars', () => {
  const env = scrubEnv({
    PATH: '/bin', HOME: '/home/u', XAUTHORITY: '/tmp/xauth',
    GITHUB_TOKEN: 't', OPENAI_API_KEY: 'k', DBUS_SESSION_BUS_ADDRESS: 'unix:path=x',
  });
  assert.equal(env.PATH, '/bin');
  assert.equal(env.HOME, '/home/u');
  assert.equal(env.XAUTHORITY, '/tmp/xauth');
  assert.equal(env.DBUS_SESSION_BUS_ADDRESS, 'unix:path=x');
  assert.equal('GITHUB_TOKEN' in env, false);
  assert.equal('OPENAI_API_KEY' in env, false);
});

test('truncateTail keeps the tail with a marker', () => {
  const out = truncateTail('a'.repeat(100), 30);
  assert.ok(out.startsWith('…[truncated]'));
  assert.equal(out.length, 30);
  assert.ok(out.endsWith('aaa'));
  assert.equal(truncateTail('short', 30), 'short');
});

test('shell spec and tool schema are platform-aware', () => {
  const win = getShellSpec('win32');
  assert.ok(win.bin.toLowerCase().includes('powershell.exe'));
  assert.ok(win.args.includes('-Command'));
  const unix = getShellSpec('linux');
  assert.ok(unix.args.includes('-lc'));
  assert.equal(buildBashTool('win32').function.name, 'bash');
  assert.ok(buildBashTool('win32').function.description.includes('PowerShell'));
  assert.ok(buildBashTool('linux').function.description.includes('bash'));
});

test('maybeBackgroundGuiCommand / isGuiLaunchCommand across platforms', () => {
  const appCommands = ['firefox', 'gnome-calculator', 'flatpak run org.mozilla.firefox'];
  const linux = { platform: 'linux', appCommands };
  assert.equal(
    maybeBackgroundGuiCommand('firefox', linux),
    'nohup firefox >/dev/null 2>&1 &',
  );
  assert.equal(
    maybeBackgroundGuiCommand('firefox https://a.example/?x=1&y=2', linux),
    'nohup firefox https://a.example/?x=1&y=2 >/dev/null 2>&1 &',
  );
  assert.equal(maybeBackgroundGuiCommand('firefox --version', linux), 'firefox --version');
  assert.equal(
    maybeBackgroundGuiCommand('nohup firefox >/dev/null 2>&1 &', linux),
    'nohup firefox >/dev/null 2>&1 &',
  );
  assert.equal(maybeBackgroundGuiCommand('firefox &', linux), 'firefox &');
  assert.equal(maybeBackgroundGuiCommand('echo hi', linux), 'echo hi');
  assert.equal(
    maybeBackgroundGuiCommand('flatpak run org.mozilla.firefox', linux),
    'nohup flatpak run org.mozilla.firefox >/dev/null 2>&1 &',
  );

  assert.equal(isGuiLaunchCommand('firefox', linux), true);
  assert.equal(isGuiLaunchCommand('nohup firefox >/dev/null 2>&1 &', linux), true);
  assert.equal(isGuiLaunchCommand('firefox &', linux), true);
  assert.equal(isGuiLaunchCommand('firefox --version', linux), false);
  assert.equal(isGuiLaunchCommand('echo hi', linux), false);
  assert.equal(isGuiLaunchCommand('gtk-launch firefox', linux), true);
  assert.equal(isGuiLaunchCommand('xdg-open https://example.com', linux), true);
  assert.equal(isGuiLaunchCommand('flatpak run org.mozilla.firefox', linux), true);

  const mac = { platform: 'darwin', appCommands: ['open -a "Firefox"'] };
  assert.equal(isGuiLaunchCommand('open -a "Firefox"', mac), true);
  assert.equal(isGuiLaunchCommand('/usr/bin/open -a Safari', mac), true);
  assert.equal(isGuiLaunchCommand('open --help', mac), false);
  assert.equal(isGuiLaunchCommand('echo hi', mac), false);
  assert.equal(maybeBackgroundGuiCommand('open -a "Firefox"', mac), 'open -a "Firefox"');

  const win = { platform: 'win32', appCommands: ['Start-Process "C:\\Apps\\Firefox.lnk"'] };
  assert.equal(isGuiLaunchCommand('Start-Process "C:\\Apps\\Firefox.lnk"', win), true);
  assert.equal(isGuiLaunchCommand('start notepad', win), true);
  assert.equal(isGuiLaunchCommand('explorer.exe C:\\Users', win), true);
  assert.equal(isGuiLaunchCommand('Write-Output hi', win), false);
  assert.equal(
    maybeBackgroundGuiCommand('Start-Process "C:\\Apps\\Firefox.lnk"', win),
    'Start-Process "C:\\Apps\\Firefox.lnk"',
  );
});

test('runBash captures stdout/stderr and exit code', async () => {
  const command = isWin
    ? "Write-Output hello; [Console]::Error.WriteLine('err'); exit 3"
    : 'echo hello; echo err >&2; exit 3';
  const r = await runBash({ command, timeoutMs: 15_000 });
  assert.equal(r.exit_code, 3);
  assert.match(r.stdout, /hello/);
  assert.match(r.stderr, /err/);
  assert.equal(r.timed_out, false);
  assert.ok(r.duration_ms >= 0);
});

test('runBash truncates output to maxOutputBytes tail', async () => {
  const command = 'node -e "process.stdout.write(\'x\'.repeat(500))"';
  const r = await runBash({ command, maxOutputBytes: 50, timeoutMs: 15_000 });
  assert.equal(r.exit_code, 0);
  assert.ok(r.stdout.startsWith('…[truncated]'));
  assert.equal(r.stdout.length, 50);
});

test('runBash times out and kills long commands', async () => {
  const command = isWin ? 'Start-Sleep -Seconds 10' : 'sleep 10';
  const t0 = Date.now();
  const r = await runBash({ command, timeoutMs: 500 });
  assert.equal(r.exit_code, 124);
  assert.equal(r.timed_out, true);
  assert.match(r.stderr, /timed out/);
  assert.ok(Date.now() - t0 < 8000);
});

test('runBash rejects with AbortError when signal aborts', async () => {
  const ac = new AbortController();
  const command = isWin ? 'Start-Sleep -Seconds 10' : 'sleep 10';
  const p = runBash({ command, timeoutMs: 15_000, signal: ac.signal });
  setTimeout(() => ac.abort(), 200);
  await assert.rejects(p, (err) => err?.name === 'AbortError');
});

test('appendAuditLog appends JSONL and rotates at maxBytes', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oyster-audit-'));
  try {
    const audit = path.join(tmp, 'audit.jsonl');
    appendAuditLog(audit, { n: 1 });
    appendAuditLog(audit, { n: 2 }, { maxBytes: 10 });
    appendAuditLog(audit, { n: 3 }, { maxBytes: 10 });
    assert.equal(fs.readFileSync(audit, 'utf8').trim(), '{"n":3}');
    assert.equal(fs.readFileSync(`${audit}.1`, 'utf8').trim().split('\n').length, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
