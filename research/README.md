# Research scripts & raw results (2026-12-28)

Snapshots used for `../PIPELINE_RESEARCH.md`. They assume the jjwelite paths (`/home/jack/liquid-omni`,
`/home/jack/llama-bench`, `/home/jack/oyster-research`) and are not wired into the app.

- `asr_bench.py` — Cohere Nano Q4_K_M/Q8_0 latency + RSS via tailscribe's `transcribe_cpp` venv.
- `bash_bench.py` — llama-server bash-tool battery (v1 generic prompt, v2 installed-apps hint).
- `loop_bench.py` — LFM3/Qwen3.5-2B refined prompt + missing-command retry loop (v3).
- `bonsai_probe.py` — server load time / RSS / text probes / 10-question QA for any llama-server binary.
- `bonsai_agent_bench.py` — v2/v3 bash-agent batteries for arbitrary configs (LFM3, Bonsai packings, MTP).
- `bonsai_llama_bench.py` — llama-bench matrix runner (LFM3, Bonsai PTQ1_0/PQ2_0/Q2_0, Qwen3.5-2B controls).
- `BONSAI_REPORT.md` — 2026-12-28 Ternary-Bonsai-2-4B vs LFM3-1.7B benchmark report (speed, agent
  batteries, RSS, MTP, compatibility; recommendation: stay on LFM3-1.7B on this CPU box).
- `results/` — raw JSON (`*_v2.json`, `*_v3.json`; un-suffixed are v1; `bonsai_*`, `lfm3_*_fresh`,
  `llama_bench_*` for the bonsai comparison; `setup.json` copy as `bonsai_setup.json`).
- `logs/` — llama-server logs for the v2/v3 and bonsai comparison runs.
