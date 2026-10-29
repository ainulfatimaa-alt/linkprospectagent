// Generates build/icon.png (512x512) and build/icon.ico (16-256 px) for the Windows installer.
// Dependency-free: draws a rounded square with an "LP" monogram and encodes PNG/ICO by hand.
// Usage: node scripts/generate-icon.mjs
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const BG = [31, 58, 95];
const ACCENT = [46, 160, 255];
const FG = [255, 255, 255];

// 5x7 glyphs, '#' = ink.
const GLYPHS = {
  L: ['#....', '#....', '#....', '#....', '#....', '#....', '#####'],
  P: ['####.', '#...#', '#...#', '####.', '#....', '#....', '#....']
};

function render(size) {
  const ss = 4; // supersampling for smooth edges
  const n = size * ss;
  const px = new Float32Array(size * size * 4);
  const radius = n * 0.2;
  const inRounded = (x, y) => {
    const cx = Math.min(Math.max(x, radius), n - radius);
    const cy = Math.min(Math.max(y, radius), n - radius);
    return (x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2;
  };
  const cell = n / 16; // glyph pixel size
  const text = ['L', 'P'];
  const textW = (5 * 2 + 1) * cell;
  const ox = (n - textW) / 2;
  const oy = (n - 7 * cell) / 2 - cell * 0.6;
  const ink = (x, y) => {
    for (let g = 0; g < text.length; g++) {
      const gx = Math.floor((x - ox - g * 6 * cell) / cell);
      const gy = Math.floor((y - oy) / cell);
      if (gx >= 0 && gx < 5 && gy >= 0 && gy < 7 && GLYPHS[text[g]][gy][gx] === '#') return true;
    }
    return false;
  };
  const bar = (x, y) => y > n * 0.74 && y < n * 0.79 && x > n * 0.3 && x < n * 0.7;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (!inRounded(x + 0.5, y + 0.5)) continue;
      const color = ink(x, y) ? FG : bar(x, y) ? ACCENT : BG;
      const i = (Math.floor(y / ss) * size + Math.floor(x / ss)) * 4;
      px[i] += color[0];
      px[i + 1] += color[1];
      px[i + 2] += color[2];
      px[i + 3] += 255;
    }
  }
  const out = Buffer.alloc(size * size * 4);
  const k = ss * ss;
  for (let i = 0; i < size * size; i++) {
    const a = px[i * 4 + 3] / k;
    out[i * 4 + 3] = Math.round(a);
    for (let c = 0; c < 3; c++) out[i * 4 + c] = a > 0 ? Math.round(px[i * 4 + c] / (px[i * 4 + 3] / 255)) : 0;
  }
  return out;
}

const CRC_TABLE = new Uint32Array(256).map((_, n) => {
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
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size) {
  const rgba = render(size);
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}
function ico(sizes) {
  const images = sizes.map((s) => png(s));
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);
  let offset = 6 + 16 * sizes.length;
  const entries = sizes.map((s, i) => {
    const e = Buffer.alloc(16);
    e[0] = s >= 256 ? 0 : s;
    e[1] = s >= 256 ? 0 : s;
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(images[i].length, 8);
    e.writeUInt32LE(offset, 12);
    offset += images[i].length;
    return e;
  });
  return Buffer.concat([header, ...entries, ...images]);
}

mkdirSync(join(root, 'build'), { recursive: true });
writeFileSync(join(root, 'build', 'icon.png'), png(512));
writeFileSync(join(root, 'build', 'icon.ico'), ico([16, 24, 32, 48, 64, 128, 256]));
console.log('build/icon.png and build/icon.ico written');
