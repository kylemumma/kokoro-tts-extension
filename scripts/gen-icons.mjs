// Generates placeholder icons (purple rounded square with a play triangle)
// as PNGs with no image-library dependency — raw PNG chunks + node:zlib.
import { deflateSync } from "node:zlib";
import fs from "node:fs";
import path from "node:path";

const CRC_TABLE = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function makeIcon(size) {
  const bg = [124, 92, 255, 255]; // #7c5cff
  const fg = [255, 255, 255, 255];
  const none = [0, 0, 0, 0];
  const radius = size * 0.22;

  // Scanlines: one filter byte (0 = none) followed by RGBA pixels.
  const raw = Buffer.alloc(size * (1 + size * 4));
  for (let y = 0; y < size; y++) {
    raw[y * (1 + size * 4)] = 0;
    for (let x = 0; x < size; x++) {
      const nx = (x + 0.5) / size;
      const ny = (y + 0.5) / size;

      // Rounded-rect mask.
      const cx = Math.max(radius - x - 0.5, x + 0.5 - (size - radius), 0);
      const cy = Math.max(radius - y - 0.5, y + 0.5 - (size - radius), 0);
      const outside = cx * cx + cy * cy > radius * radius;

      // Play triangle pointing right.
      const inTriangle = nx > 0.38 && nx < 0.74 && Math.abs(ny - 0.5) < (0.74 - nx) * 0.72;

      const px = outside ? none : inTriangle ? fg : bg;
      px.forEach((v, i) => {
        raw[y * (1 + size * 4) + 1 + x * 4 + i] = v;
      });
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

export function generateIcons(outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  for (const size of [16, 32, 48, 128]) {
    fs.writeFileSync(path.join(outDir, `icon-${size}.png`), makeIcon(size));
  }
}
