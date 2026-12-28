#!/usr/bin/env node
// Oystercatcher tray frames — pure Node, no deps.
// Draws a 32x32 pixel-art oystercatcher (black/white plumage, long orange bill)
// in several poses on a transparent background, upscales x2 (nearest) and
// writes 64x64 PNGs to assets/bird/.
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'assets', 'bird');
const N = 32;      // art grid
const SCALE = 2;   // output = 64x64

// ---- palette -------------------------------------------------------------
const PAL = {
  K: [0x20, 0x21, 0x24, 255], // near-black plumage (head/back/wings/tail)
  W: [0xf8, 0xf9, 0xfa, 255], // white belly + eye
  O: [0xff, 0x4a, 0x1f, 255], // orange-red bill (the oystercatcher signature)
  L: [0xe0, 0x65, 0x3a, 255], // coral legs/feet
  G: [0x5f, 0x63, 0x68, 255], // grey wing accent
  H: [0xf2, 0xf5, 0xf9, 255], // light halo outline for dark panels
};

// ---- tiny drawing lib ----------------------------------------------------
function newBuf() { return Buffer.alloc(N * N * 4, 0); } // RGBA, transparent

function px(b, x, y, rgb) {
  x = Math.round(x); y = Math.round(y);
  if (x < 0 || x >= N || y < 0 || y >= N) return;
  const i = (y * N + x) * 4;
  b[i] = rgb[0]; b[i + 1] = rgb[1]; b[i + 2] = rgb[2]; b[i + 3] = 255;
}

function disc(b, cx, cy, rr, rgb) {
  const r2 = rr * rr, m = Math.ceil(rr);
  for (let dy = -m; dy <= m; dy++)
    for (let dx = -m; dx <= m; dx++)
      if (dx * dx + dy * dy <= r2) px(b, cx + dx, cy + dy, rgb);
}

function ellipse(b, cx, cy, rx, ry, rgb) {
  for (let y = Math.floor(cy - ry); y <= Math.ceil(cy + ry); y++)
    for (let x = Math.floor(cx - rx); x <= Math.ceil(cx + rx); x++) {
      const dx = (x - cx) / rx, dy = (y - cy) / ry;
      if (dx * dx + dy * dy <= 1) px(b, x, y, rgb);
    }
}

function line(b, x0, y0, x1, y1, rgb, rr = 0) {
  const steps = Math.max(1, Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) * 3));
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    disc(b, x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, rr, rgb);
  }
}

// Light 1px halo around the bird silhouette so it stays visible on dark tray
// panels while still reading fine on light panels (transparent background).
function addOutline(b, rgb = PAL.H) {
  const src = Buffer.from(b);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const i = (y * N + x) * 4;
      if (src[i + 3] !== 0) continue;
      let near = false;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || nx >= N || ny < 0 || ny >= N) continue;
        if (src[(ny * N + nx) * 4 + 3] !== 0) { near = true; break; }
      }
      if (near) px(b, x, y, rgb);
    }
  }
  return b;
}

// ---- poses ---------------------------------------------------------------
// Body is shared: side view facing right, standing on the "floor" (y≈29.5).
function drawBody(b, { wing = true } = {}) {
  line(b, 7, 16, 2, 12, PAL.K, 1.2);            // tail, angled up-back
  ellipse(b, 14, 19, 8, 5.5, PAL.K);            // body (black above)
  ellipse(b, 14.5, 21.5, 6, 3, PAL.W);          // white belly
  if (wing) ellipse(b, 13, 17.5, 4, 2.2, PAL.G); // wing accent
  line(b, 12, 24, 12, 29, PAL.L, 0.6);          // legs
  line(b, 10.5, 29.5, 13.5, 29.5, PAL.L, 0.6);  // feet
  line(b, 17, 24, 17, 29, PAL.L, 0.6);
  line(b, 15.5, 29.5, 18.5, 29.5, PAL.L, 0.6);
}

// IDLE: standing, head lowered, bill pointing down at the floor.
function frameIdle() {
  const b = newBuf();
  drawBody(b);
  ellipse(b, 21, 16.5, 3.5, 3.2, PAL.K);        // head, lowered at front
  px(b, 22, 15, PAL.W); px(b, 23, 15, PAL.W);   // eye
  line(b, 23.5, 18, 27.7, 25.9, PAL.O, 1.0);    // long bill down toward floor
  return b;
}

// Shared "head up" geometry for the alert poses.
function headUp(b) {
  line(b, 21, 11.8, 19.5, 15.8, PAL.K, 1.5);    // neck
  ellipse(b, 22, 9, 3.4, 3.2, PAL.K);           // head, raised
  px(b, 23, 8, PAL.W); px(b, 24, 8, PAL.W);     // eye
}

// LISTENING: head up, bill horizontal — looking up horizontally.
function frameListening() {
  const b = newBuf();
  drawBody(b); headUp(b);
  line(b, 25, 9, 30.6, 9, PAL.O, 1.0);
  return addOutline(b);
}

// THINKING: head up, closed bill tilted slightly down (pondering).
function frameThinking() {
  const b = newBuf();
  drawBody(b); headUp(b);
  line(b, 25, 9.6, 30.5, 11.5, PAL.O, 1.0);
  return addOutline(b);
}

// THINKING (open mouth): beak open — alternated with frameThinking while processing.
function frameThinkingOpen() {
  const b = newBuf();
  drawBody(b); headUp(b);
  line(b, 25, 8.9, 30.4, 8.1, PAL.O, 0.9);      // upper mandible
  line(b, 25, 10.3, 30.2, 12.2, PAL.O, 0.9);    // lower mandible
  return addOutline(b);
}

// NEW SESSION (wings up): old-style bird with raised wings, alert head.
function frameNewSessionUp() {
  const b = newBuf();
  drawBody(b, { wing: false });
  // raised wing sweeping up from the shoulder
  ellipse(b, 8.2, 8.2, 2.6, 4.0, PAL.K);
  line(b, 12.6, 16, 8.6, 7.6, PAL.K, 1.3);
  line(b, 11.4, 15.2, 8.8, 8.8, PAL.G, 0.6);
  headUp(b);
  line(b, 25, 9, 30.6, 9, PAL.O, 1.0);
  return addOutline(b);
}

// NEW SESSION (wings down): old-style bird with wings swept back/down.
function frameNewSessionDown() {
  const b = newBuf();
  drawBody(b, { wing: false });
  // wing extended down-back behind the body
  line(b, 12.6, 18.4, 3.2, 21.2, PAL.K, 1.7);
  line(b, 11.2, 18.8, 4.8, 20.6, PAL.G, 0.7);
  headUp(b);
  line(b, 25, 9.3, 30.5, 9.8, PAL.O, 1.0);
  return addOutline(b);
}

// ---- PNG encoder (RGBA, 8-bit, no interlace) ------------------------------
const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(8 + data.length + 4);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function encodePNG(art) {
  const W = N * SCALE;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(W, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // color type RGBA
  const raw = Buffer.alloc(W * (W * 4 + 1));
  for (let y = 0; y < W; y++) {
    const row = y * (W * 4 + 1);
    raw[row] = 0; // filter: none
    for (let x = 0; x < W; x++) {
      const src = (((y / SCALE) | 0) * N + ((x / SCALE) | 0)) * 4;
      art.copy(raw, row + 1 + x * 4, src, src + 4);
    }
  }
  return Buffer.concat([
    SIG,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---- main ------------------------------------------------------------------
const frames = {
  idle: addOutline(frameIdle()),
  listening: frameListening(),
  thinking: frameThinking(),
  'thinking-open': frameThinkingOpen(),
  'new-session-1': frameNewSessionUp(),
  'new-session-2': frameNewSessionDown(),
};

if (process.argv.includes('--ascii')) {
  const CH = { '.': '·', K: 'K', W: 'W', O: 'O', L: 'L', G: 'g' };
  for (const [name, art] of Object.entries(frames)) {
    console.log(`\n== ${name} ==`);
    for (let y = 0; y < N; y++) {
      let row = '';
      for (let x = 0; x < N; x++) {
        const i = (y * N + x) * 4;
        row += art[i + 3] === 0 ? '·'
          : art[i] === PAL.K[0] ? 'K'
          : art[i] === PAL.W[0] ? 'W'
          : art[i] === PAL.O[0] ? 'O'
          : art[i] === PAL.L[0] ? 'L'
          : art[i] === PAL.G[0] ? 'g'
          : '?';
      }
      console.log(row);
    }
  }
} else {
  mkdirSync(OUT, { recursive: true });
  for (const [name, art] of Object.entries(frames)) {
    const png = encodePNG(art);
    writeFileSync(join(OUT, `${name}.png`), png);
    console.log(`wrote assets/bird/${name}.png (${png.length} bytes)`);
  }
  // Optional dev preview: composite frames over dark and light panel colours.
  const pi = process.argv.indexOf('--preview');
  if (pi !== -1) {
    const dir = process.argv[pi + 1] || '/tmp/opencode/bird-preview';
    mkdirSync(dir, { recursive: true });
    const bgs = { dark: [0x2e, 0x34, 0x36], light: [0xf6, 0xf5, 0xf4] };
    for (const [name, art] of Object.entries(frames)) {
      for (const [bgName, bg] of Object.entries(bgs)) {
        const comp = newBuf();
        for (let i = 0; i < N * N; i++) {
          comp[i * 4] = bg[0]; comp[i * 4 + 1] = bg[1];
          comp[i * 4 + 2] = bg[2]; comp[i * 4 + 3] = 255;
        }
        for (let i = 0; i < comp.length; i += 4) {
          if (art[i + 3] === 0) continue;
          art.copy(comp, i, i, i + 4);
        }
        writeFileSync(join(dir, `${name}-${bgName}.png`), encodePNG(comp));
      }
    }
    console.log(`wrote previews to ${dir}`);
  }
}
