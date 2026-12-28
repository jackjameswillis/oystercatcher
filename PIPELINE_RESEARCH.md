# Split ASR + text-generation pipeline — research & recommendation

Date: 2026-12-28 · Machine: **jjwelite** (i5-7500T, 4 cores, 7.1 GiB RAM, CPU-only, Ubuntu 26.04,
GNOME/Wayland; desktop session active during tests, load average ~3–4, so absolute times are on the
slow side — compare models within a table, not against idle-box marketing numbers).

Context: audio output (TTS) was removed from the app on 2026-12-28; replies are text toasts only.
That removes the main reason to keep LFM3-Omni-2B, and makes a split pipeline attractive: a small
fast ASR model transcribes the mic clip to text, and a text-only model handles the agent turn
(tool calls + reply). This document evaluates the options and recommends one, with local
measurements. **Implemented 2026-12-28:** Cohere Q4_K_M + LFM3-1.7B are wired into the app
(see §3; models now live under `~/liquid-omni/models/liquid/lfm3-1.7b/` and
`~/liquid-omni/models/cohere/`), replies are final-reply-only toasts, and `Ctrl+Alt+C` uses the
same ASR worker → clipboard.

---

## TL;DR — recommendation

| Role | Pick | Why |
|---|---|---|
| **ASR** | **Cohere Transcribe 2 Nano Q4_K_M** (335 MB, Apache-2.0) via [transcribe.cpp](https://github.com/handy-computer/transcribe.cpp) | 11–13× realtime on this box, 0.4–1.8 s for 5–21 s clips, only ≈0.5 GB RAM; default for tailscribe CPU. Q4_K_M is faster and smaller than the Q8_0 already running in tailscribe, with the same transcript quality. |
| **Text / agent** | **LFM3-1.7B Q4_K_M** (1.10 GB, LFM Open Licence v1.0) on llama-server, no drafter needed | Built for local agents/tool calling (BFCL V4 71.4, ToolSandbox 80.4); best of the local candidates on our bash-agent battery (**11/12** actions + **4/4** plain replies with the installed-apps prompt and error-retry loop). Warm tool-call turns ≈1–2.5 s; server RSS ≈1.9 GB. |
| Fallback (Apache-2.0 required) | **Qwen3.5-2B MTP Q4_K_M** (1.33 GB, Apache-2.0) | Very close on our battery (10/12 actions, 4/4 plain), cleaner prose, slightly faster median in the retry loop, but higher RAM (2.1 GB) and missed one extra action ("open YouTube in Firefox"). |

**Expected warm latency** for a short command: mic clip → Cohere ~0.4–1.5 s → LFM3 tool call ~1–2 s
→ bash → LFM3 final sentence ~1 s. Total ≈ **2.5–4.5 s** after recording stops (vs ~5–7 s now for
Omni direct-audio, and Omni cannot do a multi-step bash loop well). Total RAM ≈ 0.53 + 1.87 =
**2.4 GB** (+ Electron), same as today's Omni server; disk drops from ~1.76 GB (Omni + mmproj +
drafter) to ~1.43 GB (Cohere + LFM3), and the whole `<__media__>`/mmproj requirement disappears.

Everything below is the evidence behind that recommendation.

---

## 1. ASR options

### Local measurements (this box, warm model, sequential runs)

| Engine / model | 5 s clip | 14.6 s clip | 21–22 s clip | 59 s clip | Peak RSS | Notes |
|---|---:|---:|---:|---:|---:|---|
| **Cohere Transcribe 2 Nano Q4_K_M** (335 MB) | **0.41–0.65 s** (7.6–12.1×) | **1.26–1.32 s** (11.1–11.6×) | **1.62–1.81 s** (11.6–12.9×) | — | **533 MB** | Model load 0.08 s. Transcripts equal to Q8 on clips (digits/email correct). |
| Cohere Transcribe 2 Nano Q8_0 (528 MB) | — | 1.7 s / 1.64–1.85 s | 2.4 s / 3.1 s | 6.1–7.9 s (7.5–9.7×) | 713–945 MB | Currently used by tailscribe (`127.0.0.1:8123`); cold first request took 5.7 s. Q4 is ~30% faster, ~180 MB smaller. |
| LFM3-Omni-2B ASR (current path) | — | 2.7–6.5 s | 4.8–16.9 s (cold 16.9 s) | 25.2 s (2.4×) | ~2.4 GB (shared server) | Slower, and misheard phone/invoice digits on the source clips. |
| Qwen3-ASR-0.6B Q8_0 (+ mmproj Q8) | — | 3.9 s | 6.7 s | — | 1.72 GB | Load 3.2 s; accurate on digits, but 3–4× slower than Cohere Q4 and much heavier. |

Source: `research/asr_bench.py`, `research/results/`, `~/liquid-omni/docs/reports/cohere_vs_omni_asr.md`,
`~/liquid-omni/docs/reports/vl_pipeline_report.md`, `~/tailscribe/docs/cpu-benchmark.md`.
(Why both Q8 and Q4? Tailscribe's resident service uses Q8_0; the standalone Python run measured Q4
and Q8 under the same harness. The simultaneous first run was discarded — both processes fought for
the 4 cores.)

### External evidence

- **Cohere Transcribe 2 Nano** (CohereLabs, Apache-2.0, 14 languages): Open ASR Leaderboard all 9
  sets 5.77% WER (Nano) vs 4.97% (full 2B); LibriSpeech test-clean 1.59% WER for **every** quant from
  Q4_K_M up (handy-computer GGUF card). Tailscribe's own 499 s fixture: Q4_K_M **13.7× realtime,
  2.50% WER, 763 MB**; Q8_0 10.3× / 2.59% / 945 MB.
- **Runtime**: transcribe.cpp is MIT, CPU/CPU-Vulkan/CUDA, with Python, Rust, C/C++, CLI and
  **TypeScript/Node bindings** (`transcribe-cpp` npm 0.6.0; koffi + optional prebuilt packages
  `@transcribe-cpp/linux-x64-cpu-vulkan`, `win32-x64-cpu-vulkan`, `darwin-*`; Node ≥22). The Node
  binding fits Electron's main process with no Python dependency; input is mono 16 kHz float32 PCM,
  which is exactly what the app's WAV recorder already produces (convert Int16→Float32 in JS).
- Other options rejected for this box: Parakeet Ultra Q8_0 (7.5×, 1.77 GB, 3.28% WER), Parakeet
  Unified (6.0×, 3.1 GB), faster-whisper small.en int8 (3.9×, 1.46 GB, 4.57% WER), Moonshine
  Streaming Medium (3.3–3.7×, short clips only), Qwen3-ASR-0.6B (see table; heavy/slow).
- If we need multilingual later, Cohere Nano already covers 14 languages; language hint is a
  parameter (`TAILSCRIBE_LANGUAGE=en` today).

**ASR verdict:** Cohere Transcribe 2 Nano **Q4_K_M** is the clear winner — 2–3× faster than Omni
ASR, 3× lighter than Qwen3-ASR, better digit accuracy, Apache-2.0, and a ~0.5 s warm turn on voice
commands. Use the `transcribe-cpp` Node binding (prototype first; fallback is spawning
`transcribe-cli` or a tiny resident helper).

---

## 2. Text generation / agent options

Requirements: native tool calling via llama-server (`tools=[bash]`), fast on 4 CPU cores / 7.1 GiB,
good at simple desktop actions ("open Firefox", "create a folder on my desktop"), short plain-text
answers for small talk, no thinking-token blowups.

### Bash-agent battery (local)

Protocol (scripts in `research/`): 12 desktop action tasks (open Firefox/Terminal/Calculator/Files/
Settings/Downloads/YouTube, mkdir on Desktop, list Desktop, username, find PDFs, write notes.txt)
+ 4 plain-chat tasks (math, greeting, identity, thanks). One `bash(command)` tool, `tool_choice=auto`,
temperature 0, seed 42, `--reasoning off`, `--jinja`. **No real commands are executed**: tool results
are simulated. `v2` = first tool call scored, system prompt contains an installed-apps hint
(`Firefox = firefox; Files = nautilus; Terminal = ptyxis; Calculator = gnome-calculator;
Settings = gnome-control-center; Text Editor = gnome-text-editor`), plus one simulated tool-result
turn. `v3` = refined prompt (use listed launch commands, open folders with file manager instead of
`ls`, don't call tools for small talk) + a realistic loop: a missing binary returns `exit_code 127`
and the model can retry (up to 3 tool calls + final reply). Times are model wall time only.

**v2 (same prompt across all models):**

| Model (quant) | Size / RSS | Load | Actions /12 | Plain /4 | Median first call | Notes |
|---|---|---:|---:|---:|---:|---|
| **LFM3-1.7B Q4_K_M + DSpark n=9** | 1.10 GB + 0.19 GB / ~1.9 GB | 5.5 s | **10** | 3 | 2.04 s | Best action score; one stray-tag quirk on math (`…96</think>96`); one over-eager tool call for "Say hello". |
| LFM3-1.7B Q4_K_M no drafter | 1.10 GB / 1.87 GB | 2.0 s | 9 | 3 | 2.22 s | Drafter gives no clear win on short outputs; skip it (saves load time/disk). |
| Qwen3.5-2B MTP Q4_K_M | 1.33 GB / 2.11 GB | 5.5 s | 8 | 4 | 2.49 s | Clean prose; missed YouTube URL, username, PDF search. |
| MiniCPM5-1B Q4_K_M | 0.66 GB / ~1.16 GB | 2.8 s | 5 | 2 | 2.38 s | Native tool calls work but commands were often wrong/hallucinated; replies leak reasoning ("The user wants…"). |
| LFM3-Omni-2B Q4_K_M + mmproj + DSpark | 1.61 GB + drafter / ~2.4 GB | 9.8–11 s | 4 | 4 | 2.32 s | Current model; text-only agent is not its strength. |
| Qwen3.5-0.8B MTP Q4_0 | 0.52 GB / ~1.5 GB | 3.3 s | 3 | 3 | **1.32 s** | Fastest, but unreliable auto tool choice (often no call or nonsense commands). |

**Why the installed-apps hint matters:** with a generic prompt (v1, no app list) LFM3-1.7B scored
6/12 and most models emitted macOS-style `open Calculator` / `open -a …` / `bash --version` commands.
After adding the hint, LFM3 jumped to 10/12. The app can generate this list from
`/usr/share/applications/*.desktop`, `~/.local/share/applications`, and
`/var/lib/snapd/desktop/applications` (parse `Name=`/`Exec=`, drop `%u/%F`, skip `NoDisplay=true`).

**v3 (refined prompt + missing-command retry loop):**

| Model | Actions /12 | Plain /4 | Median action turn (all model calls) | Notes |
|---|---:|---:|---:|---|
| **LFM3-1.7B Q4_K_M (no drafter)** | **11** | **4** | **5.25 s** (range 3.3–8.6 s) | `settings` → retried `gnome-control-center` after 127. Only "miss" is "show files on desktop" opening `nautilus ~/Desktop` (arguably correct). |
| Qwen3.5-2B MTP Q4_K_M | 10 | 4 | 4.4 s (range 3.6–11.2 s) | Missed YouTube URL (`firefox &`); "show files" opened Nautilus. |

Example LFM3 v3 trajectory (`open_settings`): `Settings` → simulated 127 command-not-found →
`gnome-control-center` → final "Settings app is now open." That repair loop is exactly the M1 bash
tool loop we need anyway.

### Prompt caching is a big part of the speed

With a byte-identical system prompt + tool schema, llama-server caches the ~300-token prefix. In
the measurements the **first** request processed 312 prompt tokens (wall 5.0–9.2 s under load);
every subsequent request processed only 14–24 new tokens and took **~1–2.5 s**. Keep dynamic text
(time, app list changes) out of the system prefix or put it at the end.

### External evidence

- **LFM3-1.7B** (Liquid AI, 1.73B, LFM Open Licence v1.0, text-only, 256K ctx, hybrid thinking):
  post-trained for local agents/tool use. Model card: BFCL V4 **71.39**, ToolSandbox **80.36**,
  AutomationBench **41.29**, IFEval 96.66, LiveCodeBench v6 73.46. Liquid docs confirm XML tool
  calls parsed by llama.cpp's Jinja template into standard OpenAI `tool_calls`. LFM's card itself
  warns it is not recommended for agentic coding or complex multi-step reasoning — fine for basic
  desktop actions, not for unattended complex work. Third-party CPU tests: 24.2 tok/s / 82.9 pp512 /
  1.78 GB RSS on a Xeon (llmbits, 32/39); fastest + lightest on a laptop CPU with every tool call
  right (Second Talent, 13.4 tok/s, 1.3 GB). One negative report (Hannah Co) found permission
  mistakes in 55 background-work cases — reinforces keeping the loop bounded, validated and audited.
- **Qwen3.5-2B** (Alibaba, 2.3B, Apache-2.0, text+vision, hybrid thinking, MTP in Unsloth GGUFs):
  strongest general-purpose alternative; third-party CPU: 17.7 tok/s / 79.5 pp512 / 2.3 GB RSS
  (llmbits), 7.9 tok/s on another laptop (Second Talent, 7.5/11), 3/3 tool tasks on a CPU Xeon box
  (llmbits). Qwen3.5-0.8B is much faster with MTP (36.8 tok/s in local docs) but auto tool choice is
  weak — earlier generic tool battery 1/4 default, 4/4 only with `tool_choice=required` or a very
  strong "must call" prompt, and our bash battery agreed (3/12).
- **MiniCPM5-1B** (Apache-2.0): great generic native XML tool calls in the old battery (4/4) but
  weak command knowledge on Linux tasks and verbose leakage; no drafter. MiniCPM5-2B (1.56 GB,
  16 tok/s, 3.1 GB RSS on Xeon) is heavier and not clearly better.
- **Gemma 4 E2B** (Apache-2.0): strong generalist/tool calls in third-party CPU tests (6/6) but
  4.3 GB weights / 4.4–5.2 GB RAM, 6–10 tok/s — too heavy/slow on 7.1 GiB alongside ASR.
- **Qwen3-4B / Granite 4.1 3B / Qwen3-8B**: Qwen3-4B is excellent at tool calls in third-party CPU
  tests (20/20 basic, 19/20 with distractors, 3/5 two-step, ~3.5 s/request) but needs ~3.7 GB RAM
  and is slower; Granite 4.1 3B (~2.8 GB, 12.8 tok/s, 5/6 tool calls) is a maybe. Both are too big
  to pair comfortably with desktop apps + ASR on this 7.1 GiB box.
- **Specialized tool-call fine-tunes** (worth watching, not the default): `mini-agent-v2`
  (Qwen2.5-Coder-1.5B fine-tune; 86.2% BFCL non-live / 65.7% live, 50.3% NL2SH bash, 824 MB Q3_K_M),
  SHELLper (Qwen3-0.6B bash multi-turn fine-tune, vendor claims 100% on its test set), `toolcall-2b`
  (Qwen3.5-2B routing fine-tune, ~33 tok/s on ARM). Small single-author projects (59–2k downloads) —
  re-check before trusting; would need their own prompt/tool-call protocol validated.

### Model config that measured well

```bash
# Text/agent model (LFM3-1.7B) — no mmproj, no TTS, no drafter needed
llama-server \
  -m LFM3-1.7B-Q4_K_M.gguf \
  -t 4 -c 8192 -ngl 0 --parallel 1 \
  --reasoning off --jinja --no-webui
```

- `--reasoning off` makes LFM3's Jinja template emit `enable_thinking=false`; with thinking on it
  spends hundreds of tokens reasoning (too slow for voice).
- `--jinja` is enabled by default in b13735 but pass it explicitly; LFM3/Qwen3.5/MiniCPM tool calls
  all surface as OpenAI `tool_calls`.
- **Skip the official LFM3 DSpark drafter** for this workload: on short tool-call/answer outputs it
  gave no real speedup (2.04 s vs 2.22 s median) while adding ~3.5 s load and 191 MB disk; docs also
  note Q4 targets gain little. Keep `--spec-type draft-mtp --spec-draft-n-max 3` only if we pick
  Qwen3.5-2B instead.
- `MiniCPM5-1B` needs no extra flags beyond `--reasoning off`; `Qwen3.5-0.8B/2B` MTP GGUFs use
  `--spec-type draft-mtp --spec-draft-n-max 3`.
- Minor LFM3 quirk: on `"What is 12 times 8?"` with tools attached, content was
  `12 times 8 is 96.</think>96` (both with and without drafter). Strip `</think>`/stray tails in the
  app's reply post-processing (or validate) rather than relying on the model.

---

## 3. Recommended architecture

```
mic (hidden host) ── 16 kHz mono PCM16 WAV
      │
      ▼
[ASR worker] Cohere Transcribe 2 Nano Q4_K_M (transcribe.cpp, resident)
      │  transcript text (~0.4–1.5 s warm)
      ▼
[Agent] LFM3-1.7B Q4_K_M (llama-server, text-only, tools=[bash])
      │  system prompt + installed-apps list + sessions history  (stable prefix → prompt cache)
      ├─ tool_calls? → validate → run bash (timeout, audit JSONL) → tool result → loop (max 5)
      └─ plain text → toast popup (no TTS) → IDLE
```

- **Two workers, one supervisor pattern**: keep `ServerSupervisor` for llama-server (LFM3-1.7B);
  add a small ASR module using the `transcribe-cpp` Node binding (or bundled CLI/helper) that
  keeps the Cohere session resident (load is only ~0.05–0.1 s anyway). Both can start at launch;
  health/restart handling stays in main.
- **Turn flow**: stop recording → transcribe → push `{role:'user', content: transcript}` →
  `chatCompletion(baseUrl, messages, { tools:[bash] })` → bash loop → final toast. Optionally show
  the transcript in the toast briefly while the model works. Cancelling during PROCESSING aborts
  the fetch/loop as today.
- **System prompt**: stable; include the installed-apps list (generated at startup from `.desktop`
  files), the bash tool rules (open apps in background, use listed launch commands, open folders
  with the file manager, don't call tools for small talk), and the M1 tool-loop guardrails.
  Keep it byte-identical across turns; put any dynamic context *after* it.
- **`Mod+C` transcribe→clipboard** reuses the same ASR worker (no LLM, no session) and becomes much
  faster than Omni ASR.
- **Distribution**: models drop from ~1.76 GB (Omni + mmproj Q8 + drafter) to ~1.43 GB (Cohere Q4
  335 MB + LFM3 Q4_K_M 1.10 GB). Licences: transcribe.cpp MIT, Cohere Apache-2.0, LFM3 LFM Open
  Licence v1.0 (same licence family already bundled with Omni — keep LICENSE/attribution and the
  <$10M commercial clause in About). No TTS codec/mmproj needed. Don't bundle ffmpeg just for audio
  decode anymore (mic WAV is already 16 kHz mono; text model doesn't need video).

### Implementation notes / things to prototype first

1. **`transcribe-cpp` Node binding in Electron main**: install `transcribe-cpp` (0.6.0) and verify
   it loads `libtranscribe` in Electron's Node runtime and accepts our Float32 16 kHz PCM. If native
   loading is awkward under Electron packaging, fallback: spawn per-request `transcribe-cli` (model
   load ~0.08 s) or a tiny resident helper. Test input: existing `--record-test` WAV.
2. **Installed-apps hint generator**: parse desktop entries once at startup; cap to ~15 useful apps;
   resolve `Exec` first token (`/snap/bin/firefox %u` → `firefox`, skip env prefixes/flags); keep
   the string stable. Test that Firefox/Files/Terminal/Calculator/Settings/Text Editor are found on
   this GNOME/Wayland box (Terminal here is `ptyxis`, not `gnome-terminal`; Firefox is a snap).
3. **Bash tool loop (M1)** becomes the place where model mistakes get repaired: return
   `{exit_code, stdout, stderr}` truncated, retry on 127/empty args, max 5 iterations, audit JSONL.
   Our v3 test shows the retry loop fixes LFM3's `settings` mistake automatically.
4. **Post-process replies**: trim `</think>` artifacts/trailing duplicate tokens and *don't* show
   command text. Consider stripping markdown code ticks if we want plain popup text (v3 outputs had
   backticks around filenames).
5. **Regression harness**: `research/bash_bench.py` and `loop_bench.py` can be adapted into an M4
   smoke test for tool reliability; `research/asr_bench.py` for ASR latency/WER clips.

### Decisions (user, 2026-12-28)

1. **Cohere Q4_K_M + LFM3-1.7B** approved (LFM licence acceptable; Omni removed).
2. Toast shows **only the final reply** (no transcript toast during the turn).
3. **Mod+C wired now** to the new Cohere ASR worker → clipboard (stateless, no LLM/session).
4. Implementation detail found during wiring: Electron's native Wayland clipboard write is
   silently dropped for background/unfocused windows, and forcing XWayland
   (`--ozone-platform=x11`) makes Electron's `globalShortcut` focus-bound (bypasses the
   GlobalShortcuts portal). The app stays on native Wayland for working hotkeys and writes
   the clipboard via `wl-copy` (wl-clipboard) on Wayland; cross-process clipboard verified.
   `transcribe-cpp` Node binding works in Electron main (Node 24) with a resident session.

---

## 4. Risks / caveats

- **Small-model reliability**: LFM3-1.7B is good at basic actions but not a trustworthy autonomous
  agent (over-eager tool calls on small talk in 1/4 plain cases; occasional wrong commands). Keep
  the loop capped, validate args, feed errors back, audit everything. The existing PLAN decision
  "auto-execute, no confirmations" makes the audit log + guardrails essential.
- **Benchmark noise**: the box was running a desktop session + other workloads (load ~3–4); absolute
  times are slower than an idle machine (M0 already saw gen ~12–17 tok/s vs docs ~30). Model ranking
  and orders of magnitude are the meaningful results; re-measure on an idle box before finalizing
  SLOs.
- **Prompt-dependent results**: LFM3 needs the installed-apps hint and "don't call tools for small
  talk" instruction; without them it scored 6/12 and used macOS commands. The app must maintain that
  prompt as models/apps change.
- **ASR quality**: Cohere Q4 = Q8 = 1.59% WER LibriSpeech test-clean; our clips are accurate but
  transcript style is verbatim (`tom.becker at example.com`) — tune `transcript_style`/cleanup if
  email formatting matters.
- **Keeping two models resident**: ~2.4 GB RSS total is fine on this 7.1 GiB box but leaves less
  headroom than today if big desktop apps are open; lazy-loading ASR (0.08 s load) is an easy RAM
  saver if needed.
- **Licences**: LFM3 is LFM Open Licence v1.0 (not OSI; commercial use conditional on <$10M/yr
  revenue). Cohere Nano is Apache-2.0, transcribe.cpp MIT. Update the About/attribution list if we
  switch.

---

## 5. Sources

Local: `~/liquid-omni/docs/MODEL_COMPARISON.md`, `docs/reports/{cohere_vs_omni_asr,qwen_report,minicpm5_1b_report,vl_pipeline_report,speed_levers_report}.md`,
`~/tailscribe/docs/cpu-benchmark.md`, `~/liquid-omni/bench/scripts/{tool_battery,cohere_vs_omni_asr}.py`,
and raw results in `research/results/`.

Web (accessed 2026-12-28):
- LFM3-1.7B model card & benchmarks — https://huggingface.co/LiquidAI/LFM3-1.7B
- LFM3-1.7B GGUF & DSpark GGUF — https://huggingface.co/LiquidAI/LFM3-1.7B-GGUF , https://huggingface.co/LiquidAI/LFM3-1.7B-DSpark-GGUF
- Liquid docs, function calling via llama.cpp Jinja template — https://docs.liquid.ai/deployment/on-device/llama-cpp/function-calling
- “LFM3 on a CPU: fast enough to run, not ready to trust” — https://blog.hannah-co.com/notes/lfm3-on-a-cpu-background-work
- Five small all-rounder models on a CPU-only Xeon (llmbits) — https://www.llmbits.com/small-all-rounder-models-cpu-only-xeon
- LFM3 1.7B / Qwen3.5 2B laptop-CPU reviews (Second Talent) — https://www.secondtalent.com/resources/lfm3-1-7b-review , https://www.secondtalent.com/resources/qwen3-5-2b-review
- Local model tool-calling accuracy measured (Big Iron) — https://www.bigiron.cc/guides/local-model-tool-calling-accuracy-measured
- Gemma 4 on a CPU-only box (Big Iron) — https://www.bigiron.cc/guides/gemma-4-on-a-cpu-only-box-measured
- Cohere Transcribe 2 Nano model card — https://huggingface.co/CohereLabs/cohere-transcribe-2.0-nano
- Cohere Nano GGUF quants — https://huggingface.co/handy-computer/cohere-transcribe-2.0-nano-gguf
- transcribe.cpp + Node bindings — https://github.com/handy-computer/transcribe.cpp (npm `transcribe-cpp` 0.6.0)
- LFM3-1.7B vs Qwen3.5-2B tool benchmark (Tiny Analysis) — https://tinyanalysis.com/compare/lfm3-1.7b-vs-qwen3.5-2b
- Specialized small tool models — https://huggingface.co/F-A-I-L/mini-agent-v2-GGUF , http://distillabs.ai/blog/distil-shellper , https://huggingface.co/ajvikram/toolcall-2b-gguf
