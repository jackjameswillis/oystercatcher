# Oystercatcher

Voice assistant with a split local pipeline — **Cohere Transcribe 2 Nano** (transcribe.cpp)
for speech-to-text and **LFM3-1.7B** (Liquid AI, llama.cpp) for the text reply — plus a tray
bird and global hotkeys. Talk to it by voice; replies appear as text popups; transcriptions
can go straight to the clipboard. (M1: bash tools next.)

**Status: M1 agent core implemented (2026-12-28) on top of the M0 spike.**
Tray bird (original pixel bird on transparent background), hotkeys, mic capture, Cohere Q4_K_M ASR, LFM3-1.7B
text generation with a bounded bash tool loop, JSONL audit log, installed-apps prompt
hint, Mod+C → clipboard, llama-server supervisor/restart — all verified on jjwelite
(Ubuntu 26.04, GNOME/Wayland, CPU-only). Audio output (TTS) is removed — replies are
text-only.

Portability: the app core is Electron-based and platform-aware (per-OS user dirs,
hotkey defaults, binary names, shell selection, vendor/ resolution, macOS/Windows
permission hooks and best-effort app scanning); Linux is verified, macOS/Windows are
implemented but not yet tested on real machines / packaged (M3).

**Research behind the model choices:** [`PIPELINE_RESEARCH.md`](PIPELINE_RESEARCH.md)
(measured ASR / text-generation options, bash-agent bench, recommendation).

## Setup

```bash
npm install
npm run setup      # downloads llama-server b13735 + both models into vendor/ (~1.4 GB)
npm start          # tray app (electron . --no-sandbox)
```

`npm run setup` is idempotent — anything already in `vendor/` is SHA-256 verified and
skipped, and partial downloads are retried/cleaned up. It installs:

- **llama.cpp b13735** `llama-server` + shared libraries for the current platform
  (Linux x64/arm64, macOS arm64, Windows x64/arm64) → `vendor/bin/`
- **Cohere Transcribe 2 Nano Q4_K_M** (335 MB, Apache-2.0) →
  `vendor/models/cohere-transcribe-2.0-nano-Q4_K_M.gguf`
- **LFM3-1.7B Q4_K_M** (1.10 GB, LFM Open Licence v1.0) →
  `vendor/models/LFM3-1.7B-Q4_K_M.gguf`

Licence files are written beside the models. Flags: `--vendor-dir <dir>` (or
`OYSTER_VENDOR_DIR`), `--force` (re-download everything), `--skip-llama`, `--skip-models`.
There is no official macOS x64 llama.cpp release binary: on Intel Macs put a
`llama-server` build in `vendor/bin/` and run `npm run setup -- --skip-llama`.

## Run

```bash
npm start          # tray app (electron . --no-sandbox)
```

| Hotkey (default, Linux) | Action |
|---|---|
| `Ctrl+Alt+A` | Tap to start/stop recording; tap while processing to cancel |
| `Ctrl+Alt+B` | Cancel current recording if recording; otherwise reset the session (bird flaps) |
| `Ctrl+Alt+C` | Tap to start/stop recording → transcribe to clipboard (no LLM/session) |

There is no recording time limit. **Click the bird in the tray / menu bar** to open the
settings panel, which has two tabs: **Hotkeys** and **Model** (see
[Custom endpoint](#model-config-vendor-from-npm-run-setup-dev-fallback-liquid-omni) below).
On the Hotkeys tab, click a shortcut, press the new combination (for example
`Cmd+Shift+Space` or `F8`), then Save. Changes re-register immediately (conflicts are
reported inline and the previous bindings are restored) and persist to
`~/.config/oystercatcher/settings.json` (`{"hotkeys": {"toggle": "...", ...}}`; an empty
string disables a shortcut; Defaults resets to the platform defaults). Esc cancels
recording, Delete clears a shortcut. On macOS left-click opens the panel and right-click
shows the tray menu; on Linux/Windows the tray menu's **Settings…** item opens it too
(Linux AppIndicator trays only open the menu on click). **Super-based chords are not
usable on GNOME Wayland** — the shell intercepts Super keys before the app's
global shortcut sees them (verified 2026-12-28: plain `Super+A` and
`Super+Shift+A` both trigger shell behavior instead). `Ctrl+Alt+*` grabs
reliably; on Windows the same defaults apply, macOS defaults to
`Cmd+Option+A/B/C`.
`Win+A`, `Cmd+A`, and any `Super/Win+*` chord are system-reserved or taken.

**Hyprland:** on Wayland, Electron registers shortcuts through the GlobalShortcuts
portal, but `xdg-desktop-portal-hyprland` only publishes them to Hyprland
(`hyprctl globalshortcuts`) and does not bind keys itself. Oystercatcher detects Hyprland
(`HYPRLAND_INSTANCE_SIGNATURE` + `hyprctl` on PATH) and bridges each shortcut to a
runtime Hyprland bind (`hl.bind(... hl.dsp.global(...))`): binds are replaced when
shortcuts change, removed on quit, and re-applied after a Hyprland config reload. A
shortcut already used by another Hyprland keybind is reported as a conflict in the
hotkey panel (the existing bind is left alone). No manual `bind = ..., global, ...`
lines are needed.

The ASR model loads in <0.5 s; the text model server starts automatically (port 8082,
or the next free port if busy). First cold start takes ~4–10 s on a loaded box; the
bird's tooltip and a toast tell you when it's ready.

## Dev modes

```bash
npm run simulate -- [path/to.wav]   # full turn from a file (no mic): ASR + text reply + toast
npx electron . --no-sandbox --settings   # open the hotkey settings panel at startup
npx electron . --no-sandbox --transcribe-test [path/to/wav]  # Ctrl+Alt+C path (clipboard)
npx electron . --no-sandbox --record-test 5   # capture 5 s from mic → /tmp/opencode/oystercatcher-mic-test.wav
npm run frames                      # regenerate tray bird PNGs (assets/bird/)
npm run smoke                       # CLI pipeline test: ASR, text reply, SIGKILL restart
npm run probe                       # text-generation speed probe (LFM3-1.7B)
npm test                            # cross-platform unit tests (no models/display needed)
```

`npm test` runs on Linux, Windows and macOS via `.github/workflows/ci.yml` (Node 22
matrix). It covers config paths/vendor resolution, installed-app scanners for all three
OSes, shell execution/timeout/abort, GUI-launch classification, session pruning, prompt
building, audit rotation, WAV decoding + native transcribe-cpp module load, setup
asset selection/download checksum verification, and syntax checks.

## Where things live

```
src/main/
  app.js        entry: wiring, single-instance, lifecycle
  agent.js      state machine: IDLE→LISTENING→PROCESSING; turn, tool loop, Ctrl+Alt+C logic
  tools.js      bash/shell executor (timeout, abort, output truncation) + JSONL audit log
  prompt.js     byte-stable system prompt builder (platform-aware, installed-apps hint)
  installedapps.js  installed desktop app hint (.desktop / .app / Start Menu scan)
  clipboard.js  reliable clipboard write (wl-copy on Wayland, Electron clipboard elsewhere)
  settings.js   settings panel window (tray click / Settings…): hotkeys + model tabs, IPC
  llm.js        model provider helpers: URL normalisation, validation, remote probes
  hotkeys.js    globalShortcut registration/re-registration (returns conflicts)
  transcriber.js Cohere Transcribe 2 Nano via transcribe-cpp (resident session)
  server.js     llama-server supervisor (LFM3-1.7B, health, restart) + chat API helper
  sessions.js   in-memory conversation history (pruning; Ctrl+Alt+B resets)
  tray.js       bird tray icon (thinking beak anim, wing flap; click → hotkey panel)
  audiohost.js  hidden window manager for mic capture
  toast.js      bottom-right status/reply cards
  config.js     platform-aware defaults, paths, env/settings overrides
src/renderer/
  audio-host.*  getUserMedia → AudioWorklet → 16 kHz mono PCM16 WAV
  toast.*       status card UI (Electron fallback toast)
  settings.*    settings panel UI (hotkey recorder + Model tab + Save/Defaults)
src/helpers/
  accelerators.mjs  key event → Electron accelerator, validation (shared/tests)
  notify.mjs        toast payload → notify-send args (Hyprland native toasts; shared/tests)
  toast-wayland.mjs gjs/GTK3 override-redirect popup toast for Linux Wayland
                    (top-center, focusless, click-through, streaming)
assets/bird/    idle / listening / thinking (+open beak) / new-session frames (64×64 PNG)
scripts/        setup.mjs, make_bird_frames.js, smoke.mjs, probe_speed.mjs
research/       bash-agent / ASR benchmark scripts + raw results
```

Server logs: `~/.local/share/oystercatcher/logs/server-*.log`.
App logs: stdout of `npm start` (or your terminal); lines show `asr: Xs → "…"`,
`tool: Xs exit=N → "…"` and `turn/reply: Ys → "…"` timings.
Tool audit log: `~/.local/share/oystercatcher/audit.jsonl` (rotated to `.1` at ~10 MB;
per-OS app-data dirs on macOS/Windows).

## Model config (`vendor/` from `npm run setup`, dev fallback `~/liquid-omni`)

`npm run setup` populates `vendor/` for development; M3 bundles the same layout at build
time. Config resolves `vendor/` first (`vendor/bin/llama-server`, `vendor/models/`,
or `--resources/vendor` when packaged), falling back to `~/liquid-omni` in dev.
Per-OS user dirs: Linux XDG (`~/.config`, `~/.local/share`), macOS
`~/Library/Application Support/oystercatcher`, Windows `%APPDATA%\oystercatcher`.
Env overrides: `OYSTER_VENDOR_DIR`, `OYSTER_CONFIG_DIR`, `OYSTER_DATA_DIR`,
`OYSTER_AUDIT_LOG`, `OYSTER_ASR_MODEL`, `OYSTER_ASR_LANG`, `OYSTER_MODEL_DIR`,
`OYSTER_LLAMA_BIN`, `OYSTER_PORT`, `OYSTER_LOG_DIR`, `OYSTER_MODEL_PROVIDER`,
`OYSTER_MODEL_URL`, `OYSTER_MODEL_NAME`, `OYSTER_MODEL_API_KEY` (settings.json values
take precedence over env).

- **ASR:** Cohere Transcribe 2 Nano Q4_K_M (`models/cohere/cohere-transcribe-2.0-nano-Q4_K_M.gguf`,
  335 MB, Apache-2.0) via the `transcribe-cpp` Node binding, CPU backend, 4 threads,
  `language=en`, `transcriptStyle=verbatim`. In-process resident session; calls don't block
  the main event loop. The npm package ships prebuilt bindings for Linux x64/arm64,
  Windows x64 and macOS arm64/x64.
- **Text/agent:** LFM3-1.7B Q4_K_M (`models/liquid/lfm3-1.7b/LFM3-1.7B-Q4_K_M.gguf`, 1.10 GB,
  LFM Open Licence v1.0), llama-server b13735, no mmproj, drafter off by default, threads = cores, 8K ctx,
  single slot, `--reasoning off --jinja`.
  - Optional DSpark drafter (`LFM3-1.7B-DSpark-Q4_K_M.gguf`, auto-detected in vendor/ or
    `~/oyster-research/models/`): enable with `{"drafterEnabled": true}` in settings.json or
    `OYSTER_DRAFTER=1` (`OYSTER_DRAFTER_MAX`, default 9). Measured: call-1 ~20% faster but
    call-2 slightly slower, total tool turn ~6% faster at +~0.5 GB RSS and +1.4 s cold start
    — off by default.
- **Latency features:** prompt cache is pre-warmed at server ready (system prompt + tool
  schema); final replies stream token-by-token into the toast; per-call timings
  (`pp/gen tok/s`, cache hits, first-token time) are logged.
- **Tools:** single `bash` tool (PowerShell on Windows) → shell via `/bin/bash -lc`, max 5
  iterations, 30 s timeout, 4 KB output truncation, one repair retry on empty/invalid args,
  env scrubbed of obvious secrets, cwd = home.
- **Custom endpoint (bring your own model):** in the bird panel → **Model**, choose
  *Custom OpenAI-compatible endpoint*, pick a **Provider** preset — **OpenCode Go**
  (`https://opencode.ai/inference/go/openai/v1`), OpenCode Console (pay-as-you-go),
  OpenAI, OpenRouter, Ollama (`http://localhost:11434/v1`), LM Studio
  (`http://localhost:1234/v1`), or *Custom endpoint…* — which auto-fills the endpoint URL.
  Enter an optional API key; the **Model** dropdown loads itself from
  `GET <baseUrl>/models` automatically (debounced as you type the URL/key, plus a
  **Refresh** button) and filters out embedding/decision/non-tool models when the API
  reports that metadata. Endpoints without a model list fall back to manual entry
  (*Enter manually*). **Test connection** sends a tiny completion. Requests go to
  `<baseUrl>/chat/completions` with `Authorization: Bearer <key>` only when a key is set,
  a `User-Agent: Oystercatcher/0.1.0` (and `x-opencode-session: ses_<session-id>` on
  OpenCode endpoints, as OpenCode Go asks for), streaming SSE (plain JSON replies are
  also accepted), with the same `bash` tool schema. Requests use the selected provider
  preset's sampling defaults (Ollama/LM Studio use `temperature: 0` + `seed: 42`; the
  remote presets and custom endpoints omit sampling fields so the provider/model defaults
  apply, and OpenAI uses `max_completion_tokens`). A saved API key is only reused for the
  endpoint URL it was saved for; switching endpoints requires re-entering it. While a
  custom endpoint is selected
  the bundled llama-server is **not started** (saves ~1.4 GB RAM and the cold start);
  switching back to *Local model* starts it again without restarting the app. Transcripts
  and tool results are sent to the endpoint, and the model can still invoke the local
  bash tool. The key is stored in `settings.json` with mode 0600 and is never echoed back
  to the UI. Settings shape:
  `{"model": {"provider": "custom", "baseUrl": "...", "model": "...", "apiKey": "..."}}`.
  For OpenCode Go: create a personal API key in the OpenCode Console (keys look like
  `oc_sk_...`), select **OpenCode Go**, paste the key, then pick a model from the
  dropdown (e.g. `deepseek-v4.1-flash`).
- M3 will bundle models/binaries under `vendor/` (see PLAN.md §10).

## Troubleshooting

- **Electron won't start: SUID sandbox error** — this machine has no root-configured
  `chrome-sandbox`; `npm start` passes `--no-sandbox` (dev workaround; M3 packaging
  fixes this properly).
- **Clipboard paste gets nothing on Wayland** — Electron's native Wayland clipboard write
  doesn't update the system clipboard for background/unfocused windows (verified 2026-12-28;
  `clipboard.readText()` lies from Chromium's cache). The app uses `wl-copy` (from
  `wl-clipboard`) on Wayland, resolved from PATH / `~/.local/bin` / `/usr/bin` (override with
  `OYSTER_WL_COPY=/path/to/wl-copy`). On jjwelite `wl-copy` is installed at
  `~/.local/bin/wl-copy`; M3 will bundle it. Do **not** force `--ozone-platform=x11` as a
  workaround: XWayland makes hotkeys focus-bound and breaks the GlobalShortcuts portal.
- **Hotkeys do nothing on GNOME Wayland** — Electron 45 binds global shortcuts through
  the XDG GlobalShortcuts portal, which requires the app id
  `org.oystercatcher.Oystercatcher` to match an installed desktop file. The app creates/updates
  `~/.local/share/applications/org.oystercatcher.Oystercatcher.desktop` automatically on
  startup. GNOME shows a one-time consent dialog when the app first binds shortcuts; accept
  it. If the dialog is dismissed, `globalShortcut.register()` still returns true but the
  callbacks never fire.
- **Hotkey not registering** — something else owns it; change it in the hotkey panel
  (click the bird). A toast reports registration failures at startup. On Hyprland the
  panel also reports combos already bound by Hyprland; the app's own binds are listed in
  `hyprctl binds` as `Oystercatcher: Talk` / `New session` / `Transcribe to clipboard`.
  If `hyprctl` was missing when the app started, restart it after installing Hyprland's
  tools.
- **Port 8082 busy** — the supervisor automatically falls back to a free port.
- **Custom model fails** — use **Test connection** in the Model tab. HTTP 401/403 usually
  means a bad or missing API key (on OpenCode Go, `403` can also mean the workspace has no
  active Go subscription or the model is blocked by privacy/region settings); 404 a wrong
  base URL (include `/v1` if your provider expects it — `/v1` is appended automatically
  only when the URL has no path); tool-call errors mean the chosen model doesn't support
  OpenAI function calling (the agent needs the `bash` tool). Switching to a custom
  endpoint stops the local llama-server; a `--simulate` run or a turn only says "Model not
  ready" if the custom URL/model fields are incomplete.
- **ASR model failed** — check `asrModelPath` (or `OYSTER_ASR_MODEL`); a toast reports the
  missing path at startup. The mic path also rejects non-16 kHz/non-PCM16 WAVs.
- **Slow responses** — the machine was measured under desktop load (~3–4); a loaded 4-core
  box roughly halves throughput. ASR is ~1–2 s for 15–20 s clips (0.4–0.7 s for 5 s clips);
  cached text turns are ~1–3 s. Check `uptime` and close heavy apps.
- **Toast on Hyprland (Omarchy)** — a fullscreen transparent Electron overlay would be
  blurred by Hyprland/Omarchy window rules (whole desktop goes hazy) and acts like a window
  that has to be closed, so on Hyprland sessions the app uses **native desktop
  notifications** via `notify-send` (served by Omarchy's Quickshell notification daemon)
  instead. Replies/status appear as normal notifications top-right; nothing to focus or
  close, no haze. Streaming previews are skipped there (one notification per final
  reply/status, replacing the previous one). `OYSTER_NOTIFY_SEND=/path/to/notify-send`
  overrides the binary; if no notification daemon is running it falls back to the overlay.
- **Toast on other Wayland sessions** — Electron toplevels cannot pick their position under GNOME Wayland
  and steal focus when mapped, so the toast runs as a tiny `gjs`/GTK3 override-redirect
  XWayland popup (`src/helpers/toast-wayland.mjs`): top-center, never focuses, click-through.
  Needs `gjs` + GTK3 + XWayland (`DISPLAY`); without them it falls back to a mapped-once
  full-screen transparent Electron overlay (still passive/click-through, positioned in CSS).
  `OYSTER_GJS=/path/to/gjs` overrides the helper binary.
- **Icons hard to see** — the bird frames carry a 1px light halo outline for dark tray panels
  (regenerate with `npm run frames`; `--preview <dir>` renders dark/light previews).

## Licence

App code: MIT. Models: **LFM3-1.7B** is LFM Open Licence v1.0
(`~/liquid-omni/models/liquid/lfm3-1.7b/LICENSE`) — redistribution allowed with attribution;
commercial use only under $10M/yr revenue. **Cohere Transcribe 2 Nano** is Apache-2.0.
**transcribe.cpp** is MIT. Keep licences/attribution for M3 distribution.
