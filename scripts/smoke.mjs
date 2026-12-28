#!/usr/bin/env node
// Split-pipeline smoke test (no Electron, no mic):
//   1. Cohere Transcribe 2 Nano ASR (transcribe.cpp) loads + transcribes a WAV clip
//   2. supervisor starts llama-server with LFM3-1.7B → text reply from transcript
//   3. SIGKILL the server → supervisor must auto-restart → chat again
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ServerSupervisor, chatCompletion } from '../src/main/server.js';
import { Transcriber } from '../src/main/transcriber.js';
import { loadConfig } from '../src/main/config.js';
import { buildBashTool } from '../src/main/tools.js';
import { cleanReply } from '../src/main/agent.js';

const OUT_DIR = '/tmp/opencode/oystercatcher-smoke';
fs.mkdirSync(path.join(OUT_DIR, 'logs'), { recursive: true });

const clip = process.argv[2]
  ?? path.join(os.homedir(), 'liquid-omni', 'bench', 'assets', 'voicemail_order.wav');
const wavBuf = fs.readFileSync(clip);
console.log(`[smoke] clip: ${clip} (${(wavBuf.length / 1024).toFixed(0)} KiB)`);

const cfg = loadConfig({ logDir: path.join(OUT_DIR, 'logs') });
const secs = (t0) => ((Date.now() - t0) / 1000).toFixed(1);

const asr = new Transcriber({
  modelPath: cfg.asrModelPath,
  threads: cfg.threads,
  language: cfg.asrLanguage,
  style: cfg.asrStyle,
});

// 1. ASR
let t = Date.now();
await asr.start();
console.log(`[smoke] 1. asr ready in ${secs(t)}s`);
t = Date.now();
const transcript = await asr.transcribeWav(wavBuf.toString('base64'));
console.log(`[smoke] 1. transcription ${secs(t)}s → ${JSON.stringify(transcript)}`);
if (!transcript) {
  console.error('[smoke] FAIL: empty transcript');
  asr.stop();
  process.exit(1);
}

// 2. text model
const sup = new ServerSupervisor(cfg);
sup.on('status', (s, extra) =>
  console.log(`[smoke] server: ${s}${extra?.message ? ` — ${extra.message}` : ''}`));

t = Date.now();
await sup.start();
console.log(`[smoke] 2. server ready at ${sup.baseUrl} in ${secs(t)}s`);

t = Date.now();
const res = await chatCompletion(sup.baseUrl, [
  { role: 'system', content: cfg.systemPrompt },
  { role: 'user', content: transcript },
], { maxTokens: 240, tools: [buildBashTool()], toolChoice: 'auto', seed: 42 });
const reply = cleanReply(res.text || '');
const toolArgs = res.toolCalls?.[0]?.function?.arguments ?? '';
console.log(`[smoke] 2. reply ${secs(t)}s → ${JSON.stringify(reply)}` +
  (toolArgs ? ` tool_call=${toolArgs.slice(0, 120)}` : ''));
if (res.timings) {
  console.log(`        pp=${res.timings.prompt_per_second?.toFixed?.(1)} ` +
    `gen=${res.timings.predicted_per_second?.toFixed?.(1)} tok/s ` +
    `latency=${((res.timings.prompt_ms ?? 0) + (res.timings.predicted_ms ?? 0)).toFixed?.(0)}ms`);
}
if (!reply && !toolArgs) {
  console.error('[smoke] FAIL: empty reply');
  await sup.stop();
  asr.stop();
  process.exit(1);
}

// 3. kill -9 → auto-restart → chat again
console.log('[smoke] 3. SIGKILL server, waiting for auto-restart...');
t = Date.now();
await new Promise((resolve, reject) => {
  const to = setTimeout(() => reject(new Error('restart timeout')), 120_000);
  const onStatus = (s) => {
    if (s === 'ready') { clearTimeout(to); sup.off('status', onStatus); resolve(); }
  };
  sup.on('status', onStatus);
  sup.proc.kill('SIGKILL');
});
console.log(`[smoke] 3. restarted + ready in ${secs(t)}s`);
const resC = await chatCompletion(sup.baseUrl, [
  { role: 'user', content: 'Say ok and nothing else.' },
], { maxTokens: 10 });
console.log(`[smoke] 3. post-restart chat → ${JSON.stringify(resC.text.trim())}`);

await sup.stop();
asr.stop();
console.log('[smoke] DONE — all stages passed');
