// Agent orchestrator: state machine + session-aware turns with the bash tool loop.
// Pipeline: mic WAV → Cohere ASR (transcriber.js) → LFM3-1.7B tool loop (bounded)
// → final text reply (toast).
// Ctrl+Alt+C runs the same ASR statelessly and copies the transcript to the clipboard.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { writeClipboard } from './clipboard.js';
import { chatCompletion, chatCompletionStream } from './server.js';
import { resolveLlm, isOpencodeEndpoint } from './llm.js';
import {
  buildBashTool, runBash, appendAuditLog, maybeBackgroundGuiCommand, isGuiLaunchCommand,
} from './tools.js';

export const STATE = {
  IDLE: 'idle',
  LISTENING: 'listening',
  PROCESSING: 'processing',
};

// LFM3 occasionally emits a stray closing think tag (e.g. "96.</think>96");
// keep the answer before the tag when present.
export function cleanReply(raw) {
  let text = (raw || '').trim();
  const close = text.indexOf('</think>');
  if (close !== -1) {
    const before = text.slice(0, close).trim();
    const after = text.slice(close + '</think>'.length).trim();
    text = before || after;
  }
  text = text.replace(/<\/?think>/g, '');
  text = text.replace(/^```[a-zA-Z]*\s*/, '').replace(/\s*```$/, '');
  text = text.replace(/`/g, '');
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/__([^_]+)__/g, '$1');
  return text.replace(/\s+/g, ' ').trim();
}

function logLlm(label, ms, r, firstTokenMs = null) {
  const t = r?.timings;
  let extra = '';
  if (t) {
    const pp = typeof t.prompt_per_second === 'number' ? t.prompt_per_second.toFixed(1) : '?';
    const gen = typeof t.predicted_per_second === 'number' ? t.predicted_per_second.toFixed(1) : '?';
    extra = ` [pp ${t.prompt_n ?? '?'} tok (cached ${t.cache_n ?? 0}) @ ${pp} tok/s, ` +
      `gen ${t.predicted_n ?? '?'} tok @ ${gen} tok/s]`;
  }
  const first = firstTokenMs != null
    ? `, first token ${(firstTokenMs / 1000).toFixed(1)}s`
    : '';
  console.log(`[oystercatcher] ${label}: ${(ms / 1000).toFixed(1)}s${first}${extra}`);
}

// Heuristic guard for streaming previews: if the user likely asked for an
// action, the first model call may emit a tool call (sometimes preceded by
// prose); don't stream that step's content to the toast so a tool-call
// preamble never flashes. Final replies (step > 0) and likely plain replies
// stream normally.
const ACTION_HINT = /\b(open|launch|start|close|create|make|delete|remove|move|copy|rename|find|list|show|run|execute|install|uninstall|write|read|save|download|set|change|turn|play|pause|stop|search|look up|what'?s my|who am i|how many|battery|volume|brightness|file|folder|directory|desktop|downloads|documents|pictures|music|videos)\b/i;

// Abortable delay used after auto-backgrounding a GUI app launch so the final
// reply doesn't appear before the app window has had a moment to show up.
function waitForGuiSettle(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(false); return; }
    const onAbort = () => { clearTimeout(t); resolve(false); };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function parseBashCall(tc) {
  const fn = tc?.function ?? {};
  const name = fn.name || 'bash';
  if (name !== 'bash') return { error: `unknown tool "${name}"` };
  let args = fn.arguments;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { return { error: 'invalid JSON arguments' }; }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { error: 'missing arguments' };
  }
  const command = args.command;
  if (typeof command !== 'string' || !command.trim()) {
    return { error: 'the command field was empty' };
  }
  return { command: command.trim() };
}

export class Agent extends EventEmitter {
  constructor({ supervisor, sessions, audioHost, transcriber, toast, cfg }) {
    super();
    this.sup = supervisor;
    this.sessions = sessions;
    this.audio = audioHost;
    this.transcriber = transcriber;
    this.toast = toast;
    this.cfg = cfg;
    this.state = STATE.IDLE;
    this.turnGen = 0;      // bumped on interrupt/abort/new-session; stale ops check it
    this.recSeq = 0;       // recording ids (stale recordings are discarded)
    this.activeRecId = null;
    this.activeMode = 'turn'; // 'turn' | 'transcribe'
    this.turnAbort = null;
    this.bashTool = buildBashTool(cfg.platform ?? process.platform);
    this._warming = false;
    // Dev mode (--record-test): save the mic WAV instead of running a turn.
    this.recordOnly = false;
    this.recordOnlyPath = null;

    this.audio.on('recording-stopped', (p) => this._onRecordingStopped(p));
    this.audio.on('recording-error', (p) => this._onRecordingError(p));
  }

  _set(state) {
    if (this.state === state) return;
    this.state = state;
    this.emit('state', state);
  }

  // ---- hotkey entry points -------------------------------------------------
  toggle() {
    switch (this.state) {
      case STATE.IDLE:
        return this.startRecording();
      case STATE.LISTENING:
        return this.stopRecording();
      case STATE.PROCESSING:
        this.abortTurn('interrupted by user');
        return;
    }
  }

  // New session: cancel a recording if one is in progress; otherwise reset the
  // session history (no recording started). Tray bird flaps via 'new-session'.
  newSession() {
    if (this.state === STATE.LISTENING) {
      this.activeRecId = null; // discard the in-flight recording result
      this.audio.send({ type: 'stop-recording' });
      this._set(STATE.IDLE);
      console.log('[oystercatcher] recording cancelled');
      return;
    }
    if (this.state === STATE.PROCESSING) this.abortTurn('new session');
    this.sessions.reset();
    this.emit('new-session');
    console.log('[oystercatcher] new session');
  }

  // Local llama-server readiness, or a configured custom endpoint.
  _llmReady() {
    const llm = resolveLlm(this.cfg.model);
    if (!llm.configured) {
      return { ready: false, reason: `Custom model not configured: ${llm.error}` };
    }
    if (llm.provider === 'local') {
      const status = this.sup?.status ?? 'missing';
      return status === 'ready'
        ? { ready: true, llm }
        : { ready: false, reason: `llama-server status: ${status}`, llm };
    }
    return { ready: true, llm };
  }

  // Chat endpoint + request options for the active provider.
  _chatTarget() {
    const llm = resolveLlm(this.cfg.model);
    if (llm.provider === 'custom') {
      const options = {
        model: llm.model,
        apiKey: llm.apiKey,
        includeUsage: false,
        maxTokensField: llm.maxTokensField,
        sampling: llm.sampling,
      };
      // OpenCode Go/Console ask for a stable session id per conversation.
      if (isOpencodeEndpoint(llm.baseUrl)) options.sessionId = `ses_${this.sessions.id}`;
      return { baseUrl: llm.baseUrl, options };
    }
    return {
      baseUrl: this.sup.baseUrl,
      options: { maxTokensField: llm.maxTokensField, sampling: llm.sampling },
    };
  }

  // Pre-warm llama-server's prompt cache with the exact system prompt + tool
  // schema so the first real turn doesn't pay cold prompt processing.
  // Remote endpoints have no local prompt cache to warm.
  async warmPromptCache() {
    if (this._warming) return;
    if (resolveLlm(this.cfg.model).provider !== 'local') return;
    if (!this.sup || this.sup.status !== 'ready') return;
    this._warming = true;
    const t0 = Date.now();
    try {
      const r = await chatCompletion(this.sup.baseUrl, [
        { role: 'system', content: this.cfg.systemPrompt },
        { role: 'user', content: 'Hello' },
      ], {
        maxTokens: 1,
        sampling: { temperature: 0, seed: 42 },
        tools: [this.bashTool],
        toolChoice: 'auto',
      });
      const t = r?.timings;
      const extra = t ? ` (pp ${t.prompt_n ?? '?'} tok, cached ${t.cache_n ?? 0} tok)` : '';
      console.log(
        `[oystercatcher] prompt cache warm: ${((Date.now() - t0) / 1000).toFixed(1)}s${extra}`,
      );
    } catch (e) {
      console.warn('[oystercatcher] prompt cache warm failed:', e.message);
    } finally {
      this._warming = false;
    }
  }

  // Ctrl+Alt+C: stateless transcription → clipboard (no LLM, no session).
  transcribeToggle() {
    if (this.state === STATE.LISTENING && this.activeMode === 'transcribe') {
      return this.stopRecording();
    }
    if (this.state !== STATE.IDLE) return;
    return this.startRecording({ mode: 'transcribe' });
  }

  // ---- recording ------------------------------------------------------------
  startRecording({ mode = 'turn' } = {}) {
    if (this.state !== STATE.IDLE) return;
    if (mode !== 'transcribe') {
      const check = this._llmReady();
      if (!check.ready) {
        this._fail('Model not ready', `${check.reason}. Try again in a few seconds.`);
        return;
      }
    }
    if (!this.transcriber?.ready) {
      this._fail('Transcription not ready',
        `ASR status: ${this.transcriber?.status ?? 'missing'}. Try again in a few seconds.`);
      return;
    }
    this.activeMode = mode;
    this.activeRecId = ++this.recSeq;
    this._set(STATE.LISTENING);
    this.audio.send({ type: 'start-recording', recId: this.activeRecId });
  }

  stopRecording() {
    if (this.state !== STATE.LISTENING) return;
    this.audio.send({ type: 'stop-recording' });
    // State transition happens when 'recording-stopped' arrives.
  }

  _onRecordingStopped({ wavB64, recId }) {
    if (recId !== this.activeRecId) return; // stale/discarded recording
    if (this.state !== STATE.LISTENING) return;
    if (!wavB64) { this._set(STATE.IDLE); return; }
    if (this.recordOnly) {
      fs.writeFileSync(this.recordOnlyPath, Buffer.from(wavB64, 'base64'));
      console.log('[oystercatcher] record-test: saved', this.recordOnlyPath);
      this._set(STATE.IDLE);
      return;
    }
    if (this.activeMode === 'transcribe') this._runTranscribe(wavB64);
    else this._runTurn(wavB64);
  }

  _onRecordingError(p) {
    const recId = typeof p === 'object' && p !== null ? p.recId : undefined;
    const msg = typeof p === 'object' && p !== null ? p.message : String(p);
    if (recId !== this.activeRecId) return; // stale start failure
    if (this.state !== STATE.LISTENING) return;
    this._fail('Microphone error', String(msg));
  }

  // ---- stateless transcription (Ctrl+Alt+C) ----------------------------------
  async _runTranscribe(wavB64) {
    this._set(STATE.PROCESSING);
    const gen = ++this.turnGen;
    const isCurrent = () => gen === this.turnGen;
    const t0 = Date.now();
    try {
      const text = (await this.transcriber.transcribeWav(wavB64)).trim();
      if (!isCurrent()) return; // cancelled during transcription
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      if (!text) {
        this._fail('No speech detected', 'Nothing was transcribed.');
        return;
      }
      const clipMode = await writeClipboard(text);
      const words = text.split(/\s+/).filter(Boolean).length;
      console.log(
        `[oystercatcher] transcribe: ${secs}s → ${words} words copied via ${clipMode}: ` +
        JSON.stringify(text.slice(0, 120)),
      );
      this.toast.show({
        kind: 'info',
        title: 'Copied to clipboard',
        body: `${words} word${words === 1 ? '' : 's'} transcribed`,
        ttl: 4000,
      });
      this._set(STATE.IDLE);
    } catch (err) {
      if (!isCurrent()) return;
      this._fail('Transcription failed', err?.message ?? String(err));
    }
  }

  // ---- turn ------------------------------------------------------------------
  async _runTurn(wavB64) {
    this._set(STATE.PROCESSING);
    const gen = ++this.turnGen;
    const isCurrent = () => gen === this.turnGen;

    const t0 = Date.now();
    let transcript;
    try {
      transcript = (await this.transcriber.transcribeWav(wavB64)).trim();
    } catch (err) {
      if (!isCurrent()) return;
      this._fail('Transcription failed', err?.message ?? String(err));
      return;
    }
    if (!isCurrent()) return; // interrupted during transcription
    if (!transcript) {
      this._fail('No speech detected', 'Nothing was transcribed; try again.');
      return;
    }
    console.log(
      `[oystercatcher] asr: ${((Date.now() - t0) / 1000).toFixed(1)}s → ` +
      JSON.stringify(transcript.slice(0, 120)),
    );

    // Build the turn locally and commit to session history only on success, so
    // aborts and failures never leave partial turns behind.
    const baseLen = this.sessions.history.length;
    const userMsg = { role: 'user', content: transcript };
    const local = [...this.sessions.history, userMsg];

    const abort = new AbortController();
    this.turnAbort = abort;
    const clearAbort = () => {
      if (this.turnAbort === abort) this.turnAbort = null;
    };

    const platform = this.cfg.platform ?? process.platform;
    const cwd = this.cfg.toolCwd ?? os.homedir();
    const timeoutMs = this.cfg.toolTimeoutMs ?? 30_000;
    const maxOutputBytes = this.cfg.toolMaxOutputBytes ?? 4096;
    const maxIterations = Math.max(1, this.cfg.toolMaxIterations ?? 5);
    const maxTokens = this.cfg.maxReplyTokens ?? 240;
    const allowInitialStream = !ACTION_HINT.test(transcript);
    let repairsUsed = 0;

    const commitTurn = (msgs) => {
      for (const m of msgs) this.sessions.push(m);
    };
    const finishWithText = (text, info = '') => {
      commitTurn([userMsg, { role: 'assistant', content: text }]);
      console.log(
        `[oystercatcher] turn: ${((Date.now() - t0) / 1000).toFixed(1)}s${info} → ` +
        JSON.stringify(text.slice(0, 120)),
      );
      clearAbort();
      this.toast.show({ kind: 'info', title: 'Oystercatcher', body: text, ttl: 8000 });
      this._set(STATE.IDLE);
    };
    // (declared before use in the loop below)

    try {
      for (let step = 0; step < maxIterations; step++) {
        if (!isCurrent()) return;
        const t1 = Date.now();
        let firstTokenAt = 0;
        let lastStreamAt = 0;
        let streamShown = false;
        const canStream = step > 0 || allowInitialStream;
        const onContent = (full) => {
          if (!canStream || !isCurrent() || abort.signal.aborted) return;
          if (!firstTokenAt) firstTokenAt = Date.now();
          const now = Date.now();
          if (!streamShown || now - lastStreamAt >= 50) {
            lastStreamAt = now;
            streamShown = true;
            const preview = cleanReply(full);
            if (preview) {
              this.toast.stream({ title: 'Oystercatcher', body: preview, kind: 'info' });
            }
          }
        };
        const target = this._chatTarget();
        const r = await chatCompletionStream(target.baseUrl, [
          { role: 'system', content: this.cfg.systemPrompt },
          ...local,
        ], {
          maxTokens,
          signal: abort.signal,
          tools: [this.bashTool],
          toolChoice: 'auto',
          onContent,
          ...target.options,
        });
        if (!isCurrent()) return; // interrupted during generation

        const rawCalls = Array.isArray(r.toolCalls) ? r.toolCalls : [];
        if (!rawCalls.length) {
          const text = cleanReply(r.text || '');
          if (!text) {
            clearAbort();
            this.toast.hide();
            this._fail('No response', 'The model returned an empty reply.');
            return;
          }
          logLlm(
            'llm reply',
            Date.now() - t1,
            r,
            firstTokenAt ? firstTokenAt - t1 : null,
          );
          local.push({ role: 'assistant', content: text });
          commitTurn(local.slice(baseLen));
          clearAbort();
          console.log(
            `[oystercatcher] turn: ${((Date.now() - t0) / 1000).toFixed(1)}s → ` +
            JSON.stringify(text.slice(0, 120)),
          );
          this.toast.show({ kind: 'info', title: 'Oystercatcher', body: text, ttl: 8000 });
          this._set(STATE.IDLE);
          return;
        }

        if (streamShown) this.toast.hide();
        logLlm('llm plan', Date.now() - t1, r);
        const calls = rawCalls.map((tc, idx) => (tc.id
          ? tc
          : { ...tc, id: `call_${step}_${idx}` }));
        local.push({ role: 'assistant', content: r.text || '', tool_calls: calls });

        for (let ci = 0; ci < calls.length; ci++) {
          const tc = calls[ci];
          const callId = tc.id;
          const parsed = parseBashCall(tc);
          if (parsed.error) {
            if (repairsUsed >= 1) {
              finishWithText("Sorry, I couldn't run that command.");
              return;
            }
            repairsUsed += 1;
            local.push({
              role: 'tool',
              tool_call_id: callId,
              name: 'bash',
              content: JSON.stringify({
                exit_code: 1,
                stdout: '',
                stderr: `Invalid tool call: ${parsed.error}. Retry with exactly one JSON argument {"command": "..."}.`,
              }),
            });
            continue;
          }

          const appCommands = this.cfg.appLaunchCommands ?? [];
          const command = maybeBackgroundGuiCommand(parsed.command, { platform, appCommands });
          const autoBackgrounded = command !== parsed.command;
          const guiLaunch = autoBackgrounded
            || isGuiLaunchCommand(command, { platform, appCommands });
          const tt = Date.now();
          const res = await runBash({
            command,
            cwd,
            timeoutMs,
            maxOutputBytes,
            signal: abort.signal,
            platform,
          });
          if (!isCurrent()) return;
          if (this.cfg.auditLogPath) {
            const entry = {
              ts: new Date().toISOString(),
              session: this.sessions.id,
              command,
              cwd,
              exit_code: res.exit_code,
              duration_ms: res.duration_ms,
              stdout_tail: res.stdout.slice(-4096),
              stderr_tail: res.stderr.slice(-4096),
            };
            if (autoBackgrounded) entry.requested_command = parsed.command;
            appendAuditLog(this.cfg.auditLogPath, entry);
          }
          console.log(
            `[oystercatcher] tool: ${((Date.now() - tt) / 1000).toFixed(1)}s ` +
            `exit=${res.exit_code} → ${JSON.stringify(command.slice(0, 120))}` +
            (autoBackgrounded ? ` (auto-backgrounded from ${JSON.stringify(parsed.command.slice(0, 80))})` : ''),
          );
          if (guiLaunch && res.exit_code === 0) {
            const waitMs = this.cfg.guiLaunchWaitMs ?? 1500;
            const settled = await waitForGuiSettle(waitMs, abort.signal);
            if (!settled || !isCurrent()) return;
            if (waitMs > 0) {
              console.log(`[oystercatcher] wait: ${(waitMs / 1000).toFixed(1)}s for GUI launch`);
            }
          }
          const toolResult = {
            exit_code: res.exit_code,
            stdout: res.stdout,
            stderr: res.stderr,
          };
          if (guiLaunch && res.exit_code === 0) {
            toolResult.note = 'GUI app launch requested; the window may take a moment to appear.';
          }
          local.push({
            role: 'tool',
            tool_call_id: callId,
            name: 'bash',
            content: JSON.stringify(toolResult),
          });
        }
      }
      finishWithText("Sorry, I couldn't finish that request.");
    } catch (err) {
      clearAbort();
      if (err?.name === 'AbortError' || !isCurrent()) return; // abortTurn already set IDLE
      this._fail('Turn failed', err?.message ?? String(err));
    }
  }

  abortTurn(reason) {
    this.turnGen += 1;
    this.turnAbort?.abort();
    this.turnAbort = null;
    this.toast.hide();
    this._set(STATE.IDLE);
    console.log(`[oystercatcher] turn ${reason}`);
  }

  _fail(title, body) {
    this.toast.show({ kind: 'error', title, body, ttl: 7000 });
    this._set(STATE.IDLE);
  }

  // ---- dev: run a full turn from a WAV file (no mic needed) ------------------
  async simulateTurn(wavPath) {
    if (this.state !== STATE.IDLE) {
      this.toast.show({ kind: 'error', title: 'Busy', body: 'Wait for the current turn.', ttl: 3000 });
      return;
    }
    try {
      const b64 = fs.readFileSync(wavPath).toString('base64');
      this.toast.show({ kind: 'info', title: 'Simulate turn', body: path.basename(wavPath), ttl: 2500 });
      await this._runTurn(b64);
    } catch (e) {
      this._fail('Simulate failed', e.message);
    }
  }

  // Dev: run the Ctrl+Alt+C transcription path from a WAV file (no mic needed).
  async simulateTranscribe(wavPath) {
    if (this.state !== STATE.IDLE) {
      this.toast.show({ kind: 'error', title: 'Busy', body: 'Wait for the current turn.', ttl: 3000 });
      return;
    }
    try {
      const b64 = fs.readFileSync(wavPath).toString('base64');
      await this._runTranscribe(b64);
    } catch (e) {
      this._fail('Transcribe failed', e.message);
    }
  }
}
