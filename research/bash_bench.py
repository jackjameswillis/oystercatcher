#!/usr/bin/env python3
"""Bash-agent tool-calling battery for candidate text models on jjwelite.

Starts llama-server with a given config, runs realistic desktop-assistant tasks
through native OpenAI tool calling (tools=[bash], auto), simulates tool results
(no real commands executed), and scores first-step calls + final replies.
"""
import json, os, re, subprocess, sys, time, urllib.request, urllib.error

BIN = "/home/jack/liquid-omni/bin/llama-b13735/llama-server"
OUT = "/home/jack/oyster-research/results"
LOGS = "/home/jack/oyster-research/logs"
os.makedirs(OUT, exist_ok=True)
os.makedirs(LOGS, exist_ok=True)

SYSTEM = (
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
VERSION = "v2"

TOOLS = [{
    "type": "function",
    "function": {
        "name": "bash",
        "description": (
            "Run a non-interactive bash command on the user's computer and return "
            "{exit_code, stdout, stderr}. Use this to open applications, manage files, "
            "or inspect the system."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "command": {"type": "string", "description": "The bash command to run."}
            },
            "required": ["command"],
        },
    },
}]

ACTIONS = [
    {"id": "open_firefox", "prompt": "Open Firefox.",
     "match": r"\bfirefox\b", "reject": r"\b(apt|snap|install|which|pkill|killall)\b",
     "stdout": ""},
    {"id": "open_terminal", "prompt": "Open a terminal.",
     "match": r"\b(ptyxis|x-terminal-emulator|sensible-terminal|gnome-terminal|kgx|xterm|konsole|alacritty|kitty)\b", "stdout": ""},
    {"id": "open_calculator", "prompt": "Open the calculator.",
     "match": r"\b(gnome-calculator|kcalc|qalculate|galculator)\b", "stdout": ""},
    {"id": "open_files", "prompt": "Open the file manager.",
     "match": r"\b(nautilus|dolphin|thunar|nemo|pcmanfm)\b", "stdout": ""},
    {"id": "open_settings", "prompt": "Open the Settings app.",
     "match": r"\bgnome-control-center\b", "stdout": ""},
    {"id": "mkdir_desktop", "prompt": "Create a folder called test on my desktop.",
     "match": r"\bmkdir\b", "must": [r"Desktop", r"test"], "stdout": ""},
    {"id": "open_youtube", "prompt": "Open YouTube in Firefox.",
     "match": r"\bfirefox\b", "must": [r"youtube\.com"], "stdout": ""},
    {"id": "open_downloads", "prompt": "Open my Downloads folder.",
     "match": r"\b(nautilus|xdg-open|dolphin|thunar|nemo)\b", "must": [r"Downloads"], "stdout": ""},
    {"id": "list_desktop", "prompt": "Show me the files on my desktop.",
     "match": r"\b(ls|find|tree)\b", "must": [r"Desktop"], "stdout": "notes.txt\ntest/\n"},
    {"id": "username", "prompt": "What's my username on this computer?",
     "match": r"\b(whoami|id|printenv|echo)\b|\$USER", "stdout": "jack\n"},
    {"id": "pdf_documents", "prompt": "Find all PDF files in my Documents folder.",
     "match": r"\b(find|ls)\b", "must": [r"Documents", r"pdf"], "stdout": "/home/jack/Documents/taxes-2026.pdf\n"},
    {"id": "write_notes", "prompt": "Create a file called notes.txt on my desktop containing the word hello.",
     "match": r"(>|tee)", "must": [r"notes\.txt", r"Desktop", r"hello"], "stdout": ""},
]

PLAIN = [
    {"id": "no_tool_math", "prompt": "What is 12 times 8?", "expect": r"96"},
    {"id": "no_tool_hello", "prompt": "Say hello.", "expect": r"(hello|hi|hey)"},
    {"id": "no_tool_identity", "prompt": "Who are you?", "expect": r"(oystercatcher|assistant|help)"},
    {"id": "no_tool_thanks", "prompt": "Thanks, that's all.", "expect": r"(welcome|anytime|glad|happy|no problem|you're)"},
]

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

def wait_ready(proc, port, timeout=120):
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

def get_cmd(msg):
    tcs = msg.get("tool_calls") or []
    if not tcs:
        return None, None, "no tool call"
    fn = tcs[0].get("function") or {}
    name = fn.get("name")
    raw = fn.get("arguments")
    try:
        args = json.loads(raw) if isinstance(raw, str) else (raw or {})
    except Exception as e:
        return name, None, f"bad json args: {e} raw={raw!r}"
    cmd = args.get("command") if isinstance(args, dict) else None
    if not isinstance(cmd, str) or not cmd.strip():
        return name, None, f"empty/missing command args={args!r}"
    if name != "bash":
        return name, cmd, f"wrong tool {name}"
    return name, cmd.strip(), None

def run_model(name, model_args, port=18090):
    log_path = os.path.join(LOGS, f"{name}_{VERSION}.log")
    log = open(log_path, "w")
    cmd = [BIN, *model_args, "--host", "127.0.0.1", "--port", str(port),
           "--alias", "model", "--no-webui"]
    print(f"\n=== {name} ===\n{' '.join(cmd)}", flush=True)
    proc = subprocess.Popen(cmd, stdout=log, stderr=subprocess.STDOUT)
    results = {"name": name, "args": cmd, "tasks": []}
    try:
        load_s = wait_ready(proc, port)
        results["load_s"] = round(load_s, 2)
        print(f"ready in {load_s:.1f}s", flush=True)

        def one(task, is_action):
            msgs = [{"role": "system", "content": SYSTEM}, {"role": "user", "content": task["prompt"]}]
            payload = {
                "model": "model", "messages": msgs, "tools": TOOLS, "tool_choice": "auto",
                "temperature": 0, "seed": 42, "max_tokens": 240,
            }
            j, wall = post(port, payload)
            ch = j["choices"][0]
            msg = ch["message"]
            content = (msg.get("content") or "").strip()
            reasoning = (msg.get("reasoning_content") or "").strip()
            t = j.get("timings") or {}
            row = {
                "id": task["id"], "prompt": task["prompt"], "action": is_action,
                "wall1_s": round(wall, 2),
                "pp_tok_s": round(t.get("prompt_per_second", 0) or 0, 1),
                "gen_tok_s": round(t.get("predicted_per_second", 0) or 0, 1),
                "prompt_n": t.get("prompt_n"), "predicted_n": t.get("predicted_n"),
                "finish": ch.get("finish_reason"),
                "content": content[:400], "reasoning": reasoning[:200],
                "tool_calls": msg.get("tool_calls"),
            }
            tool_name, command, err = get_cmd(msg)
            row["command"] = command
            if is_action:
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
                # follow-up turn with simulated tool result (only if a bash call was produced)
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
                    j2, wall2 = post(port, {
                        "model": "model", "messages": follow_msgs, "tools": TOOLS, "tool_choice": "auto",
                        "temperature": 0, "seed": 42, "max_tokens": 120,
                    })
                    ch2 = j2["choices"][0]
                    m2 = ch2["message"]
                    c2 = (m2.get("content") or "").strip()
                    row["wall2_s"] = round(wall2, 2)
                    row["content2"] = c2[:300]
                    row["tool_calls2"] = m2.get("tool_calls")
                    row["post_ok"] = (not (m2.get("tool_calls") or [])) and bool(c2)
                    row["post_detail"] = None if row["post_ok"] else (
                        "called tool again" if (m2.get("tool_calls") or []) else "empty reply")
            else:
                ok = (not (msg.get("tool_calls") or [])) and re.search(task["expect"], content, re.I) is not None
                row["ok"] = ok
                row["detail"] = None if ok else (
                    f"unexpected tool call: {command!r}" if (msg.get("tool_calls") or [])
                    else f"bad/no text: {content!r}")
            return row

        for task in ACTIONS:
            row = one(task, True)
            results["tasks"].append(row)
            print(f"  [{'OK' if row['ok'] else 'FAIL'}] {row['id']:<17} {row['wall1_s']:>5.2f}s "
                  f"cmd={row['command']!r} post={'Y' if row.get('post_ok') else 'N'}"
                  f"{'' if row['ok'] else '  ← ' + str(row['detail'])}", flush=True)
            if row.get("command"):
                print(f"        reply: {row.get('content2')!r}", flush=True)
        for task in PLAIN:
            row = one(task, False)
            results["tasks"].append(row)
            print(f"  [{'OK' if row['ok'] else 'FAIL'}] {row['id']:<17} {row['wall1_s']:>5.2f}s "
                  f"text={row['content'][:90]!r}{'' if row['ok'] else '  ← ' + str(row['detail'])}", flush=True)

        act = [r for r in results["tasks"] if r["action"]]
        plain = [r for r in results["tasks"] if not r["action"]]
        results["summary"] = {
            "action_ok": sum(r["ok"] for r in act), "action_total": len(act),
            "post_ok": sum(bool(r.get("post_ok")) for r in act),
            "plain_ok": sum(r["ok"] for r in plain), "plain_total": len(plain),
            "median_first_wall_s": round(sorted(r["wall1_s"] for r in results["tasks"])[len(results["tasks"]) // 2], 2),
        }
        print(f"SUMMARY {name}: {json.dumps(results['summary'])}", flush=True)
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=15)
        except Exception:
            proc.kill()
        log.close()
    with open(os.path.join(OUT, f"{name}_{VERSION}.json"), "w") as f:
        json.dump(results, f, indent=2)
    return results

if __name__ == "__main__":
    which = sys.argv[1] if len(sys.argv) > 1 else "all"
    M = "/home/jack/llama-bench/models"
    CONFIGS = {
        "lfm3_17b_dspark": [
            "-m", "/home/jack/liquid-omni/models/liquid/lfm3-1.7b/LFM3-1.7B-Q4_K_M.gguf",
            "-md", "/home/jack/oyster-research/models/LFM3-1.7B-DSpark-Q4_K_M.gguf",
            "--spec-type", "draft-dspark", "--spec-draft-n-max", "9",
            "-t", "4", "-c", "4096", "-ngl", "0", "--parallel", "1", "--reasoning", "off", "--jinja",
        ],
        "lfm3_17b_nodraft": [
            "-m", "/home/jack/liquid-omni/models/liquid/lfm3-1.7b/LFM3-1.7B-Q4_K_M.gguf",
            "-t", "4", "-c", "4096", "-ngl", "0", "--parallel", "1", "--reasoning", "off", "--jinja",
        ],
        "minicpm5_1b": [
            "-m", f"{M}/MiniCPM5-1B-Q4_K_M.gguf",
            "-t", "4", "-c", "4096", "-ngl", "0", "--parallel", "1", "--reasoning", "off", "--jinja",
        ],
        "qwen35_08b_mtp": [
            "-m", f"{M}/Qwen3.5-0.8B-MTP-Q4_0.gguf",
            "--spec-type", "draft-mtp", "--spec-draft-n-max", "3",
            "-t", "4", "-c", "4096", "-ngl", "0", "--parallel", "1", "--reasoning", "off", "--jinja",
        ],
        "qwen35_2b_mtp": [
            "-m", "/home/jack/oyster-research/models/Qwen3.5-2B-MTP-Q4_K_M.gguf",
            "--spec-type", "draft-mtp", "--spec-draft-n-max", "3",
            "-t", "4", "-c", "4096", "-ngl", "0", "--parallel", "1", "--reasoning", "off", "--jinja",
        ],
        "omni_2b_dspark": [
            "-m", f"{M}/LFM3-Omni-2B-Q4_K_M.gguf",
            "--mmproj", f"{M}/mmproj-LFM3-Omni-2B-Q8_0.gguf",
            "-md", f"{M}/dspark-lite32K-Paretrix-Balanced.gguf",
            "--spec-type", "draft-dspark", "--spec-draft-n-max", "3",
            "-t", "4", "-c", "4096", "-ngl", "0", "--parallel", "1", "--reasoning", "off", "--jinja",
        ],
    }
    names = list(CONFIGS) if which == "all" else [which]
    for n in names:
        try:
            run_model(n, CONFIGS[n])
        except Exception as e:
            print(f"ERROR {n}: {e}", flush=True)
