/**
 * Icon generator.
 *
 * Chrome refuses to load an extension whose manifest points at icon files that
 * do not exist, and MV3 does not accept SVG for action icons. This script
 * rasterizes the TermsGuard shield and writes real PNGs with a minimal
 * encoder built on Node's zlib, so no image dependency is needed.
 *
 * Run: node tools/generate-icons.js
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const OUT_DIR = path.join(__dirname, '..', 'extension', 'icons');
const SIZES = [16, 32, 48, 128];
/** Sub-pixel samples per axis. 4x4 is enough for clean edges at 128px. */
const SUPERSAMPLE = 4;

// --- Minimal PNG encoder (RGBA, 8-bit, non-interlaced) -------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

function encodePng(width, height, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // colour type: RGBA
  header[10] = 0; // deflate
  header[11] = 0; // adaptive filtering
  header[12] = 0; // no interlace

  // Each scanline is prefixed with filter type 0 (None).
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// --- Vector artwork ------------------------------------------------------

/**
 * Coverage of the shield silhouette at a point.
 *
 * All geometry is expressed in canvas space: x in [-0.5, 0.5], y in [0, 1].
 * The shield spans TOP to BOTTOM with a flat shoulder, then tapers to a point.
 */
function shieldCoverage(x, y) {
  const HALF_WIDTH = 0.34;
  const TOP = 0.08;
  const SHOULDER = 0.50;
  const BOTTOM = 0.92;
  const CORNER = 0.09;

  if (y < TOP || y > BOTTOM) return 0;

  let halfWidth = HALF_WIDTH;
  if (y > SHOULDER) {
    const t = (y - SHOULDER) / (BOTTOM - SHOULDER);
    halfWidth = HALF_WIDTH * Math.sqrt(Math.max(0, 1 - t * t));
  }
  if (Math.abs(x) > halfWidth) return 0;

  // Round the two top corners.
  if (y < TOP + CORNER) {
    const dx = Math.abs(x) - (HALF_WIDTH - CORNER);
    const dy = y - (TOP + CORNER);
    if (dx > 0 && dy < 0 && Math.hypot(dx, dy) > CORNER) return 0;
  }
  return 1;
}

/** Coverage of a thick line segment, used to draw the check mark. */
function segmentCoverage(px, py, ax, ay, bx, by, halfWidth) {
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSq = dx * dx + dy * dy;
  if (lengthSq === 0) return 0;
  let t = ((px - ax) * dx + (py - ay) * dy) / lengthSq;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return Math.hypot(px - cx, py - cy) <= halfWidth ? 1 : 0;
}

function checkCoverage(x, y) {
  const w = 0.055;
  return Math.max(
    segmentCoverage(x, y, -0.16, 0.50, -0.04, 0.62, w),
    segmentCoverage(x, y, -0.04, 0.62, 0.17, 0.36, w),
  );
}

/** Blue gradient, matching the popup accent colour. */
function shieldColour(y) {
  const top = [37, 99, 235];
  const bottom = [59, 130, 246];
  const t = Math.max(0, Math.min(1, (y - 0.08) / 0.84));
  return [
    Math.round(top[0] + (bottom[0] - top[0]) * t),
    Math.round(top[1] + (bottom[1] - top[1]) * t),
    Math.round(top[2] + (bottom[2] - top[2]) * t),
  ];
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const step = 1 / SUPERSAMPLE;
  const samples = SUPERSAMPLE * SUPERSAMPLE;

  for (let py = 0; py < size; py += 1) {
    const v = (py + 0.5) / size;
    for (let px = 0; px < size; px += 1) {
      let shieldHits = 0;
      let checkHits = 0;

      for (let sy = 0; sy < SUPERSAMPLE; sy += 1) {
        const vSample = (py + (sy + 0.5) * step) / size;
        for (let sx = 0; sx < SUPERSAMPLE; sx += 1) {
          const u = (px + (sx + 0.5) * step) / size;
          // Normalized space: x in [-0.5, 0.5], y in [0, 1].
          const x = u - 0.5;
          if (shieldCoverage(x, vSample)) {
            shieldHits += 1;
            if (checkCoverage(x, vSample)) checkHits += 1;
          }
        }
      }

      const alpha = shieldHits / samples;
      const index = (py * size + px) * 4;
      if (alpha === 0) {
        rgba[index] = 0; rgba[index + 1] = 0; rgba[index + 2] = 0; rgba[index + 3] = 0;
        continue;
      }

      const [r, g, b] = shieldColour(v);
      const check = checkHits / samples;
      // Composite the white mark over the shield, then the shield over nothing.
      rgba[index] = Math.round(r + (255 - r) * check);
      rgba[index + 1] = Math.round(g + (255 - g) * check);
      rgba[index + 2] = Math.round(b + (255 - b) * check);
      rgba[index + 3] = Math.round(alpha * 255);
    }
  }

  return encodePng(size, size, rgba);
}

if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });
for (const size of SIZES) {
  const file = path.join(OUT_DIR, `icon-${size}.png`);
  fs.writeFileSync(file, renderIcon(size));
  console.log(`  wrote icon-${size}.png`);
}
console.log('Icons generated.');
