#!/usr/bin/env python3
"""Speed/memory probe for a llama-server model (Bonsai vs LFM3 comparison).

Starts llama-server with the given binary/model/args, waits for /health,
records load time + RSS, then runs text-generation probes via
/v1/chat/completions (non-streaming) and records server timings.

Usage:
  python3 bonsai_probe.py --label lfm3 --bin ... --model ... \
      --server-args "-t 4 -c 8192 -ngl 0 --parallel 1 --reasoning off --jinja" \
      --req-extra '{"temperature": 0, "seed": 42}' [--general-qa]

Writes JSON to $OUT_DIR/<label>.json and server log to $LOG_DIR/<label>.log
(defaults under ~/oyster-research/bonsai/{results,logs}).
"""
import argparse
import json
import os
import re
import shlex
import subprocess
import sys
import time
import urllib.request

HOME = os.path.expanduser("~")
OUT_DIR = os.environ.get("BONSAI_OUT", os.path.join(HOME, "oyster-research/bonsai/results"))
LOG_DIR = os.environ.get("BONSAI_LOGS", os.path.join(HOME, "oyster-research/bonsai/logs"))
os.makedirs(OUT_DIR, exist_ok=True)
os.makedirs(LOG_DIR, exist_ok=True)

PROMPTS = [
    "Write exactly 120 words about a harbour at dawn. No title, no lists.",
    "List 20 common kitchen items, one per line, no numbering, no commentary.",
    "Explain in about 80 words why the sea is salty.",
]

# Short general-knowledge / instruction-following sanity checks (plain text, no tools).
GENERAL_QA = [
    ("capital_australia", "What is the capital of Australia? Answer with one word.", r"\bcanberra\b"),
    ("multiply", "What is 17 times 23? Answer with just the number.", r"\b391\b"),
    ("train_distance", "A train travels at 60 km/h for 2.5 hours. How far does it travel? Answer with just the number.", r"\b150\b"),
    ("gold_symbol", "What is the chemical symbol for gold? Answer with just the symbol.", r"\bau\b"),
    ("planets", "How many planets are in our solar system? Answer with just the number.", r"\b8\b|\beight\b"),
    ("french", "Translate 'good morning' into French. Answer with one word.", r"bonjour"),
    ("red_planet", "Which planet is known as the Red Planet? Answer with one word.", r"\bmars\b"),
    ("shakespeare", "Who wrote Romeo and Juliet? Answer with the surname only.", r"shakespeare"),
    ("prime", "What is the 10th prime number? Answer with just the number.", r"\b29\b"),
    ("boiling", "At sea level, at what temperature Celsius does water boil? Answer with just the number.", r"\b100\b"),
]


def post(port, payload, timeout=600):
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}/v1/chat/completions",
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"},
    )
    t0 = time.time()
    with urllib.request.urlopen(req, timeout=timeout) as r:
        j = json.load(r)
    return j, time.time() - t0


def wait_ready(proc, port, timeout=300):
    t0 = time.time()
    while time.time() - t0 < timeout:
        if proc.poll() is not None:
            raise RuntimeError(f"server exited early with rc={proc.returncode}")
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=2) as r:
                if b"ok" in r.read().lower():
                    return time.time() - t0
        except Exception:
            pass
        time.sleep(0.25)
    raise RuntimeError("server startup timeout")


def proc_mem_mb(pid):
    out = {}
    try:
        with open(f"/proc/{pid}/status") as f:
            for line in f:
                if line.startswith(("VmRSS:", "VmHWM:", "VmSwap:")):
                    k, v = line.split(":", 1)
                    out[k] = round(int(v.strip().split()[0]) / 1024, 1)
    except Exception:
        pass
    return out


def loadavg():
    try:
        with open("/proc/loadavg") as f:
            return f.read().split()[:3]
    except Exception:
        return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--label", required=True)
    ap.add_argument("--bin", required=True)
    ap.add_argument("--model", required=True)
    ap.add_argument("--port", type=int, default=18110)
    ap.add_argument("--server-args", default="-t 4 -c 8192 -ngl 0 --parallel 1 --jinja")
    ap.add_argument("--req-extra", default="{}", help="JSON merged into every completion payload")
    ap.add_argument("--max-tokens", type=int, default=300)
    ap.add_argument("--general-qa", action="store_true")
    ap.add_argument("--skip-prompts", action="store_true", help="only load server + measure RSS")
    args = ap.parse_args()

    req_extra = json.loads(args.req_extra or "{}")
    log_path = os.path.join(LOG_DIR, f"{args.label}.log")
    cmd = [args.bin, "-m", args.model, *shlex.split(args.server_args),
           "--host", "127.0.0.1", "--port", str(args.port), "--alias", "model", "--no-webui"]
    result = {"label": args.label, "cmd": cmd, "loadavg_before": loadavg(),
              "started": time.strftime("%Y-%m-%d %H:%M:%S")}
    print(f"=== {args.label} ===\n{' '.join(cmd)}", flush=True)
    with open(log_path, "w") as log:
        proc = subprocess.Popen(cmd, stdout=log, stderr=subprocess.STDOUT)
        try:
            load_s = wait_ready(proc, args.port)
            result["load_s"] = round(load_s, 2)
            mem = proc_mem_mb(proc.pid)
            result["mem_after_load_mb"] = mem
            print(f"ready in {load_s:.1f}s mem={mem}", flush=True)

            def call(tag, payload, prompt_text=None):
                payload = {**payload, **req_extra}
                payload.setdefault("model", "model")
                j, wall = post(args.port, payload)
                ch = j["choices"][0]
                msg = ch["message"]
                t = j.get("timings") or {}
                row = {
                    "tag": tag,
                    "wall_s": round(wall, 3),
                    "prompt_n": t.get("prompt_n"),
                    "predicted_n": t.get("predicted_n"),
                    "pp_tok_s": round(t.get("prompt_per_second") or 0, 2),
                    "gen_tok_s": round(t.get("predicted_per_second") or 0, 2),
                    "prompt_ms": round(t.get("prompt_ms") or 0, 1),
                    "predicted_ms": round(t.get("predicted_ms") or 0, 1),
                    "finish": ch.get("finish_reason"),
                    "content": (msg.get("content") or "").strip(),
                    "reasoning": (msg.get("reasoning_content") or "").strip()[:300],
                    "usage": j.get("usage"),
                }
                if prompt_text is not None:
                    row["prompt"] = prompt_text
                print(f"  [{tag}] wall={row['wall_s']:.2f}s pp={row['pp_tok_s']} tok/s "
                      f"gen={row['gen_tok_s']} tok/s prompt_n={row['prompt_n']} "
                      f"gen_n={row['predicted_n']} finish={row['finish']}", flush=True)
                return row

            if not args.skip_prompts:
                rows = []
                # cold, then identical repeat (prompt-cache warm), then the other two prompts
                seq = [("p1_cold", PROMPTS[0]), ("p1_warm", PROMPTS[0]),
                       ("p2", PROMPTS[1]), ("p3", PROMPTS[2])]
                for tag, p in seq:
                    rows.append(call(tag, {"messages": [{"role": "user", "content": p}],
                                            "max_tokens": args.max_tokens}, p))
                result["prompts"] = rows

            if args.general_qa:
                qa_rows = []
                for qid, q, expect in GENERAL_QA:
                    row = call(f"qa_{qid}", {"messages": [{"role": "user", "content": q}],
                                              "max_tokens": 100}, q)
                    row["expect"] = expect
                    row["ok"] = bool(re.search(expect, row["content"], re.I))
                    qa_rows.append(row)
                result["general_qa"] = qa_rows
                result["general_qa_ok"] = sum(r["ok"] for r in qa_rows)
                result["general_qa_total"] = len(qa_rows)
                print(f"  general QA: {result['general_qa_ok']}/{result['general_qa_total']}", flush=True)

            result["mem_after_runs_mb"] = proc_mem_mb(proc.pid)
            result["loadavg_after"] = loadavg()
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=15)
            except Exception:
                proc.kill()
    out_path = os.path.join(OUT_DIR, f"{args.label}.json")
    with open(out_path, "w") as f:
        json.dump(result, f, indent=2)
    print(f"saved {out_path}", flush=True)


if __name__ == "__main__":
    main()
