#!/usr/bin/env node
// Speed probe: text-only generations with the LFM3-1.7B config.
import { ServerSupervisor, chatCompletion } from '../src/main/server.js';
import { loadConfig } from '../src/main/config.js';

const cfg = loadConfig({ logDir: '/tmp/opencode/oystercatcher-smoke/logs' });
const sup = new ServerSupervisor(cfg);
await sup.start();
console.log(`[probe] ready at ${sup.baseUrl}, log: ${sup.logPath}`);

const prompts = [
  'Write exactly 120 words about a harbour at dawn. No title, no lists.',
  'List 20 common kitchen items, one per line, no numbering, no commentary.',
  'Explain in about 80 words why the sea is salty.',
];
for (const p of prompts) {
  const t0 = Date.now();
  const r = await chatCompletion(sup.baseUrl, [{ role: 'user', content: p }], { maxTokens: 300 });
  const t = r.timings ?? {};
  console.log(`[probe] "${p.slice(0, 40)}..." wall=${((Date.now() - t0) / 1000).toFixed(1)}s ` +
    `pp=${t.prompt_per_second?.toFixed?.(1)} gen=${t.predicted_per_second?.toFixed?.(1)} ` +
    `tokens=${r.usage?.completion_tokens}`);
}
await sup.stop();
console.log('[probe] done');
