# Oystercatcher — voice assistant (Cohere ASR + LFM3-1.7B)

> **Amendment 2026-12-28:** TTS/audio output removed entirely (replies are text toasts), and the
> split pipeline is implemented: **Cohere Transcribe 2 Nano Q4_K_M** via transcribe.cpp for ASR
> + **LFM3-1.7B Q4_K_M** via llama-server b13735 for text. `Ctrl+Alt+C` transcribes to the
> clipboard through the same ASR worker. Research/measurements: `PIPELINE_RESEARCH.md`.
> **M1 agent core implemented 2026-12-28** (bash tool loop, audit log, installed-apps hint,
> session pruning, cancel-while-processing, new-session behavior). **Portability foundation
> added:** per-OS dirs/hotkeys/shells/binary names, vendor/ resolution, macOS/Windows hooks;
> Linux verified, macOS/Windows still need real-machine testing and packaging (M3).
> Recording has no time limit. Tray bird frames are the original transparent-background
> pixel bird with a light halo outline (thinking = opening/closing beak, new session =
> wings flapping). Toast is passive and click-through: on Linux Wayland a tiny gjs/GTK3
> override-redirect XWayland popup (top-center, never focuses, streamed updates), with a
> mapped-once Electron window fallback elsewhere; replies stream token-by-token. Prompt
> cache is pre-warmed at server ready; optional DSpark drafter is configurable (off by
> default after benchmark: marginal gain vs +~0.5 GB RAM). GUI-launch settle/wording now
> applies on all three OSes (`open`/`Start-Process`/Linux auto-background); unit tests +
> GitHub Actions CI matrix added (`tests/`, `.github/workflows/ci.yml`).

Working name **Oystercatcher** (rename freely). Plan of record, frozen before implementation.
Model bundle it builds on: `~/liquid-omni` (dev paths: `models/liquid/lfm3-1.7b/LFM3-1.7B-Q4_K_M.gguf`
+ `models/cohere/cohere-transcribe-2.0-nano-Q4_K_M.gguf`, llama.cpp b13735, transcribe.cpp 0.6.0
via `transcribe-cpp` npm). Target machine class: jjwelite (i5-7500T, 4C/4T, 7.1 GiB RAM, CPU-only, Ubuntu).

## 1. Locked decisions

| Decision | Choice |
|---|---|
| Platforms | Cross-platform (Windows/macOS/Linux), **build & test on Linux first** |
| App stack | **Electron** (main process + hidden renderer window for audio) |
| Recording stop | **Hotkey toggle** (tap-to-talk, no time limit), plus cancel-while-processing |
| Bash tool safety | **Auto-execute, no confirmations**, full audit log (JSONL) |
| Transcription engine | **Cohere Transcribe 2 Nano Q4_K_M** (Apache-2.0) via transcribe.cpp, resident CPU session, English hint |
| Text / agent model | **LFM3-1.7B Q4_K_M** (LFM Open Licence v1.0) on llama-server, `--reasoning off --jinja`, no mmproj/drafter |
| Reply output | **Text toast only** (TTS/audio output removed 2026-12-28) |
| Distribution | **Installer with bundled models** (~1.5 GB: 335 MB Cohere + 1.10 GB LFM3 + transcribe.cpp/llama-server), fully offline, licences + attribution included |

## 2. Model serving — split pipeline (pinned)

**Text/agent worker** — `ServerSupervisor` spawns `llama-server` (llama.cpp **b13735**) with:

```
llama-server
  -m  LFM3-1.7B-Q4_K_M.gguf   (1.10 GB; text-only, no mmproj, no drafter)
  -t 4                         # = physical cores; detected at runtime, not hardcoded
  -c 8192                      # context
  -ngl 0 --parallel 1          # CPU, single slot → LLM requests serialize
  --reasoning off --jinja      # no thinking tokens; Jinja template enabled (OpenAI tool_calls in M1)
```

- Measured on jjwelite (loaded box): server ready ~2–5 s, RSS ~1.87 GB; warm cached turns
  ~1–2.5 s; bash-agent battery 11/12 actions + 4/4 plain with installed-apps prompt and
  missing-command retry (see `PIPELINE_RESEARCH.md`). No drafter (no gain on short turns).
- Port: try 8082; if occupied, bind ephemeral and remember it. `/health` poll for readiness;
  crash → restart with backoff (1 s, 5 s, 15 s cap) and surface state to the bird (ERROR frame).

**ASR worker** — `Transcriber` (`src/main/transcriber.js`) uses the `transcribe-cpp` Node
binding (transcribe.cpp 0.6.0) with **Cohere Transcribe 2 Nano Q4_K_M** (335 MB, Apache-2.0):

- CPU backend, 4 threads, 16 kHz mono float32 PCM (decoded from the recorder's PCM16 WAV),
  `language=en`, `transcriptStyle=verbatim`, resident model/session (load ~0.1–0.4 s).
- Measured: 0.4–0.7 s for 5 s clips, 1.3–1.6 s for 15 s, 1.6–2.0 s for 21 s; ~533 MB RSS.
  Native work runs on worker threads (does not block Electron main); calls are serialized.
- Dev paths under `~/liquid-omni`; M3 will bundle both models + native libs under `vendor/`.

## 3. Architecture

```
oystercatcher/
├── PLAN.md                      ← this file
├── package.json                 ← Electron + electron-builder; TS or plain JS (decide at M0)
├── src/
│   ├── main/
│   │   ├── app.ts               ← lifecycle, single-instance lock, settings load
│   │   ├── tray.ts              ← bird icon state machine + menu (settings/quit)
│   │   ├── hotkeys.ts           ← globalShortcut registration (see §5)
│   │   ├── audio-host.html/ts   ← hidden window: mic capture (getUserMedia) → WAV
│   │   ├── server.ts            ← llama-server supervisor (spawn/health/restart/port)
│   │   ├── transcriber.ts       ← Cohere Transcribe 2 Nano via transcribe-cpp (ASR worker)
│   │   ├── agent.ts             ← orchestrator: state machine, queue, session store, tool loop
│   │   ├── tools.ts             ← bash executor + audit log
│   │   └── settings.ts          ← persisted config (hotkeys, voice, threads, mode)
│   ├── renderer/                ← toast window (transcript/status), settings window
│   └── shared/protocol.ts       ← IPC message types
├── assets/bird/                 ← tray frames: idle.png, listening.png, thinking.png (+error)
├── vendor/                      ← populated at build time: per-platform llama-server,
│                                    transcribe.cpp native libs, LFM3-1.7B Q4_K_M + Cohere
│                                    Transcribe 2 Nano Q4_K_M GGUFs, LICENSES, checksums
└── build/                       ← electron-builder: AppImage+deb (Linux), NSIS (Win), DMG (mac)
```

Process split:
- **Main process**: everything native — tray, hotkeys, server supervisor, tool execution,
  clipboard, audit log, sessions.
- **Hidden renderer window**: mic capture via `getUserMedia` → AudioWorklet → PCM16 mono
  16 kHz WAV blob → IPC to main. (Reply audio/TTS removed 2026-12-28; replies are text toasts.)
- Main never blocks: server calls and tool runs are async; state machine drives the bird.

## 4. Agent turn flow

```
Mod+A tap 1 ──► LISTENING (bird looks up horizontally) ── mic → WAV (no time limit)
Mod+A tap 2 ──► THINKING
   Cohere ASR (Cohere Transcribe 2 Nano Q4_K_M, ~0.5–1.5 s warm) → transcript text
   LFM3-1.7B chat completion (tools=[bash], session history + stable system prompt)
   ├─ response.tool_calls?  → validate args → execute bash (audit) → append tool result
   │                          → loop (max 5 iterations; bird stays THINKING)
   │                          (invalid/empty args → one repair retry, then apology)
   └─ plain text?           → toast shows ONLY the final reply → IDLE (commit turn history)
Any hotkey during THINKING → abort operation (kills running tool) → IDLE
ASR/model dead / mic denied / turn fail → toast error, then IDLE
```

- **Replies are text-only**: only the final reply is shown in the toast popup (no transcript
  toast, no TTS/audio output). Sessions store plain-text user transcripts + assistant replies.
- **Installed-apps hint (M1 prompt)**: generated at startup from `.desktop` files
  (`Name = launch command`) and kept byte-stable for prompt caching; this lifted LFM3-1.7B from
  6/12 to 10–11/12 on the bash-agent battery (`PIPELINE_RESEARCH.md`).
- System prompt kept **byte-identical across calls** (prefix/prompt caching saves ~60% pp).
  Short by design — every token costs pp on CPU. Draft:
  *"You are a desktop voice assistant. Use the bash tool when the user asks you to do
  something on the computer. When you have nothing left to do, reply with a brief spoken
  sentence — no markdown, no lists."*
- Single `bash` tool, flat schema: `{ "command": { "type": "string" } }`. One tool keeps a
  2B model reliable. Adding tools later only if the loop proves flaky-free.
- Tool loop guardrails: max 5 iterations per turn; empty/invalid args → one repair retry
  ("the command field was empty, retry") then spoken fallback apology; per-command timeout
  (default 30 s, configurable) with exit code + truncated stdout/stderr fed back as tool result.

## 5. Hotkeys

`globalShortcut` (Electron), all user-reconfigurable in settings with live conflict check.

| Action | Default (Linux) | Default (Windows) | Default (macOS) |
|---|---|---|---|
| Toggle record (current session) | `Ctrl+Alt+A` | `Ctrl+Alt+A` | `Cmd+Option+A` |
| Cancel recording / new session | `Ctrl+Alt+B` | `Ctrl+Alt+B` | `Cmd+Option+B` |
| Transcribe → clipboard | `Ctrl+Alt+C` | `Ctrl+Alt+C` | `Cmd+Option+C` |

`Ctrl+Alt+B` cancels an in-progress recording (discarding it) without touching history; when
idle (or while thinking) it resets the session history and the tray bird flaps its wings briefly.
It no longer starts a recording.

Rationale (updated 2026-12-28, after live testing on jjwelite): `Win+A` is the
reserved Windows Quick Settings shortcut, `Cmd+A` is Select-All, and **Super-based
chords do not work under GNOME Wayland at all** — plain `Super+A`/`Super+Shift+A`
triggered shell behavior (overview / desktop search) because GNOME Shell grabs
Super keys before Electron's X11-level global shortcuts see them, even when
`globalShortcut.register()` reports success. `Ctrl+Alt+*` is unbound by the shell
and grabs reliably via XWayland. All hotkeys remain user-reconfigurable; M2's
settings UI must verify chords live (register() return value is not sufficient).

- Tap-to-talk: first tap starts, second tap stops. No recording time limit.
- Recording state also interruptible: tapping Mod+A while THINKING aborts the turn.

## 6. Sessions

- In-memory `Map`-equivalent store (`SessionStore`): current session persists until Ctrl+Alt+B,
  app restart, or tray menu "new session". A new session clears history and flaps the bird.
- Mod+C never touches sessions (stateless transcription).
- History pruning: ~40 messages / ~16k chars budget; oldest tool results truncated first, then
  oldest whole turns dropped, to stay inside 8K context. Turns are committed only on success so
  aborts/failures leave no partial tool history.

## 7. Transcription hotkey (Mod+C)

1. Record (LISTENING bird), tap again to stop.
2. Same resident Cohere ASR worker (`Transcriber`), stateless — no LLM, no tools, no session.
3. `await clipboard.writeText(transcript)` → toast "Copied to clipboard / N words transcribed".
- Works even if the llama-server text model is not ready (ASR is independent).
- On GNOME Wayland, Electron's own clipboard write is silently dropped for background
  windows; `clipboard.js` pipes through `wl-copy` (wl-clipboard) on Wayland. Keep the app on
  native Wayland ozone: forcing `--ozone-platform=x11` makes hotkeys focus-bound and bypasses
  the GlobalShortcuts portal (verified 2026-12-28).
- Old Omni digit caveat is gone: Cohere Q4 transcribed the invoice/phone digits correctly on
  the test clips.

## 8. Bird tray icon

Frames (PNG, 64×64, original transparent-background pixel bird), swap `tray.setImage` on state change:

| State | Pose |
|---|---|
| IDLE | standing, head down looking at floor |
| LISTENING | head up, looking horizontally |
| THINKING | (new) head up, eyes/alert — covers tool loop & generation |
| ERROR | optional: drooping/ruffled — server dead, mic denied |

M0 ships IDLE/LISTENING/THINKING; ERROR added in M2. THINKING alternates closed/open beak
(`thinking.png` ↔ `thinking-open.png`, 200 ms). New session briefly alternates
`new-session-1/2.png` (wing flap) for ~1.7 s, then returns to state.
(The old SPEAKING frame was removed together with TTS on 2026-12-28.)
Smooth animation (interpolated frames) is a later option, not in scope.

## 9. Audit log & tool execution

- Executor: `child_process.spawn` via user's default shell (`bash -lc` / `powershell -c` /
  `zsh -lc`), cwd = user home (configurable), env scrubbed of anything sensitive.
- Audit log (JSONL, app data dir, e.g. `~/.local/share/oystercatcher/audit.jsonl`):
  `{ts, session, command, cwd, exit_code, duration_ms, stdout_tail, stderr_tail}`.
  stdout/stderr truncated to ~4 KB each. Log rotated at ~10 MB.
- No command blocking (auto-execute decision), but the audit log + tray menu "recent
  commands" view give visibility.

## 10. Distribution (installer with bundled model)

- `electron-builder`: **AppImage + deb** (Linux), **NSIS** (Windows), **DMG** (macOS).
- Bundle in `vendor/` at build time (CI or local script): platform llama-server b13735
  binary, transcribe.cpp native libs (`transcribe-cpp` + platform package), LFM3-1.7B
  Q4_K_M + Cohere Transcribe 2 Nano Q4_K_M GGUFs (~1.43 GB), LICENSES, checksums manifest.
- Installer ships **offline** — no first-run download. ~1.6 GB+ installer; document size.
- Licence compliance:
  - LFM Open Licence v1.0 (LFM3-1.7B): bundle `LICENSE` unmodified; attribution in tray
    menu → About and installer README; commercial-use clause (<$10M/yr revenue) in About.
  - Cohere Transcribe 2 Nano: Apache-2.0 (bundle licence + NOTICE/attribution).
  - transcribe.cpp: MIT; llama.cpp: MIT.
- Settings/app-data dir per platform; never write inside the install dir.

## 11. Milestones & acceptance criteria

**M0 — spike on jjwelite** (prove the hard parts first)
- Electron app: tray bird (IDLE/LISTENING/THINKING), hotkeys (toggle, new-session,
  transcribe), mic capture, split Cohere ASR + LFM3-1.7B text reply toast, Mod+C →
  clipboard, server restart-on-kill. (Implemented 2026-12-28; bash tools not yet.)
- Acceptance: on jjwelite, tap→reply lands in < 10 s for a short spoken question;
  hotkey toggle works reliably; server restart-on-kill works; Mod+C text lands in clipboard.

**M1 — agent core** (implemented 2026-12-28; live acceptance pending)
- Bash tool loop (max 5, validation, one repair retry, 30 s timeout, audit log), sessions
  (Ctrl+Alt+B resets / cancels recording; pruning), cancel-while-processing, installed-apps
  prompt hint. (Mod+C → clipboard, split ASR/text pipeline and THINKING state already implemented.)
- Acceptance: "open a firefox window" works end-to-end; a 3-step request (e.g. "create a
  folder on the desktop called test and copy my downloads list into it") completes with
  correct audit entries; Mod+C transcript lands in clipboard.

**M2 — polish**
- Settings UI (hotkeys w/ conflict check, voice, threads, low-RAM mode, tool timeout),
  ERROR frame, toasts, tray menu (recent commands, new session, quit), watchdog tuning.
- Acceptance: all bird states exercised; killing the server mid-session recovers without
  app restart; settings persist.

**M3 — distribution**
- Build pipeline for all three platforms; bundled vendor script + checksums; licence files;
  install-test on a clean Linux + (if available) Windows/macOS machine.
- Acceptance: installer on a clean machine reaches first spoken reply with zero network.

**M4 — hardening**
- Low-RAM mode verified; long-session context pruning verified; regression smoke suite
  (adapt `~/liquid-omni/bench/scripts` probes: extraction/tool/ASR checks); audit rotation;
  single-instance lock; crash-report scaffold.

## 12. Risks (carried forward)

| Risk | Mitigation |
|---|---|
| Tool reliability on LFM3-1.7B (11/12 bench, small sample) | single flat tool, installed-apps hint, arg validation, missing-command retry, loop cap, audit log |
| RAM 2.4 GB server + ~0.4 GB Electron on 7.1 GiB box | measured OK; low-RAM mode for smaller machines |
| Electron Wayland clipboard write doesn't reach system clipboard | `clipboard.js` uses `wl-copy` on Wayland (bundle wl-clipboard in M3); verified cross-process. Native Wayland keeps portal hotkeys working |
| Hotkey collisions per platform | conflict-free defaults + settings check + register-failure warning |
| Transcribe/LLM overlap | `Transcriber` serializes calls; agent ignores Mod+C while busy; llama-server single slot still serializes LLM turns |
| Licence on redistribution | bundled LICENSES/NOTICE + attribution + commercial clause in About |
| llama.cpp / transcribe.cpp version drift | pin llama.cpp b13735 + transcribe-cpp 0.6.0 everywhere |

## 13. Out of scope (v1)

- Image/video input (plumbing exists in server; UI deferred)
- Barge-in (speaking-while-listening) / realtime duplex
- Multi-session UI, session persistence across restarts
- Non-English ASR (config surface exists, testing deferred)
- Smooth bird animation (static frames first)

---

## M0 status (2026-12-28) — COMPLETE, pending tray visual + live hotkey test

Verified on jjwelite (Ubuntu 26.04, GNOME/Wayland, CPU-only):

- **Supervisor**: fastest-config spawn (DSpark active, acceptance/mean-len match bench),
  ready ~13 s cold / ~6 s warm; SIGKILL → auto-restart → healthy (scripts/smoke.mjs).
- **Audio→text**: both payload shapes work; app uses audio-only; 15 s clip → 6–8.5 s turn.
- **TTS**: removed 2026-12-28 at user request — replies are text toasts only.
- **Full app loop** (`--simulate`): hotkeys register, hidden mic host, turn → toast → idle.
- **Mic capture**: getUserMedia in hidden window → AudioWorklet → 16 kHz mono PCM16 WAV;
  real signal captured (peak 10816, RMS 342) via `--record-test`.
- **Perf note**: load average was 4.1/4 cores during testing (ptyxis/gnome-shell/opencode),
  so absolute tok/s (gen 12–17) ran below the documented idle numbers (~30). Drafter
  behaviour itself matches the bench. Re-probe on an idle box (`npm run probe`).

Environment fixes made along the way:

- Node v22.24.0 installed user-locally (~/.local/node, no sudo).
- Electron 45.8.2 needs `--no-sandbox` here (chrome-sandbox SUID helper not root-owned).
  Dev workaround in npm scripts; M3 packaging must fix properly (userns or setuid postinstall).
- **GNOME tray**: `ubuntu-appindicators@ubuntu.com` was installed but DISABLED → enabled via
  CLI. Wayland won't load it into the running shell: **logout/login required**, then restart
  the app → bird appears in the top panel. (No StatusNotifierWatcher exists until then.)

Pending (user):

1. Live test with the original bird frames + thinking beak animation + new-session wing flap:
   `Ctrl+Alt+B` while recording cancels the recording; while idle resets session (flap icon, no recording).
2. Live test M1 acceptance: "open a firefox window" end-to-end; 3-step file request with audit
   entries; cancel-while-thinking kills the tool; Ctrl+Alt+C → paste transcript.
3. Split pipeline + M1 are implemented (`PIPELINE_RESEARCH.md`; `src/main/{tools,prompt,installedapps}.js`).
   Next: M2 polish (settings UI, ERROR frame, tray recent commands, watchdog) + real-machine
   testing/packaging for Windows/macOS (M3), keeping the platform-aware foundation in sync.

