# Ternary-Bonsai-2-4B (PrismML llama.cpp) vs LFM3-1.7B — jjwelite CPU benchmark

Date: 2026-12-28 · Machine: **jjwelite** (i5-7500T, 4 cores/4 threads, 7.1 GiB RAM, CPU-only,
AVX2 → ggml `haswell` backend, Ubuntu 26.04). Firefox/desktop apps open during tests (load ~1–3);
compare rows within a table, not against idle-box numbers.

Candidate: [`prism-ml/Ternary-Bonsai-2-4B-gguf`](https://huggingface.co/prism-ml/Ternary-Bonsai-2-4B-gguf)
(Qwen3.5-4B hybrid-attention derivative, 4.21B params, ternary weights + Hadamard runtime) on
[PrismML-Eng/llama.cpp](https://github.com/PrismML-Eng/llama.cpp) fork `prism-b12397-30256a2`
(prebuilt Ubuntu x64 CPU binary, build 12397 / commit `30256a29a`).
Baseline: current app text model **LFM3-1.7B Q4_K_M** on llama.cpp **b13735** (`fd36a77cf`),
app config (`-t 4 -c 8192 -ngl 0 --parallel 1 --reasoning off --jinja`).

Files: `~/oyster-research/bonsai/` (binary, 4 GGUF files, SHA-256 verified against HF `SHA256SUMS`).
Raw JSON: `research/results/` (`bonsai_*`, `lfm3_*`, `llama_bench_*`), logs: `research/logs/`.

## TL;DR

**For the current voice assistant on this CPU-only box, Bonsai is not a viable upgrade yet.**
It is **6–9× slower at prompt processing** and **1.3–1.7× slower at token generation** than
LFM3-1.7B, which turns a cold tool call into **~62 s instead of ~6 s** and raises warm turn time
from **~4.7 s to ~7.8 s**, for roughly equal (slightly lower) task reliability.
Its advantages are cleaner/concise replies, Apache-2.0 licensing, smaller load-time RSS and
optional vision/thinking capability. The Prism fork itself is fine on CPU (Qwen3.5-2B Q4_K_M
runs at normal speed on it) — the ternary CPU kernels are the bottleneck.

### Raw speed — `llama-bench`, 4 threads, `-ngl 0`, pp512 / tg128

| Engine / model | pp512 tok/s | tg128 tok/s |
|---|---:|---:|
| **LFM3-1.7B Q4_K_M** (b13735, `-fa auto`, app default) | **74.29 ± 1.76** | **11.19 ± 0.79** |
| LFM3-1.7B Q4_K_M (b13735, `-fa on`) | 83.67 ± 4.50 | 13.69 ± 0.05 |
| LFM3-1.7B on Prism fork | — fails to load (`unknown model architecture: 'lfm3'`) | — |
| Bonsai **PTQ1_0** (Prism, `-fa on`) | 9.65 ± 0.03 | 6.62 ± 0.11 |
| Bonsai **PQ2_0** (Prism, `-fa on`) — default packing | 9.39 ± 0.08 | 8.49 ± 0.01 |
| Bonsai **Q2_0** (Prism, `-fa on`) | 11.73 ± 0.02 | 7.86 ± 0.08 |
| Bonsai **Q2_0** (**stock b13735**, `-fa on`) | 12.04 ± 0.21 | 8.12 ± 0.28 |
| Control: Qwen3.5-2B Q4_K_M (b13735) | 72.31 ± 5.01 | 11.09 ± 0.48 |
| Control: Qwen3.5-2B Q4_K_M (Prism fork) | 66.33 ± 3.87 | 10.81 ± 0.52 |

- Prompt-processing slowdown is **~6.2–7.9×** (LFM3 74–84 vs Bonsai 9.4–12 tok/s).
- Generation slowdown is **~1.3–1.7×** (LFM3 11.2–13.7 vs Bonsai 6.6–8.5 tok/s; probes showed 10 vs 6.3).
- `-fa on` made no real difference for LFM3 on recheck (pp256 65.6 vs 63.2, tg64 11.5 vs 11.7);
  the apparent `fa_on` gain in the first run was desktop-load variance. Treat LFM3 as ~74 pp / ~11 tg typical.
- Best Bonsai packing on CPU: **PQ2_0** for generation (8.49), **Q2_0** for prompt processing (11.7–12.0);
  PTQ1_0 is smallest (0.95 GB) but slowest. **Q2_0 also runs on stock b13735** — no fork needed.
- Prism fork does not recognize LFM3, but runs regular Qwen3.5-2B Q4_K_M at normal speed → the fork's
  CPU backend is fine; the custom ternary kernels/Hadamard path is what is slow on x86 AVX2.

### App-style server (8K ctx, thinking off) — load time, RSS, prompts

| | LFM3-1.7B Q4_K_M | Bonsai PQ2_0 |
|---|---:|---:|
| Server ready (first load, 8K) | 6.27 s | 4.80 s |
| RSS after load (8K ctx) | 1761 MB | 1522 MB |
| RSS after probe run (8K) | 1825 MB | **2824 MB** (see note) |
| Server ready / RSS (4K, agent bench) | 2.0–3.8 s / 1863 MB | 1.5–1.8 s / 1394 MB |
| RSS after 16-task bench (4K) | 1914 MB | 1675 MB |

RSS note: Bonsai's RSS grows as new prompt shapes are seen (e.g. +64 MB on first request, +108 MB
when a different prompt returned; repeated identical requests add ~3 MB). Over the mixed 8K probe
(prompts + long generations) it reached 2.82 GB; with MTP 3.15 GB. At 4K with the 16-task agent
battery it stayed lower (1.67 GB). Budget ~2.8 GB worst case at 8K vs ~1.8 GB for LFM3.

Generation probes (same 3 prompts as `scripts/probe_speed.mjs`, max_tokens 300;
LFM3 temp 0/seed 42; Bonsai non-thinking recommended sampling temp 0.7/top_p 0.8/top_k 20/
presence_penalty 1.5/seed 42 + `enable_thinking:false`):

| Prompt | LFM3 wall / gen tok/s | Bonsai PQ2_0 wall / gen tok/s |
|---|---|---|
| 120 words harbour at dawn (164 vs 176 tok) | 16.84 s / 10.07 | 27.43 s / 6.69 |
| same, cached prefix | 16.23 s / 10.12 | 28.28 s / 6.27 |
| list 20 kitchen items | 30.67 s / 9.91 (**hit 300-tok cap, duplicates**) | 10.44 s / 6.30 (58 tok, clean) |
| ~80 words why sea is salty | 8.60 s / 9.78 | 12.60 s / 6.27 |

Cold prompt processing (the app's ~600-token system prompt + tool schema):
- LFM3 first tool-call step: **6.15 s** (pp 76.1 tok/s, 1 tool call).
- Bonsai first tool-call step: **61.58 s** (pp 9.8 tok/s, gen 6.5 tok/s), total first task **64.1 s**.
- The app pre-warms this prefix at server-ready; with Bonsai that warm-up would take ~60 s
  (vs ~6 s for LFM3) and block the single slot while running.

### Bash-agent battery (no commands really executed; same prompts as previous research)

v3 = refined prompt + missing-command retry loop, 12 actions + 4 plain:

| Model (v3) | Actions /12 | Plain /4 | Median task wall | Sum 16 tasks | Mean step pp / gen |
|---|---:|---:|---:|---:|---:|
| **LFM3-1.7B Q4_K_M** (fresh rerun) | **11** | **4** | **4.70 s** | **73.5 s** | 52.0 / 11.1 tok/s |
| Bonsai PQ2_0, recommended sampling | 10 | 4 | 7.81 s | 154.7 s | 19.4 / 6.6 tok/s |
| Bonsai PQ2_0, greedy (temp 0) | 10 | 4 | 7.79 s | 158.4 s | 19.5 / 6.6 tok/s |

- Bonsai miss (both samplings): `list_desktop`, `username`.
  Recommended sampling emitted the commands as **plain text** (`nautilus ~/Desktop`, `echo $USER`)
  instead of calling the tool; greedy opened `nautilus ~/Desktop` (same behaviour as LFM3's single
  miss) and refused `username` ("run `whoami` in your terminal").
- LFM3's single miss: `list_desktop` (opened `nautilus ~/Desktop`; regex battery expects `ls/find/tree`).
- Median step wall: LFM3 2.26 s vs Bonsai 2.73 s (rec) / 3.37 s (greedy).

v2 = original prompt, first tool call scored + follow-up reply after simulated result:

| Model (v2) | Actions /12 | Post-reply ok /12 | Plain /4 | Median first call |
|---|---:|---:|---:|---:|
| LFM3-1.7B Q4_K_M (fresh rerun) | 9 | 10 | 3 | **2.21 s** |
| Bonsai PQ2_0, recommended | 9 | 11 | 4 | 5.68 s |

- Bonsai v2 misses: `open_youtube` (opened Firefox without URL), `list_desktop` (`/home/$USER/Desktop` path), `username` (no tool call). LFM3 misses: `open_settings` (`settings`), `open_downloads` (`ls`), `pdf_documents` (`ls -la`), `no_tool_hello` (spurious tool call).
- First v2 task cold: 56.2 s (Bonsai) vs 7–8 s (LFM3).

### Quality observations

- **Bonsai replies are cleaner and shorter**: "Done.", "Firefox is now running.", "Terminal opened.",
  exact one-word QA answers; follows "one per line, no numbering" cleanly (20 kitchen items in 58
  tokens vs LFM3 hitting 300 tokens with numbering + duplicates).
- **LFM3 leaks reasoning/formatting** even with `--reasoning off` (e.g. `12 times 8 is 96.</think>96`,
  "We need to answer the question…", LaTeX derivations for 17×23). The app already post-processes some
  of this; Bonsai would need less of it.
- Quick 10-question general QA (math, capitals, symbols, translations): **9/10 each** (LFM3 missed
  Shakespeare; Bonsai answered Sydney for Australia's capital). Too small to rank general knowledge,
  but Bonsai is a 4B-class model with thinking mode available — thinking-off is what suits voice.
- No vision tests (mmproj `Q8_0` 0.37 GB exists; app is text-only per v1 scope). No thinking-on
  latency tests (card notes 3,000+ thinking tokens on simple prompts — at 6–8 tok/s that is minutes).

### Speculative decoding (MTP) on CPU

`Ternary-Bonsai-2-4B-PQ2_0-MTP-Q8_0.gguf` + `--spec-type draft-mtp --spec-draft-n-max 2
--spec-draft-n-min 0 --spec-draft-p-min 0`:
- Draft acceptance 0.42–0.62 (recommended sampling) / 0.48 (greedy), mean accepted len ~1.8–2.2.
- Gen speed ~6.3 tok/s (recommended) and 7.81 tok/s (greedy) vs plain 8.49 in llama-bench → **no
  speedup on CPU**; load RSS +127 MB (1649 MB) and after-use RSS 3.15 GB. Not worth it here.
- DFlash2 not tested (card says it slows general chat and is for copy-heavy edits).

### Size / licensing / compatibility

| | LFM3-1.7B Q4_K_M | Ternary-Bonsai-2-4B |
|---|---|---|
| Weights on disk | 1.10 GB | 0.95 GB (PTQ1_0) / 1.15 GB (PQ2_0) / 1.21 GB (Q2_0) / 1.27 GB (MTP) |
| Runtime | llama.cpp b13735 (existing, 62 MB dir) | Q2_0: same b13735 works; PQ2_0/PTQ1_0/MTP: Prism fork (prebuilt tar 20 MB) |
| License | LFM Open Licence v1.0 (commercial <$10M clause) | Apache-2.0 |
| Extra inputs | text only | vision via separate mmproj (Q8_0 0.37 GB / BF16 0.68 GB), 262K ctx |

## Recommendation

1. **Keep LFM3-1.7B Q4_K_M for Oystercatcher on jjwelite.** The latency cost is large and hits the
   app's critical path (cold/warm prompt processing on every tool-loop step), while the agent score
   is not better (v3 10/12 vs 11/12; v2 9/12 both, Bonsai plain 4/4 vs 3/4).
2. **Re-evaluate Bonsai if** the app moves to GPU (CUDA/Metal — the ternary kernels target these)
   or if vision/thinking or Apache-2.0 licensing becomes a requirement. If you need an Apache-2.0
   text model on CPU today, the earlier **Qwen3.5-2B MTP Q4_K_M** result (10/12 actions, 4/4 plain,
   median 4.4 s) is still the closer fit.
3. **If you try Bonsai anyway on this box:** use **PQ2_0** on the Prism fork for best generation speed
   or **Q2_0 on the existing b13735** (no new binary, best pp); run with `--reasoning off`
   and/or `"chat_template_kwargs": {"enable_thinking": false}` plus non-thinking sampling
   (`temperature=0.7, top_p=0.8, top_k=20, min_p=0, presence_penalty=1.5, repeat_penalty=1.0,
   repeat_last_n=64`) — greedy scored identically here. Keep context at 4096 if possible, pre-warm
   the prompt cache before advertising "ready", and expect ~2.8 GB RSS worst case at 8K.

## Reproduce

```bash
# llama-bench matrix (saves JSON under ~/oyster-research/bonsai/results, see script for paths)
python3 research/bonsai_llama_bench.py --resume
# server load/RSS/text probes + 10-question QA
python3 research/bonsai_probe.py --label lfm3_probe --bin ~/liquid-omni/bin/llama-b13735/llama-server \
  --model ~/liquid-omni/models/liquid/lfm3-1.7b/LFM3-1.7B-Q4_K_M.gguf \
  --server-args "-t 4 -c 8192 -ngl 0 --parallel 1 --reasoning off --jinja" \
  --req-extra '{"temperature":0,"seed":42}' --general-qa
python3 research/bonsai_probe.py --label bonsai_pq2_probe \
  --bin ~/oyster-research/bonsai/bin/llama-prism-b12397-30256a2/llama-server \
  --model ~/oyster-research/bonsai/models/Ternary-Bonsai-2-4B-PQ2_0.gguf \
  --server-args "-t 4 -c 8192 -ngl 0 --parallel 1 --reasoning off --jinja -fa on" \
  --req-extra '{"chat_template_kwargs":{"enable_thinking":false},"temperature":0.7,"top_p":0.8,"top_k":20,"min_p":0.0,"presence_penalty":1.5,"repeat_penalty":1.0,"repeat_last_n":64,"seed":42}' --general-qa
# bash-agent batteries (v2 / v3)
python3 research/bonsai_agent_bench.py --config lfm3_17b --version v3 --tag fresh
python3 research/bonsai_agent_bench.py --config bonsai_pq2_rec --version v3 --tag rec
python3 research/bonsai_agent_bench.py --config bonsai_pq2_greedy --version v3 --tag greedy
python3 research/bonsai_agent_bench.py --config bonsai_pq2_rec --version v2 --tag rec
```
