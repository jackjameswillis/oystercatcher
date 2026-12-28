#!/usr/bin/env python3
"""LFM3-1.7B focused test: refined prompt + realistic tool loop (missing-command retry)."""
import json, os, re, shutil, subprocess, sys, time, urllib.request
sys.path.insert(0, os.path.dirname(__file__))
from bash_bench import BIN, OUT, LOGS, TOOLS, ACTIONS, PLAIN, post, wait_ready, get_cmd

VERSION = sys.argv[1] if len(sys.argv) > 1 else "v3"
MODEL_NAME = sys.argv[2] if len(sys.argv) > 2 else "lfm3_17b_nodraft"

SYSTEM = (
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

M = "/home/jack/llama-bench/models"
CONFIGS = {
    "lfm3_17b_nodraft": [
        "-m", "/home/jack/liquid-omni/models/liquid/lfm3-1.7b/LFM3-1.7B-Q4_K_M.gguf",
        "-t", "4", "-c", "4096", "-ngl", "0", "--parallel", "1", "--reasoning", "off", "--jinja",
    ],
    "lfm3_17b_dspark": [
        "-m", "/home/jack/liquid-omni/models/liquid/lfm3-1.7b/LFM3-1.7B-Q4_K_M.gguf",
        "-md", "/home/jack/oyster-research/models/LFM3-1.7B-DSpark-Q4_K_M.gguf",
        "--spec-type", "draft-dspark", "--spec-draft-n-max", "9",
        "-t", "4", "-c", "4096", "-ngl", "0", "--parallel", "1", "--reasoning", "off", "--jinja",
    ],
    "qwen35_2b": [
        "-m", "/home/jack/oyster-research/models/Qwen3.5-2B-MTP-Q4_K_M.gguf",
        "--spec-type", "draft-mtp", "--spec-draft-n-max", "3",
        "-t", "4", "-c", "4096", "-ngl", "0", "--parallel", "1", "--reasoning", "off", "--jinja",
    ],
}

def first_bin(command):
    # heuristic: first word of the first simple command (skip env assignments / nohup)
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

def run():
    model_args = CONFIGS[MODEL_NAME]
    log = open(os.path.join(LOGS, f"{MODEL_NAME}_{VERSION}.log"), "w")
    cmd = [BIN, *model_args, "--host", "127.0.0.1", "--port", "18092",
           "--alias", "model", "--no-webui"]
    proc = subprocess.Popen(cmd, stdout=log, stderr=subprocess.STDOUT)
    results = {"name": MODEL_NAME, "version": VERSION, "system": SYSTEM, "tasks": []}
    try:
        load_s = wait_ready(proc, 18092)
        results["load_s"] = round(load_s, 2)
        print(f"=== {MODEL_NAME} {VERSION} ready in {load_s:.1f}s ===")
        for task in ACTIONS + PLAIN:
            is_action = task in ACTIONS
            msgs = [{"role": "system", "content": SYSTEM}, {"role": "user", "content": task["prompt"]}]
            steps = []
            t0 = time.time()
            matched = False
            final = None
            for it in range(4):
                j, wall = post(18092, {
                    "model": "model", "messages": msgs, "tools": TOOLS, "tool_choice": "auto",
                    "temperature": 0, "seed": 42, "max_tokens": 240,
                })
                ch = j["choices"][0]
                msg = ch["message"]
                content = (msg.get("content") or "").strip()
                tname, command, err = get_cmd(msg)
                steps.append({"wall_s": round(wall, 2), "command": command, "tool": tname,
                              "content": content[:300], "finish": ch.get("finish_reason"),
                              "tcs": len(msg.get("tool_calls") or [])})
                if command is None:
                    final = content
                    break
                ok = matches(task, command) if is_action else False
                if ok:
                    matched = True
                # simulate bash result: missing binary → 127; otherwise success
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
        results["summary"] = {
            "action_ok": sum(r["ok"] for r in act), "action_total": len(act),
            "plain_ok": sum(r["ok"] for r in plain), "plain_total": len(plain),
            "median_total_s": sorted(r["wall_total_s"] for r in results["tasks"])[len(results["tasks"]) // 2],
        }
        print("SUMMARY", json.dumps(results["summary"]))
        with open(os.path.join(OUT, f"{MODEL_NAME}_{VERSION}.json"), "w") as f:
            json.dump(results, f, indent=2)
    finally:
        proc.terminate()
        try: proc.wait(timeout=15)
        except Exception: proc.kill()
        log.close()

if __name__ == "__main__":
    run()
