// Renders the app icon (same design as icons/icon.svg) to PNG files.
// Pure Node, no dependencies:  node scripts/make-icons.mjs
import { writeFileSync, mkdirSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'icons');
mkdirSync(out, { recursive: true });

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#6366f1"/><stop offset="1" stop-color="#3730a3"/></linearGradient></defs>
  <rect width="512" height="512" rx="112" fill="url(#g)"/>
  <path d="M186 236v-46a70 70 0 0 1 140 0v46" fill="none" stroke="#fff" stroke-width="34" stroke-linecap="round"/>
  <rect x="142" y="226" width="228" height="176" rx="32" fill="#fff"/>
  <circle cx="256" cy="298" r="24" fill="#4338ca"/>
  <rect x="244" y="306" width="24" height="50" rx="12" fill="#4338ca"/>
</svg>
`;
writeFileSync(join(out, 'icon.svg'), SVG);

const C1 = [0x63, 0x66, 0xf1];
const C2 = [0x37, 0x30, 0xa3];
const HOLE = [0x43, 0x38, 0xca];

function inRoundRect(x, y, x0, y0, w, h, r) {
  if (x < x0 || y < y0 || x > x0 + w || y > y0 + h) return false;
  const cx = Math.min(Math.max(x, x0 + r), x0 + w - r);
  const cy = Math.min(Math.max(y, y0 + r), y0 + h - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

/** Colour at a point in 512-unit icon space, or null for transparent. */
function sample(x, y, fullBleed) {
  if (!fullBleed && !inRoundRect(x, y, 0, 0, 512, 512, 112)) return null;
  const k = Math.min(Math.max((x + y) / 1024, 0), 1);
  let col = C1.map((c, i) => c + (C2[i] - c) * k);
  const sh = 17;
  const d = Math.hypot(x - 256, y - 190);
  const shackle = (y <= 190 && Math.abs(d - 70) <= sh)
    || (y >= 190 && y <= 236 && (Math.abs(x - 186) <= sh || Math.abs(x - 326) <= sh));
  if (shackle || inRoundRect(x, y, 142, 226, 228, 176, 32)) col = [255, 255, 255];
  if (Math.hypot(x - 256, y - 298) <= 24 || inRoundRect(x, y, 244, 306, 24, 50, 12)) col = HOLE;
  return col;
}

function render(size, { fullBleed = false } = {}) {
  const SS = 4;
  const px = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let pxi = 0; pxi < size; pxi++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const x = ((pxi + (sx + 0.5) / SS) / size) * 512;
          const y = ((py + (sy + 0.5) / SS) / size) * 512;
          const c = sample(x, y, fullBleed);
          if (c) { r += c[0]; g += c[1]; b += c[2]; a++; }
        }
      }
      const o = (py * size + pxi) * 4;
      if (a) { px[o] = r / a; px[o + 1] = g / a; px[o + 2] = b / a; }
      px[o + 3] = Math.round((a / (SS * SS)) * 255);
    }
  }
  return png(size, size, px);
}

const CRC = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
function crc32(buf) {
  let c = -1;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(w, h, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

writeFileSync(join(out, 'icon-192.png'), render(192));
writeFileSync(join(out, 'icon-512.png'), render(512));
writeFileSync(join(out, 'icon-maskable-512.png'), render(512, { fullBleed: true }));
writeFileSync(join(out, 'apple-touch-icon.png'), render(180, { fullBleed: true }));
console.log('Icons written to', out);
