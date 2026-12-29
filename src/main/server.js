// llama-server supervisor: spawn with the pinned "fastest config", health-check,
// auto-restart with backoff, plus thin OpenAI-compatible API helpers.
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  LOCAL_MODEL_ALIAS, requestHeaders, chatCompletionsUrl,
} from './llm.js';

const MODEL_ALIAS = LOCAL_MODEL_ALIAS;

function isPortFree(host, port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, host);
  });
}

function freeEphemeralPort(host) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, host, () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

export class ServerSupervisor extends EventEmitter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.proc = null;
    this.port = null;
    this.status = 'stopped'; // stopped | starting | ready | restarting | error
    this.stopping = false;
    this.restarts = 0;
    this._timer = null;
    this._logFd = null;
    this.logPath = null;
  }

  get baseUrl() {
    return `http://${this.cfg.host}:${this.port}`;
  }

  async start() {
    this.stopping = false;
    this.port = (await isPortFree(this.cfg.host, this.cfg.port))
      ? this.cfg.port
      : await freeEphemeralPort(this.cfg.host);
    this._spawn();
    await this._waitReady();
    return this.baseUrl;
  }

  _buildArgs() {
    const c = this.cfg;
    const args = [
      '-m', path.join(c.modelDir, c.modelFile),
      '--host', c.host, '--port', String(this.port),
      '-t', String(c.threads), '-c', String(c.ctx),
      '-ngl', '0', '--parallel', '1',
      '--reasoning', 'off', '--jinja',
      '--alias', MODEL_ALIAS,
      '--no-webui',
    ];
    if (c.drafterEnabled && c.drafterModelPath && fs.existsSync(c.drafterModelPath)) {
      args.push(
        '-md', c.drafterModelPath,
        '--spec-type', 'draft-dspark',
        '--spec-draft-n-max', String(c.drafterMax ?? 9),
      );
    }
    return args;
  }

  _spawn() {
    fs.mkdirSync(this.cfg.logDir, { recursive: true });
    this.logPath = path.join(
      this.cfg.logDir,
      `server-${new Date().toISOString().replace(/[:.]/g, '-')}.log`,
    );
    this._logFd = fs.openSync(this.logPath, 'a');
    this._setStatus('starting');
    const args = this._buildArgs();
    console.log('[oystercatcher] spawning llama-server:', args.join(' '));
    console.log('[oystercatcher] log:', this.logPath);
    this.proc = spawn(this.cfg.llamaBin, args, {
      stdio: ['ignore', this._logFd, this._logFd],
      windowsHide: true,
    });
    this.proc.on('error', (err) => {
      this._setStatus('error', err);
    });
    this.proc.on('exit', (code, signal) => {
      this.proc = null;
      if (this.stopping) return;
      this._scheduleRestart(code, signal);
    });
  }

  _scheduleRestart(code, signal) {
    this.restarts += 1;
    if (this.restarts > 5) {
      this._setStatus('error', new Error(
        `server exited repeatedly (last: signal=${signal} code=${code}); giving up`,
      ));
      return;
    }
    const delay = Math.min(1000 * 2 ** (this.restarts - 1), 15000);
    this._setStatus('restarting', { attempt: this.restarts, delayMs: delay });
    this._timer = setTimeout(() => {
      this._spawn();
      // If it fails again, the exit handler schedules the next attempt.
      this._waitReady().catch(() => {
        try { this.proc?.kill('SIGKILL'); } catch { /* noop */ }
      });
    }, delay);
  }

  async _waitReady(timeoutMs = 180_000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (!this.proc) throw new Error('server process not running');
      try {
        const r = await fetch(`http://${this.cfg.host}:${this.port}/health`, {
          signal: AbortSignal.timeout(2000),
        });
        if (r.ok && /ok/i.test(await r.text())) {
          this.restarts = 0;
          this._setStatus('ready');
          return;
        }
      } catch { /* not up yet */ }
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error('server health check timeout');
  }

  async stop() {
    this.stopping = true;
    clearTimeout(this._timer);
    const p = this.proc;
    this.proc = null;
    if (p) {
      p.kill('SIGTERM');
      await new Promise((res) => {
        const t = setTimeout(res, 5000);
        p.once('exit', () => { clearTimeout(t); res(); });
      });
      if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
    }
    try { fs.closeSync(this._logFd); } catch { /* noop */ }
    this._setStatus('stopped');
  }

  _setStatus(status, extra) {
    this.status = status;
    this.emit('status', status, extra);
  }
}

// ---- API helpers -----------------------------------------------------------

export async function chatCompletion(baseUrl, messages, {
  maxTokens = 160, signal, tools, toolChoice, seed,
  model = MODEL_ALIAS, apiKey = '', sessionId,
  maxTokensField = 'max_tokens', sampling,
} = {}) {
  const payload = {
    // Local calls keep the old llama.cpp defaults; providers pass their own
    // sampling object (including {} to omit sampling fields entirely).
    ...(sampling ?? { temperature: 0 }),
    model,
    messages,
    [maxTokensField]: maxTokens,
    stream: false,
  };
  if (tools && tools.length) {
    payload.tools = tools;
    if (toolChoice) payload.tool_choice = toolChoice;
  }
  if (seed !== undefined) payload.seed = seed;
  const r = await fetch(chatCompletionsUrl(baseUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...requestHeaders(apiKey, { sessionId }) },
    body: JSON.stringify(payload),
    signal,
  });
  if (!r.ok) throw new Error(`chat ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const j = await r.json();
  return {
    text: j.choices?.[0]?.message?.content ?? '',
    toolCalls: j.choices?.[0]?.message?.tool_calls ?? null,
    timings: j.timings ?? null,
    usage: j.usage ?? null,
  };
}

// Streaming variant: parses llama-server SSE, accumulates content + tool_calls,
// and calls onContent(accumulatedText) as content deltas arrive.
export async function chatCompletionStream(baseUrl, messages, {
  maxTokens = 160, signal, tools, toolChoice, onContent,
  model = MODEL_ALIAS, apiKey = '', includeUsage = true, sessionId,
  maxTokensField = 'max_tokens', sampling, seed,
} = {}) {
  const payload = {
    // Local calls keep the old llama.cpp defaults; providers pass their own
    // sampling object (including {} to omit sampling fields entirely).
    ...(sampling ?? { temperature: 0 }),
    model,
    messages,
    [maxTokensField]: maxTokens,
    stream: true,
  };
  if (seed !== undefined) payload.seed = seed;
  // Some third-party OpenAI-compatible servers reject stream_options.
  if (includeUsage) payload.stream_options = { include_usage: true };
  if (tools && tools.length) {
    payload.tools = tools;
    if (toolChoice) payload.tool_choice = toolChoice;
  }
  const r = await fetch(chatCompletionsUrl(baseUrl), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      ...requestHeaders(apiKey, { sessionId }),
    },
    body: JSON.stringify(payload),
    signal,
  });
  if (!r.ok) throw new Error(`chat ${r.status}: ${(await r.text()).slice(0, 300)}`);

  // Tolerate endpoints that ignore stream:true and reply with a plain JSON body.
  const ctype = r.headers.get('content-type') || '';
  if (/application\/json/i.test(ctype) && !/event-stream/i.test(ctype)) {
    const j = await r.json();
    const msg = j?.choices?.[0]?.message ?? {};
    const text = typeof msg.content === 'string' ? msg.content : '';
    if (text) onContent?.(text);
    return {
      text,
      toolCalls: Array.isArray(msg.tool_calls) && msg.tool_calls.length ? msg.tool_calls : null,
      timings: j.timings ?? null,
      usage: j.usage ?? null,
    };
  }

  const reader = r.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let content = '';
  let timings = null;
  let usage = null;
  const toolCalls = new Map();

  const handleData = (data) => {
    if (!data || data === '[DONE]') return;
    let j;
    try { j = JSON.parse(data); } catch { return; }
    if (j.timings) timings = j.timings;
    if (j.usage) usage = j.usage;
    const choice = j.choices?.[0];
    if (!choice) return;
    const delta = choice.delta || {};
    if (typeof delta.content === 'string' && delta.content) {
      content += delta.content;
      onContent?.(content);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? 0;
        let cur = toolCalls.get(idx);
        if (!cur) {
          cur = { id: '', type: 'function', function: { name: '', arguments: '' } };
          toolCalls.set(idx, cur);
        }
        if (tc.id) cur.id = tc.id;
        if (tc.type) cur.type = tc.type;
        if (tc.function) {
          if (typeof tc.function.name === 'string') cur.function.name += tc.function.name;
          if (typeof tc.function.arguments === 'string') cur.function.arguments += tc.function.arguments;
        }
      }
    }
  };

  const processBuffer = (flush = false) => {
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      handleData(line.slice(5).trim());
    }
    if (flush && buf.trim()) {
      const line = buf.trim();
      if (line.startsWith('data:')) handleData(line.slice(5).trim());
      buf = '';
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      processBuffer();
    }
    buf += decoder.decode();
    processBuffer(true);
  } finally {
    try { reader.releaseLock(); } catch { /* noop */ }
  }

  const calls = [...toolCalls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, tc]) => tc);
  return {
    text: content,
    toolCalls: calls.length ? calls : null,
    timings,
    usage,
  };
}
