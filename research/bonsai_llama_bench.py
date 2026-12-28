#!/usr/bin/env python3
"""Run llama-bench across LFM3 (b13735 / Prism fork) and Ternary-Bonsai packings.

Saves raw JSON per config under $BONSAI_OUT (default ~/oyster-research/bonsai/results)
and prints a consolidated markdown table (pp512 / tg128 tok/s).
"""
import argparse
import json
import os
import subprocess
import sys

HOME = os.path.expanduser("~")
OUT = os.environ.get("BONSAI_OUT", os.path.join(HOME, "oyster-research/bonsai/results"))
os.makedirs(OUT, exist_ok=True)

B13735 = os.path.join(HOME, "liquid-omni/bin/llama-b13735")
PRISM = os.path.join(HOME, "oyster-research/bonsai/bin/llama-prism-b12397-30256a2")
LFM3 = os.path.join(HOME, "liquid-omni/models/liquid/lfm3-1.7b/LFM3-1.7B-Q4_K_M.gguf")
BM = os.path.join(HOME, "oyster-research/bonsai/models")

QWEN35_2B = os.path.join(HOME, "oyster-research/models/Qwen3.5-2B-MTP-Q4_K_M.gguf")

# label -> (bindir, model, extra llama-bench args, repetitions)
CONFIGS = {
    "lfm3_b13735_fa_auto": (B13735, LFM3, ["-fa", "auto"], 3),
    "lfm3_b13735_fa_on": (B13735, LFM3, ["-fa", "on"], 2),
    "lfm3_prism_fa_on": (PRISM, LFM3, ["-fa", "on"], 2),
    "lfm3_prism_fa_auto": (PRISM, LFM3, ["-fa", "auto"], 2),
    "bonsai_ptq1_prism_fa_on": (PRISM, os.path.join(BM, "Ternary-Bonsai-2-4B-PTQ1_0.gguf"),
                                ["-fa", "on"], 2),
    "bonsai_pq2_prism_fa_on": (PRISM, os.path.join(BM, "Ternary-Bonsai-2-4B-PQ2_0.gguf"),
                               ["-fa", "on"], 2),
    "bonsai_q2_prism_fa_on": (PRISM, os.path.join(BM, "Ternary-Bonsai-2-4B-Q2_0.gguf"),
                              ["-fa", "on"], 2),
    "bonsai_q2_b13735_fa_on": (B13735, os.path.join(BM, "Ternary-Bonsai-2-4B-Q2_0.gguf"),
                               ["-fa", "on"], 2),
    "qwen35_2b_b13735_fa_auto": (B13735, QWEN35_2B, ["-fa", "auto"], 2),
    "qwen35_2b_prism_fa_on": (PRISM, QWEN35_2B, ["-fa", "on"], 2),
}


def run(label, bindir, model, extra, reps, prompt, gen, resume=False):
    out_path = os.path.join(OUT, f"llama_bench_{label}.json")
    if resume and os.path.exists(out_path):
        with open(out_path) as f:
            return json.load(f)["data"]
    bench = os.path.join(bindir, "llama-bench")
    cmd = [bench, "-m", model, "-t", "4", "-ngl", "0", "-p", str(prompt),
           "-n", str(gen), "-r", str(reps), *extra, "-o", "json"]
    out = subprocess.run(cmd, capture_output=True, text=True)
    if out.returncode != 0:
        print(f"[FAIL] {label}: rc={out.returncode}\n{out.stderr[-800:]}", flush=True)
        return None
    start = out.stdout.find("[")
    data = json.loads(out.stdout[start:])
    with open(out_path, "w") as f:
        json.dump({"cmd": cmd, "data": data}, f, indent=2)
    return data


def summarize(data):
    row = {}
    for t in data:
        if t.get("n_gen", 0) == 0 and t.get("n_prompt", 0) > 0:
            name = f"pp{t['n_prompt']}"
        elif t.get("n_prompt", 0) == 0 and t.get("n_gen", 0) > 0:
            name = f"tg{t['n_gen']}"
        else:
            name = f"pp{t.get('n_prompt')}_tg{t.get('n_gen')}"
        row[name] = round(t["avg_ts"], 2)
        row[name + "_std"] = round(t.get("stddev_ts", 0), 2)
        row["model_size_gib"] = round(t.get("model_size", 0) / 1024**3, 3)
        row["n_params_b"] = round(t.get("model_n_params", 0) / 1e9, 2)
        row["build"] = t.get("build_commit", "")[:8]
        row["model_type"] = t.get("model_type")
    return row


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", nargs="*", help="subset of config labels")
    ap.add_argument("--prompt", type=int, default=512)
    ap.add_argument("--gen", type=int, default=128)
    ap.add_argument("--resume", action="store_true")
    args = ap.parse_args()
    labels = args.only or list(CONFIGS)
    for label in labels:
        bindir, model, extra, reps = CONFIGS[label]
        print(f"=== {label} ===", flush=True)
        data = run(label, bindir, model, extra, reps, args.prompt, args.gen, args.resume)
        if not data:
            continue
        row = {"label": label, **summarize(data)}
        print(json.dumps(row), flush=True)
    rows = []
    for label in CONFIGS:
        p = os.path.join(OUT, f"llama_bench_{label}.json")
        if os.path.exists(p):
            with open(p) as f:
                rows.append({"label": label, **summarize(json.load(f)["data"])})
    print("\n| config | model | pp tok/s | tg tok/s |")
    print("|---|---|---:|---:|")
    for r in rows:
        p = r.get(f"pp{args.prompt}") or r.get("pp512")
        g = r.get(f"tg{args.gen}") or r.get("tg128")
        p_s = f"{p:.2f} ± {r.get(f'pp{args.prompt}_std', r.get('pp512_std', 0)):.2f}" if p else "-"
        g_s = f"{g:.2f} ± {r.get(f'tg{args.gen}_std', r.get('tg128_std', 0)):.2f}" if g else "-"
        print(f"| {r['label']} | {r.get('model_type')} | {p_s} | {g_s} |")
    with open(os.path.join(OUT, "llama_bench_summary.json"), "w") as f:
        json.dump(rows, f, indent=2)


if __name__ == "__main__":
    main()
