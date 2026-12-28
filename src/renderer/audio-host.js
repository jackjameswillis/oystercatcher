// Hidden-window mic host: mic capture → 16 kHz mono PCM16 WAV.
// Talks to the main process only through window.oy (preload bridge).
const api = window.oy;

let stream = null;
let ctx = null;
let source = null;
let worklet = null;
let chunks = [];
let recording = false;
let recId = null;
let captureGen = 0; // bumped on start/stop; invalidates in-flight async starts

// Runs in the AudioWorklet global scope: float32 mic frames → int16 PCM.
const WORKLET_CODE = `
class PcmCapture extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input[0]) {
      const f32 = input[0];
      const i16 = new Int16Array(f32.length);
      for (let i = 0; i < f32.length; i++) {
        const s = Math.max(-1, Math.min(1, f32[i]));
        i16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      this.port.postMessage(i16.buffer, [i16.buffer]);
    }
    return true;
  }
}
registerProcessor('pcm-capture', PcmCapture);
`;

function encodeWav(int16, sampleRate) {
  const buf = new ArrayBuffer(44 + int16.length * 2);
  const v = new DataView(buf);
  const ws = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  ws(0, 'RIFF');
  v.setUint32(4, 36 + int16.length * 2, true);
  ws(8, 'WAVE');
  ws(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);            // PCM
  v.setUint16(22, 1, true);            // mono
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  ws(36, 'data');
  v.setUint32(40, int16.length * 2, true);
  new Int16Array(buf, 44).set(int16);
  return buf;
}

function bufToB64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CH));
  }
  return btoa(bin);
}

function stopTracks(s) {
  try { s?.getTracks().forEach((t) => t.stop()); } catch { /* noop */ }
}

function closeCtx(c) {
  try { c?.close(); } catch { /* noop */ }
}

async function startRecording(id) {
  // Any new start supersedes an active or still-starting capture.
  const gen = ++captureGen;
  recording = false;
  cleanup();
  chunks = [];
  recId = id;

  let localStream = null;
  let localCtx = null;
  let localSource = null;
  let localWorklet = null;
  const stale = () => gen !== captureGen;

  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    if (stale()) { stopTracks(localStream); return; }
    localCtx = new AudioContext({ sampleRate: 16000 });
    const url = URL.createObjectURL(new Blob([WORKLET_CODE], { type: 'application/javascript' }));
    try {
      await localCtx.audioWorklet.addModule(url);
    } finally {
      URL.revokeObjectURL(url);
    }
    if (stale()) { closeCtx(localCtx); stopTracks(localStream); return; }
    localSource = localCtx.createMediaStreamSource(localStream);
    localWorklet = new AudioWorkletNode(localCtx, 'pcm-capture');
    localWorklet.port.onmessage = (e) => {
      if (gen === captureGen) chunks.push(new Int16Array(e.data));
    };
    localSource.connect(localWorklet);
    if (stale()) {
      try { localWorklet.disconnect(); } catch { /* noop */ }
      try { localSource.disconnect(); } catch { /* noop */ }
      closeCtx(localCtx);
      stopTracks(localStream);
      return;
    }
    stream = localStream;
    ctx = localCtx;
    source = localSource;
    worklet = localWorklet;
    recording = true;
    api.send('recording-started', { recId: id });
  } catch (err) {
    try { localWorklet?.disconnect(); } catch { /* noop */ }
    try { localSource?.disconnect(); } catch { /* noop */ }
    closeCtx(localCtx);
    stopTracks(localStream);
    if (stale()) return; // old start failed after being cancelled/superseded
    recording = false;
    api.send('recording-error', {
      recId: id,
      message: `${err && err.name}: ${err && err.message}`,
    });
  }
}

function cleanup() {
  try { if (worklet) { worklet.port.onmessage = null; worklet.disconnect(); } } catch { /* noop */ }
  try { source?.disconnect(); } catch { /* noop */ }
  stopTracks(stream);
  closeCtx(ctx);
  worklet = null;
  source = null;
  stream = null;
  ctx = null;
}

function stopRecording() {
  const id = recId;
  const wasRecording = recording;
  captureGen += 1; // cancel any pending start; a later start gets a new id
  recording = false;
  if (!wasRecording) {
    cleanup();
    api.send('recording-stopped', { recId: id, wavB64: null });
    return;
  }
  const sampleRate = ctx?.sampleRate ?? 16000;
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const pcm = new Int16Array(total);
  let off = 0;
  for (const c of chunks) { pcm.set(c, off); off += c.length; }
  chunks = [];
  cleanup();
  const wav = encodeWav(pcm, sampleRate);
  api.send('recording-stopped', { recId: id, wavB64: bufToB64(wav) });
}

api.on('cmd', (cmd) => {
  if (cmd.type === 'start-recording') startRecording(cmd.recId);
  else if (cmd.type === 'stop-recording') stopRecording();
});

api.send('audio-host-ready');
