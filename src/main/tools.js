// Bash/shell tool executor + JSONL audit log for the M1 agent loop.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SENSITIVE_ENV = /(API_?KEY|ACCESS_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_?KEY|OAUTH|COOKIE)/i;

// Start from the user's environment but drop obvious secrets. XAUTHORITY is
// kept so GUI apps can still open on X11/XWayland.
export function scrubEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (k.toUpperCase() !== 'XAUTHORITY' && SENSITIVE_ENV.test(k)) continue;
    out[k] = v;
  }
  return out;
}

export function truncateTail(text, limit = 4096) {
  const s = text ?? '';
  if (s.length <= limit) return s;
  const marker = '…[truncated]\n';
  return marker + s.slice(-(Math.max(0, limit - marker.length)));
}

export function getShellSpec(platform = process.platform) {
  if (platform === 'win32') {
    const root = process.env.SystemRoot || process.env.WINDIR;
    const candidate = root
      ? path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      : null;
    return {
      bin: candidate && fs.existsSync(candidate) ? candidate : 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command'],
      name: 'PowerShell',
    };
  }
  for (const bin of ['/bin/bash', process.env.SHELL, '/bin/sh']) {
    if (bin && fs.existsSync(bin)) return { bin, args: ['-lc'], name: path.basename(bin) };
  }
  return { bin: '/bin/sh', args: ['-lc'], name: 'sh' };
}

// ---- GUI-launch classification ---------------------------------------------
// GUI launchers return immediately (or get auto-backgrounded on Linux) while
// the window is still starting; the agent adds a short settle wait + wording
// note so the final reply doesn't claim the app is already open.

function stripEnvPrefix(cmd) {
  return cmd.replace(/^([A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, '').trim();
}

function stripUnixBackgroundAndRedirects(rest) {
  let s = rest.trim();
  if (s.endsWith('&') && !s.endsWith('&&')) s = s.slice(0, -1).trim();
  const out = [];
  for (const tok of s.split(/\s+/)) {
    if (!tok) continue;
    if (tok === '&' || /^[0-9]*[<>]/.test(tok) || /[|;]/.test(tok)) break;
    out.push(tok);
  }
  return out.join(' ');
}

function matchesAppCommand(core, appCommands) {
  if (!core) return false;
  const first = core.split(/\s+/)[0] || '';
  const base = first.replace(/^.*\//, '').replace(/\.exe$/i, '');
  for (const appCmd of appCommands) {
    const ac = String(appCmd || '').trim();
    if (!ac) continue;
    if (ac.includes(' ')) {
      if (core === ac || core.startsWith(`${ac} `)) return true;
    } else if (base === ac.replace(/^.*\//, '').replace(/\.exe$/i, '')) {
      return true;
    }
  }
  return false;
}

// True when the command asks the OS to open a GUI app/window (any platform).
export function isGuiLaunchCommand(command, {
  platform = process.platform,
  appCommands = [],
} = {}) {
  const cmd = (command || '').trim();
  if (!cmd) return false;
  let rest = stripEnvPrefix(cmd);
  if (platform === 'win32') {
    if (/^(start-process|start|explorer(\.exe)?)\b/i.test(rest)) return true;
    return matchesAppCommand(rest, appCommands);
  }
  rest = rest.replace(/^(nohup|setsid)\s+/i, '').trim();
  if (/\s--?(version|help)\b/.test(rest)) return false;
  const core = stripUnixBackgroundAndRedirects(rest);
  const first = core.split(/\s+/)[0] || '';
  const base = first.replace(/^.*\//, '').replace(/\.exe$/i, '');
  if (platform === 'darwin' && base === 'open') return true;
  if (platform === 'linux' && (base === 'gtk-launch' || base === 'xdg-open')) return true;
  return matchesAppCommand(core, appCommands);
}

// LFM3 often emits a bare GUI launch command (e.g. `firefox`) despite the
// prompt asking for backgrounding; running it in the foreground blocks the
// shell until the app exits (tool timeout). On Linux, wrap simple commands
// that match a known desktop app launch command with nohup + background
// redirection. macOS (`open`) and Windows (`Start-Process`) launchers already
// return immediately and are classified by isGuiLaunchCommand instead.
export function maybeBackgroundGuiCommand(command, {
  platform = process.platform,
  appCommands = [],
} = {}) {
  const cmd = (command || '').trim();
  if (platform !== 'linux' || !cmd || !appCommands.length) return cmd;
  // Only rewrite simple, single foreground commands.
  if (/[;|`<>\n]|&&|\|\|/.test(cmd)) return cmd;
  if (/&\s*$/.test(cmd) || /(^|\s)&(\s|$)/.test(cmd)) return cmd; // already backgrounded
  const rest = stripEnvPrefix(cmd);
  if (/^(nohup|setsid|gtk-launch|xdg-open|env)\b/.test(rest)) return cmd;
  if (/\s--?(version|help)\b/.test(rest)) return cmd;
  if (matchesAppCommand(rest, appCommands)) return `nohup ${cmd} >/dev/null 2>&1 &`;
  return cmd;
}

export function buildBashTool(platform = process.platform) {
  const shellName = platform === 'win32' ? 'PowerShell' : 'bash';
  return {
    type: 'function',
    function: {
      name: 'bash',
      description:
        `Run a non-interactive ${shellName} command on the user's computer and return ` +
        '{exit_code, stdout, stderr}. Use this to open applications, manage files, ' +
        'or inspect the system.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: `The ${shellName} command to run.` },
        },
        required: ['command'],
      },
    },
  };
}

function abortError() {
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

function killTree(child, platform) {
  if (!child || !child.pid) return;
  try {
    if (platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }
  } catch { /* noop */ }
}

function appendCapped(chunks, state, chunk, cap) {
  chunks.push(chunk);
  state.total += chunk.length;
  if (state.total > cap) {
    const merged = Buffer.concat(chunks);
    const kept = merged.subarray(Math.max(0, merged.length - cap));
    chunks.length = 0;
    chunks.push(kept);
    state.total = kept.length;
  }
}

function collect(chunks) {
  return Buffer.concat(chunks).toString('utf8');
}

// Run a command via the platform shell. Resolves with
// { exit_code, stdout, stderr, duration_ms, timed_out }; rejects with
// AbortError when the abort signal fires.
export function runBash({
  command,
  cwd = os.homedir(),
  timeoutMs = 30_000,
  maxOutputBytes = 4096,
  signal,
  env = process.env,
  platform = process.platform,
  shell,
} = {}) {
  return new Promise((resolve, reject) => {
    if (typeof command !== 'string' || !command.trim()) {
      reject(new Error('empty command'));
      return;
    }
    if (signal?.aborted) { reject(abortError()); return; }

    const spec = shell ?? getShellSpec(platform);
    const t0 = Date.now();
    const keepCap = Math.max(65_536, maxOutputBytes * 4);
    const outChunks = [];
    const errChunks = [];
    const outState = { total: 0 };
    const errState = { total: 0 };

    let child;
    try {
      child = spawn(spec.bin, [...spec.args, command], {
        cwd,
        env: scrubEnv(env),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: platform !== 'win32',
        windowsHide: true,
      });
    } catch (err) {
      reject(err);
      return;
    }

    let settled = false;
    let timedOut = false;
    let exitInfo = null;
    let timeoutTimer = null;
    let graceTimer = null;
    let fallbackTimer = null;

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      clearTimeout(graceTimer);
      clearTimeout(fallbackTimer);
      signal?.removeEventListener('abort', onAbort);
    };

    const finalize = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const rawOut = collect(outChunks);
      const rawErr = collect(errChunks);
      const code = exitInfo?.code;
      const sig = exitInfo?.signal;
      // A timed-out command always reports 124 (on Windows the killed shell
      // may report an exit code of 1 instead of a signal).
      const exitCode = timedOut ? 124 : (code ?? (sig ? 137 : -1));
      let stdout = truncateTail(rawOut, maxOutputBytes);
      let stderr = truncateTail(rawErr, maxOutputBytes);
      if (timedOut) {
        const note = `[command timed out after ${Math.round(timeoutMs / 1000)}s]`;
        stderr = stderr ? `${stderr}\n${note}` : note;
      }
      resolve({
        exit_code: exitCode,
        stdout,
        stderr,
        duration_ms: Date.now() - t0,
        timed_out: timedOut,
      });
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      killTree(child, platform);
      fail(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      killTree(child, platform);
      fallbackTimer = setTimeout(() => finalize(), 1500);
    }, timeoutMs);

    child.stdout.on('data', (chunk) => appendCapped(outChunks, outState, chunk, keepCap));
    child.stderr.on('data', (chunk) => appendCapped(errChunks, errState, chunk, keepCap));

    child.on('error', (err) => {
      exitInfo = { code: 127, signal: null };
      appendCapped(errChunks, errState, Buffer.from(`spawn error: ${err.message}\n`), keepCap);
      finalize();
    });

    child.on('exit', (code, sig) => {
      exitInfo = { code, signal: sig };
      // Background GUI children may hold stdio pipes open after the shell
      // exits; don't wait forever for 'close' in that case.
      graceTimer = setTimeout(() => {
        try { child.stdout?.destroy(); } catch { /* noop */ }
        try { child.stderr?.destroy(); } catch { /* noop */ }
        finalize();
      }, 250);
    });

    child.on('close', () => {
      clearTimeout(graceTimer);
      finalize();
    });
  });
}

export const DEFAULT_AUDIT_MAX_BYTES = 10 * 1024 * 1024;

// Append one JSONL audit entry; rotates the log to `<path>.1` at ~10 MB.
export function appendAuditLog(auditPath, entry, { maxBytes = DEFAULT_AUDIT_MAX_BYTES } = {}) {
  if (!auditPath) return false;
  try {
    fs.mkdirSync(path.dirname(auditPath), { recursive: true });
    try {
      const st = fs.statSync(auditPath);
      if (st.size >= maxBytes) {
        const rotated = `${auditPath}.1`;
        try { fs.rmSync(rotated, { force: true }); } catch { /* noop */ }
        fs.renameSync(auditPath, rotated);
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    fs.appendFileSync(auditPath, JSON.stringify(entry) + '\n');
    return true;
  } catch (err) {
    console.warn('[oystercatcher] audit log write failed:', err.message);
    return false;
  }
}
