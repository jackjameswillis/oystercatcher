#!/usr/bin/env python3
"""Measure transcribe.cpp Cohere Nano (Q4_K_M or Q8_0) on jjwelite: load, per-clip wall, peak RSS."""
import os, resource, subprocess, sys, time
import numpy as np

sys.path.insert(0, "/home/jack/tailscribe/.venv/lib/python3.14/site-packages")
os.environ.setdefault("TRANSCRIBE_BACKEND", "cpu")
import transcribe_cpp

MODEL = sys.argv[1]
CLIPS = sys.argv[2:]

FFMPEG = "/home/jack/liquid-omni/bin/ffmpeg/ffmpeg"

def decode(path):
    p = subprocess.run(
        [FFMPEG, "-v", "error", "-i", path, "-f", "f32le", "-ac", "1", "-ar", "16000", "-"],
        capture_output=True, check=True,
    )
    return np.frombuffer(p.stdout, dtype=np.float32)

t0 = time.time()
model = transcribe_cpp.Model(MODEL, backend="cpu")
session = model.session(n_threads=4)
load_s = time.time() - t0
print(f"model={os.path.basename(MODEL)} load={load_s:.2f}s")

for path in CLIPS:
    audio = decode(path)
    dur = len(audio) / 16000
    for trial in range(2):
        t0 = time.time()
        res = session.run(audio, language="en", timestamps="none", transcript_style="verbatim")
        el = time.time() - t0
        print(f"  {os.path.basename(path)} dur={dur:.2f}s trial={trial+1} wall={el:.2f}s ({dur/el:.1f}x) text={res.text[:160]!r}")

peak_mb = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024
print(f"peak_rss={peak_mb:.0f} MB")
