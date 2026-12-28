#!/usr/bin/env python3
"""Bash-agent tool-calling battery (v2 = first-call + simulated result,
v3 = refined prompt + missing-command retry loop) for arbitrary llama-server
configs, including PrismML's Ternary-Bonsai with custom sampling.

Reuses the exact system prompts / tasks / scoring from bash_bench.py (v2)
and loop_bench.py (v3) so results are directly comparable.

Usage:
  python3 bonsai_agent_bench.py --config lfm3_17b --version v3
  python3 bonsai_agent_bench.py --config bonsai_pq2_rec --version v3 --tag rec
  ... --version v2 ...
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from bash_bench import (  # noqa: E402
    ACTIONS, PLAIN, TOOLS, get_cmd,
)

HOME = os.path.expanduser("~")
OUT = os.environ.get("BONSAI_OUT", os.path.join(HOME, "oyster-research/bonsai/results"))
LOGS = os.environ.get("BONSAI_LOGS", os.path.join(HOME, "oyster-research/bonsai/logs"))
os.makedirs(OUT, exist_ok=True)
os.makedirs(LOGS, exist_ok=True)

LFM3_BIN = os.path.join(HOME, "liquid-omni/bin/llama-b13735/llama-server")
LFM3_MODEL = os.path.join(HOME, "liquid-omni/models/liquid/lfm3-1.7b/LFM3-1.7B-Q4_K_M.gguf")
PRISM_BIN = os.path.join(HOME, "oyster-research/bonsai/bin/llama-prism-b12397-30256a2/llama-server")
PRISM_MODELS = os.path.join(HOME, "oyster-research/bonsai/models")

SYSTEM_V2 = (
    "You are Oystercatcher, a voice assistant on the user's Linux desktop (Ubuntu with GNOME on Wayland). "
    "You can control the computer with the bash tool. "
    "Installed desktop apps and their launch commands: Firefox = firefox; Files = nautilus; "
    "Terminal = ptyxis; Calculator = gnome-calculator; Settings = gnome-control-center; "
    "Text Editor = gnome-text-editor. "
    "When the user asks you to open an application, manage files, or inspect the computer, you must call the "
    "bash tool with exactly one shell command; do not answer in text instead of calling the tool. "
    "Use the exact launch commands above for installed apps. "
    "Start GUI applications in the background so the command returns immediately "
    "(for example: nohup firefox >/dev/null 2>&1 &). "
    "Answer in plain text only when no action or command is needed (small talk or simple questions). "
    "Never show the command to the user; after a tool result, reply with one short sentence."
)

SYSTEM_V3 = (
    "You are Oystercatcher, a voice assistant on the user's Linux desktop (Ubuntu with GNOME on Wayland). "
    "You can control the computer with the bash tool. "
    "Installed desktop apps and their launch commands: Firefox = firefox; Files = nautilus; "
    "Terminal = ptyxis; Calculator = gnome-calculator; Settings = gnome-control-center; "
    "Text Editor = gnome-text-editor. "
    "When the user asks you to open an application, manage files, or inspect the computer, you must call the "
    "bash tool with exactly one shell command; do not answer in text instead of calling the tool. "
    "Use the exact launch commands listed above for installed apps; never invent launch commands. "
    "When asked to open a folder, launch the file manager on that folder (for example: nautilus ~/Downloads) "
    "instead of listing it with ls. "
    "Start GUI applications in the background so the command returns immediately "
    "(for example: nohup firefox >/dev/null 2>&1 &). "
    "Do not call the bash tool for greetings, small talk, or simple arithmetic or knowledge questions; "
    "reply in plain text for those. "
    "Never show the command to the user; after a tool result, reply with one short sentence."
)

# Recommended Bonsai non-thinking sampling (model card, 2026-12-28).
BONSAI_REC = {
    "temperature": 0.7, "top_p": 0.8, "top_k": 20, "min_p": 0.0,
    "presence_penalty": 1.5, "repeat_penalty": 1.0, "repeat_last_n": 64, "seed": 42,
}
BONSAI_GREEDY = {"temperature": 0, "seed": 42}
BONSAI_OFF = {"chat_template_kwargs": {"enable_thinking": False}}

COMMON_SERVER = ["-t", "4", "-c", "4096", "-ngl", "0", "--parallel", "1", "--jinja"]

CONFIGS = {
    "lfm3_17b": {
        "bin": LFM3_BIN, "model": LFM3_MODEL, "label": "lfm3_17b",
        "args": [*COMMON_SERVER, "--reasoning", "off"],
        "req_extra": {"temperature": 0, "seed": 42},
    },
    "qwen35_2b": {
        "bin": LFM3_BIN,
        "model": os.path.join(HOME, "oyster-research/models/Qwen3.5-2B-MTP-Q4_K_M.gguf"),
        "label": "qwen35_2b",
        "args": [*COMMON_SERVER, "--reasoning", "off", "--spec-type", "draft-mtp",
                 "--spec-draft-n-max", "3"],
        "req_extra": {"temperature": 0, "seed": 42},
    },
    "bonsai_pq2_rec": {
        "bin": PRISM_BIN, "model": os.path.join(PRISM_MODELS, "Ternary-Bonsai-2-4B-PQ2_0.gguf"),
        "label": "bonsai_pq2", "args": [*COMMON_SERVER, "-fa", "on", "--reasoning", "off"],
        "req_extra": {**BONSAI_OFF, **BONSAI_REC},
    },
    "bonsai_pq2_greedy": {
        "bin": PRISM_BIN, "model": os.path.join(PRISM_MODELS, "Ternary-Bonsai-2-4B-PQ2_0.gguf"),
        "label": "bonsai_pq2", "args": [*COMMON_SERVER, "-fa", "on", "--reasoning", "off"],
        "req_extra": {**BONSAI_OFF, **BONSAI_GREEDY},
    },
    "bonsai_ptq1_rec": {
        "bin": PRISM_BIN, "model": os.path.join(PRISM_MODELS, "Ternary-Bonsai-2-4B-PTQ1_0.gguf"),
        "label": "bonsai_ptq1", "args": [*COMMON_SERVER, "-fa", "on", "--reasoning", "off"],
        "req_extra": {**BONSAI_OFF, **BONSAI_REC},
    },
    "bonsai_q2_rec": {
        "bin": PRISM_BIN, "model": os.path.join(PRISM_MODELS, "Ternary-Bonsai-2-4B-Q2_0.gguf"),
        "label": "bonsai_q2", "args": [*COMMON_SERVER, "-fa", "on", "--reasoning", "off"],
        "req_extra": {**BONSAI_OFF, **BONSAI_REC},
    },
    "bonsai_pq2_mtp_rec": {
        "bin": PRISM_BIN, "model": os.path.join(PRISM_MODELS, "Ternary-Bonsai-2-4B-PQ2_0-MTP-Q8_0.gguf"),
        "label": "bonsai_pq2_mtp", "args": [*COMMON_SERVER, "-fa", "on", "--reasoning", "off",
                                            "--spec-type", "draft-mtp", "--spec-draft-n-max", "2",
                                            "--spec-draft-n-min", "0", "--spec-draft-p-min", "0"],
        "req_extra": {**BONSAI_OFF, **BONSAI_REC},
    },
    "bonsai_pq2_mtp_greedy": {
        "bin": PRISM_BIN, "model": os.path.join(PRISM_MODELS, "Ternary-Bonsai-2-4B-PQ2_0-MTP-Q8_0.gguf"),
        "label": "bonsai_pq2_mtp", "args": [*COMMON_SERVER, "-fa", "on", "--reasoning", "off",
                                            "--spec-type", "draft-mtp", "--spec-draft-n-max", "2",
                                            "--spec-draft-n-min", "0", "--spec-draft-p-min", "0"],
        "req_extra": {**BONSAI_OFF, **BONSAI_GREEDY},
    },
}

VERSION = "v3"


def post(port, payload, timeout=180):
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
            raise RuntimeError(f"server exited with {proc.returncode}")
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
                if line.startswith(("VmRSS:", "VmHWM:")):
                    k, v = line.split(":", 1)
                    out[k] = round(int(v.strip().split()[0]) / 1024, 1)
    except Exception:
        pass
    return out


def loadavg():
    with open("/proc/loadavg") as f:
        return f.read().split()[:3]


def make_payload(cfg, msgs, tools=None, max_tokens=240):
    payload = {
        "model": "model", "messages": msgs, "max_tokens": max_tokens,
        "seed": 42, "temperature": 0,
    }
    if tools is not None:
        payload["tools"] = tools
        payload["tool_choice"] = "auto"
    payload.update(cfg["req_extra"])
    return payload


def make_server(cfg, version, proc_tag, port, log_path):
    name = f"{cfg['label']}_{version}" + (f"_{proc_tag}" if proc_tag else "")
    log = open(log_path, "w")
    cmd = [cfg["bin"], "-m", cfg["model"], *cfg["args"], "--host", "127.0.0.1",
           "--port", str(port), "--alias", "model", "--no-webui"]
    print(f"\n=== {name} ===\n{' '.join(cmd)}", flush=True)
    proc = subprocess.Popen(cmd, stdout=log, stderr=subprocess.STDOUT)
    return proc, log, cmd, name


def run_v2(cfg, proc, port, results, water):
    results["tasks"] = []
    system = SYSTEM_V2
    for task in ACTIONS:
        msgs = [{"role": "system", "content": system}, {"role": "user", "content": task["prompt"]}]
        j, wall = post(port, make_payload(cfg, msgs, tools=TOOLS, max_tokens=240))
        ch = j["choices"][0]
        msg = ch["message"]
        content = (msg.get("content") or "").strip()
        reasoning = (msg.get("reasoning_content") or "").strip()
        t = j.get("timings") or {}
        tool_name, command, err = get_cmd(msg)
        row = {
            "id": task["id"], "prompt": task["prompt"], "action": True,
            "wall1_s": round(wall, 2),
            "pp_tok_s": round(t.get("prompt_per_second", 0) or 0, 1),
            "gen_tok_s": round(t.get("predicted_per_second", 0) or 0, 1),
            "prompt_n": t.get("prompt_n"), "predicted_n": t.get("predicted_n"),
            "finish": ch.get("finish_reason"),
            "content": content[:400], "reasoning": reasoning[:200],
            "tool_calls": msg.get("tool_calls"),
            "command": command,
        }
        ok = False
        detail = err
        if command:
            low = command.lower()
            ok = re.search(task["match"], low, re.I) is not None
            if ok and task.get("reject"):
                ok = re.search(task["reject"], low, re.I) is None
            for m in task.get("must", []):
                if not re.search(m, low, re.I):
                    ok = False
            detail = None if ok else f"command mismatch: {command!r}"
        row["ok"] = ok
        row["detail"] = detail
        if command is not None and tool_name == "bash":
            tc = msg["tool_calls"][0]
            tool_msg = {
                "role": "tool", "tool_call_id": tc.get("id", "call_1"), "name": "bash",
                "content": json.dumps({"exit_code": 0, "stdout": task.get("stdout", ""), "stderr": ""}),
            }
            follow_msgs = msgs + [
                {"role": "assistant", "content": msg.get("content") or "", "tool_calls": msg["tool_calls"]},
                tool_msg,
            ]
            j2, wall2 = post(port, make_payload(cfg, follow_msgs, tools=TOOLS, max_tokens=120))
            ch2 = j2["choices"][0]
            m2 = ch2["message"]
            c2 = (m2.get("content") or "").strip()
            row["wall2_s"] = round(wall2, 2)
            row["content2"] = c2[:300]
            row["tool_calls2"] = m2.get("tool_calls")
            row["post_ok"] = (not (m2.get("tool_calls") or [])) and bool(c2)
            row["post_detail"] = None if row["post_ok"] else (
                "called tool again" if (m2.get("tool_calls") or []) else "empty reply")
        results["tasks"].append(row)
        print(f"  [{'OK' if row['ok'] else 'FAIL'}] {row['id']:<17} {row['wall1_s']:>5.2f}s "
              f"cmd={row['command']!r} post={'Y' if row.get('post_ok') else 'N'}"
              f"{'' if row['ok'] else '  <- ' + str(row['detail'])}", flush=True)
        if row.get("command"):
            print(f"        reply: {row.get('content2')!r}", flush=True)
    for task in PLAIN:
        msgs = [{"role": "system", "content": system}, {"role": "user", "content": task["prompt"]}]
        j, wall = post(port, make_payload(cfg, msgs, tools=TOOLS, max_tokens=240))
        ch = j["choices"][0]
        msg = ch["message"]
        content = (msg.get("content") or "").strip()
        reasoning = (msg.get("reasoning_content") or "").strip()
        t = j.get("timings") or {}
        tool_name, command, err = get_cmd(msg)
        ok = (not (msg.get("tool_calls") or [])) and re.search(task["expect"], content, re.I) is not None
        row = {
            "id": task["id"], "prompt": task["prompt"], "action": False,
            "wall1_s": round(wall, 2),
            "pp_tok_s": round(t.get("prompt_per_second", 0) or 0, 1),
            "gen_tok_s": round(t.get("predicted_per_second", 0) or 0, 1),
            "prompt_n": t.get("prompt_n"), "predicted_n": t.get("predicted_n"),
            "finish": ch.get("finish_reason"),
            "content": content[:400], "reasoning": reasoning[:200],
            "tool_calls": msg.get("tool_calls"),
            "command": command, "ok": ok,
            "detail": None if ok else (
                f"unexpected tool call: {command!r}" if (msg.get("tool_calls") or [])
                else f"bad/no text: {content!r}"),
        }
        results["tasks"].append(row)
        print(f"  [{'OK' if row['ok'] else 'FAIL'}] {row['id']:<17} {row['wall1_s']:>5.2f}s "
              f"text={row['content'][:90]!r}{'' if row['ok'] else '  <- ' + str(row['detail'])}",
              flush=True)
    act = [r for r in results["tasks"] if r["action"]]
    plain = [r for r in results["tasks"] if not r["action"]]
    walls = sorted(r["wall1_s"] for r in results["tasks"])
    results["summary"] = {
        "action_ok": sum(r["ok"] for r in act), "action_total": len(act),
        "post_ok": sum(bool(r.get("post_ok")) for r in act),
        "plain_ok": sum(r["ok"] for r in plain), "plain_total": len(plain),
        "median_first_wall_s": round(walls[len(walls) // 2], 2),
    }


def first_bin(command):
    seg = re.split(r"\|\||&&|;|\|", command.strip(), maxsplit=1)[0].strip()
    toks = seg.split()
    while toks and (re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", toks[0]) or toks[0] in ("nohup", "env", "setsid")):
        toks = toks[1:]
    if not toks:
        return None
    t = toks[0].strip("'\"")
    if "/" in t:
        return t if os.path.exists(t) else None
    return shutil.which(t)


def matches(task, cmd):
    low = cmd.lower()
    ok = re.search(task["match"], low, re.I) is not None
    if ok and task.get("reject"):
        ok = re.search(task["reject"], low, re.I) is None
    for m in task.get("must", []):
        if not re.search(m, low, re.I):
            ok = False
    return ok


def run_v3(cfg, proc, port, results, water):
    results["tasks"] = []
    system = SYSTEM_V3
    for task in ACTIONS + PLAIN:
        is_action = task in ACTIONS
        msgs = [{"role": "system", "content": system}, {"role": "user", "content": task["prompt"]}]
        steps = []
        t0 = time.time()
        matched = False
        final = None
        for it in range(4):
            j, wall = post(port, make_payload(cfg, msgs, tools=TOOLS, max_tokens=240))
            ch = j["choices"][0]
            msg = ch["message"]
            content = (msg.get("content") or "").strip()
            reasoning = (msg.get("reasoning_content") or "").strip()
            t = j.get("timings") or {}
            tname, command, err = get_cmd(msg)
            steps.append({"wall_s": round(wall, 2), "command": command, "tool": tname,
                          "content": content[:300], "reasoning": reasoning[:200],
                          "finish": ch.get("finish_reason"),
                          "tcs": len(msg.get("tool_calls") or []),
                          "pp_tok_s": round(t.get("prompt_per_second", 0) or 0, 1),
                          "gen_tok_s": round(t.get("predicted_per_second", 0) or 0, 1)})
            if command is None:
                final = content
                break
            ok = matches(task, command) if is_action else False
            if ok:
                matched = True
            binary = first_bin(command)
            if binary is None and not re.search(r"\b(echo|cd|export|alias)\b", command):
                tc = msg["tool_calls"][0]
                exit_code, stdout, stderr = 127, "", "bash: line 1: command not found"
            else:
                exit_code = 0
                stdout = task.get("stdout", "") if is_action and ok else ""
                stderr = ""
            msgs.append({"role": "assistant", "content": msg.get("content") or "",
                         "tool_calls": msg["tool_calls"]})
            msgs.append({"role": "tool", "tool_call_id": msg["tool_calls"][0].get("id", "call_1"),
                         "name": "bash",
                         "content": json.dumps({"exit_code": exit_code, "stdout": stdout, "stderr": stderr})})
        wall_total = round(time.time() - t0, 2)
        if is_action:
            ok = matched
        else:
            ok = (final is not None) and bool(final) and re.search(task["expect"], final, re.I) is not None
        row = {"id": task["id"], "prompt": task["prompt"], "action": is_action,
               "ok": ok, "matched": matched if is_action else None,
               "wall_total_s": wall_total, "steps": steps, "final": final}
        results["tasks"].append(row)
        print(f"  [{'OK' if ok else 'FAIL'}] {task['id']:<17} total={wall_total:>5.2f}s "
              f"steps={[(s['command'], s['tcs']) for s in steps]} final={final!r}", flush=True)
    act = [r for r in results["tasks"] if r["action"]]
    plain = [r for r in results["tasks"] if not r["action"]]
    walls = sorted(r["wall_total_s"] for r in results["tasks"])
    results["summary"] = {
        "action_ok": sum(r["ok"] for r in act), "action_total": len(act),
        "plain_ok": sum(r["ok"] for r in plain), "plain_total": len(plain),
        "median_total_s": round(walls[len(walls) // 2], 2),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True, choices=sorted(CONFIGS))
    ap.add_argument("--version", default="v3", choices=["v2", "v3"])
    ap.add_argument("--port", type=int, default=18092)
    ap.add_argument("--tag", default="", help="extra suffix for output filenames")
    args = ap.parse_args()
    cfg = CONFIGS[args.config]
    suffix = f"_{args.tag}" if args.tag else ""
    log_path = os.path.join(LOGS, f"{cfg['label']}_{args.version}{suffix}.log")
    proc, log, cmd, name = make_server(cfg, args.version, args.tag, args.port, log_path)
    results = {"name": args.config, "label": cfg["label"], "version": args.version,
               "cmd": cmd, "req_extra": cfg["req_extra"],
               "loadavg_before": loadavg(), "started": time.strftime("%Y-%m-%d %H:%M:%S")}
    try:
        load_s = wait_ready(proc, args.port)
        results["load_s"] = round(load_s, 2)
        results["mem_after_load_mb"] = proc_mem_mb(proc.pid)
        print(f"ready in {load_s:.1f}s mem={results['mem_after_load_mb']}", flush=True)
        if args.version == "v2":
            run_v2(cfg, proc, args.port, results, None)
        else:
            run_v3(cfg, proc, args.port, results, None)
        results["mem_after_runs_mb"] = proc_mem_mb(proc.pid)
        results["loadavg_after"] = loadavg()
        print("SUMMARY", json.dumps(results["summary"]), flush=True)
        with open(os.path.join(OUT, f"{cfg['label']}_{args.version}{suffix}.json"), "w") as f:
            json.dump(results, f, indent=2)
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=15)
        except Exception:
            proc.kill()
        log.close()


if __name__ == "__main__":
    main()
