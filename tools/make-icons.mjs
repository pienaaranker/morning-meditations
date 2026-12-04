// Renders the app icons (a sun on the horizon with soft ripples) as PNGs.
// No dependencies: a tiny supersampled rasteriser + PNG encoder.
// Usage: node tools/make-icons.mjs
import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const BG = [243, 231, 216];
const SUN = [214, 134, 96];
const RIPPLE = [226, 170, 140];

// Shapes are defined on a 512 grid and kept inside the maskable safe zone.
const HORIZON = 278;
const sun = { cx: 256, cy: 260, r: 112 };
const ripples = [
  { y: 306, h: 14, x0: 172, x1: 340 },
  { y: 336, h: 12, x0: 204, x1: 308 },
  { y: 362, h: 10, x0: 234, x1: 278 },
];

function inCapsule(x, y, { y: cy, h, x0, x1 }) {
  const r = h / 2;
  if (Math.abs(y - cy) > r) return false;
  if (x >= x0 + r && x <= x1 - r) return true;
  const ex = x < x0 + r ? x0 + r : x1 - r;
  return (x - ex) ** 2 + (y - cy) ** 2 <= r * r;
}

function colorAt(x, y) {
  if (y < HORIZON && (x - sun.cx) ** 2 + (y - sun.cy) ** 2 <= sun.r ** 2) return SUN;
  if (ripples.some((rp) => inCapsule(x, y, rp))) return RIPPLE;
  return BG;
}

function render(size) {
  const ss = 4;
  const scale = 512 / size;
  const px = Buffer.alloc(size * size * 3);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const c = colorAt((x + (sx + 0.5) / ss) * scale, (y + (sy + 0.5) / ss) * scale);
          r += c[0]; g += c[1]; b += c[2];
        }
      }
      const n = ss * ss, i = (y * size + x) * 3;
      px[i] = Math.round(r / n); px[i + 1] = Math.round(g / n); px[i + 2] = Math.round(b / n);
    }
  }
  return encodePng(size, size, px);
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function encodePng(w, h, rgb) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) rgb.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const out = new URL('../icons/', import.meta.url);
for (const [name, size] of [['icon-192.png', 192], ['icon-512.png', 512], ['apple-touch-icon.png', 180]]) {
  writeFileSync(new URL(name, out), render(size));
  console.log('wrote', name);
}
