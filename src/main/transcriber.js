// Cohere Transcribe 2 Nano (GGUF) via transcribe.cpp — local, resident ASR.
// transcribe-cpp's native work runs on transcribe.cpp worker threads, so these
// async calls do not block Electron's main process event loop.
import fs from 'node:fs';
import { TranscribeModel } from 'transcribe-cpp';

// Decode the recorder's 16 kHz mono PCM16 WAV into the Float32 PCM transcribe.cpp expects.
export function wavToFloat32(buf) {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('not a RIFF/WAVE file');
  }
  let off = 12;
  let fmt = null;
  let data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      fmt = {
        format: buf.readUInt16LE(off + 8),
        channels: buf.readUInt16LE(off + 10),
        sampleRate: buf.readUInt32LE(off + 12),
        bits: buf.readUInt16LE(off + 22),
      };
    }
    if (id === 'data') data = buf.subarray(off + 8, Math.min(buf.length, off + 8 + size));
    off += 8 + size + (size & 1);
  }
  if (!fmt || !data) throw new Error('WAV missing fmt/data chunk');
  if (fmt.format !== 1 || fmt.bits !== 16) {
    throw new Error(`unsupported WAV format (format=${fmt.format}, bits=${fmt.bits}); need PCM16`);
  }
  if (fmt.sampleRate !== 16000) {
    throw new Error(`unsupported WAV sample rate ${fmt.sampleRate} Hz; need 16000`);
  }
  const channels = fmt.channels || 1;
  const frames = Math.floor(data.length / (2 * channels));
  const pcm = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) {
      sum += data.readInt16LE((i * channels + c) * 2);
    }
    pcm[i] = sum / channels / 32768;
  }
  return pcm;
}

export class Transcriber {
  constructor({ modelPath, threads = 4, language = 'en', style = 'verbatim' }) {
    this.modelPath = modelPath;
    this.threads = threads;
    this.language = language;
    this.style = style;
    this.status = 'stopped'; // stopped | loading | ready | error
    this.error = null;
    this.model = null;
    this.session = null;
    this._queue = Promise.resolve();
  }

  get ready() {
    return this.status === 'ready' && this.session !== null;
  }

  async start() {
    if (this.ready) return;
    this.status = 'loading';
    this.error = null;
    try {
      if (!fs.existsSync(this.modelPath)) {
        throw new Error(`ASR model not found: ${this.modelPath}`);
      }
      const t0 = Date.now();
      const model = await TranscribeModel.load(this.modelPath, { backend: 'cpu' });
      this.model = model;
      this.session = model.createSession({ nThreads: this.threads });
      this.status = 'ready';
      console.log(
        `[oystercatcher] asr ready in ${((Date.now() - t0) / 1000).toFixed(2)}s ` +
        `(${model.arch}, threads=${this.threads}, lang=${this.language || 'auto'})`,
      );
    } catch (err) {
      this.status = 'error';
      this.error = err;
      throw err;
    }
  }

  // Serialize inference on the single resident session.
  transcribeWav(wavB64) {
    const p = this._queue.then(() => this._transcribeNow(wavB64));
    this._queue = p.catch(() => {});
    return p;
  }

  async _transcribeNow(wavB64) {
    if (!this.ready) {
      throw new Error(this.error ? `ASR unavailable: ${this.error.message}` : `ASR status: ${this.status}`);
    }
    const buf = Buffer.from(wavB64, 'base64');
    const pcm = wavToFloat32(buf);
    if (pcm.length === 0) return '';
    const r = await this.session.run(pcm, {
      language: this.language || undefined,
      timestamps: 'none',
      transcriptStyle: this.style,
    });
    return (r.text || '').trim();
  }

  stop() {
    try { this.session?.dispose(); } catch { /* noop */ }
    try { this.model?.dispose(); } catch { /* noop */ }
    this.session = null;
    this.model = null;
    this.status = 'stopped';
  }
}
