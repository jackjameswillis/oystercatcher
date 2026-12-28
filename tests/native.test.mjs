import test from 'node:test';
import assert from 'node:assert/strict';
import { wavToFloat32 } from '../src/main/transcriber.js';

function makeWav(samples, sampleRate = 16000) {
  const dataLen = samples.length * 2;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataLen, 40);
  samples.forEach((v, i) => buf.writeInt16LE(v, 44 + i * 2));
  return buf;
}

test('transcriber module loads native binding and decodes WAV', () => {
  const wav = makeWav([0, 16384, -16384, 32767]);
  const pcm = wavToFloat32(wav);
  assert.equal(pcm.length, 4);
  assert.ok(Math.abs(pcm[0]) < 1e-6);
  assert.ok(Math.abs(pcm[1] - 0.5) < 1e-4);
  assert.ok(Math.abs(pcm[2] + 0.5) < 1e-4);
  assert.ok(pcm[3] > 0.99);
});

test('wavToFloat32 rejects unsupported WAVs', () => {
  assert.throws(() => wavToFloat32(Buffer.from('not a wav')));
  const wav = makeWav([0, 0], 44100);
  assert.throws(() => wavToFloat32(wav), /sample rate/);
});
