// Génère un logo placeholder 1024x1024 PNG (carré noir bords arrondis avec "G" blanc).
// Utilise uniquement les modules Node natifs (zlib) — pas de dépendance externe.
import { createWriteStream } from "node:fs";
import { deflateSync } from "node:zlib";
import { Buffer } from "node:buffer";

const SIZE = 1024;
const RADIUS = 220;
const BG = [17, 17, 17, 255];           // #111111
const FG = [255, 255, 255, 255];        // blanc

// Glyphes vectorisés très simples — on dessine la lettre "G" géométrique
// à partir d'un anneau (couronne circulaire) avec une encoche à droite + barre horizontale.
function drawPixel(buf, x, y, color) {
  if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return;
  const idx = (y * SIZE + x) * 4;
  buf[idx]     = color[0];
  buf[idx + 1] = color[1];
  buf[idx + 2] = color[2];
  buf[idx + 3] = color[3];
}

function inRoundedSquare(x, y, size, radius) {
  if (x >= radius && x <= size - 1 - radius) return y >= 0 && y <= size - 1;
  if (y >= radius && y <= size - 1 - radius) return x >= 0 && x <= size - 1;
  // coins
  for (const [cx, cy] of [
    [radius, radius],
    [size - 1 - radius, radius],
    [radius, size - 1 - radius],
    [size - 1 - radius, size - 1 - radius],
  ]) {
    if (
      (x < radius && y < radius && cx === radius && cy === radius) ||
      (x > size - 1 - radius && y < radius && cx === size - 1 - radius && cy === radius) ||
      (x < radius && y > size - 1 - radius && cx === radius && cy === size - 1 - radius) ||
      (x > size - 1 - radius && y > size - 1 - radius && cx === size - 1 - radius && cy === size - 1 - radius)
    ) {
      const dx = x - cx;
      const dy = y - cy;
      return dx * dx + dy * dy <= radius * radius;
    }
  }
  return true;
}

// Forme du "G" : couronne circulaire centrée + ouverture à droite + barre horizontale
function inG(x, y) {
  const cx = SIZE / 2;
  const cy = SIZE / 2;
  const outer = 280;
  const inner = 200;
  const dx = x - cx;
  const dy = y - cy;
  const d2 = dx * dx + dy * dy;
  const inRing = d2 <= outer * outer && d2 >= inner * inner;

  // ouverture à droite (secteur ~ -25° à +25°)
  if (inRing) {
    const angle = Math.atan2(dy, dx); // -PI..PI
    const opening = Math.PI / 7; // ~25°
    if (Math.abs(angle) < opening) return false;
  } else if (d2 < inner * inner) {
    // barre horizontale interne droite (du centre vers la droite, en milieu vertical)
    const barH = 60;
    const barXStart = 20;
    const barXEnd = inner + 5;
    if (dx >= barXStart && dx <= barXEnd && Math.abs(dy) <= barH) return true;
    return false;
  } else {
    return false;
  }
  return true;
}

const pixels = Buffer.alloc(SIZE * SIZE * 4, 0);

// Fond transparent par défaut, on dessine le carré arrondi noir + le G blanc dedans
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    const inSquare = inRoundedSquare(x, y, SIZE, RADIUS);
    if (!inSquare) continue;
    if (inG(x, y)) drawPixel(pixels, x, y, FG);
    else drawPixel(pixels, x, y, BG);
  }
}

// Encode en PNG (RGBA 8-bit non-interlacé)
function crc32(buf) {
  let c;
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8;       // bit depth
ihdr[9] = 6;       // color type RGBA
ihdr[10] = 0;      // compression
ihdr[11] = 0;      // filter
ihdr[12] = 0;      // interlace

// Filter byte 0 (None) at the start of each scanline
const stride = SIZE * 4;
const raw = Buffer.alloc((stride + 1) * SIZE);
for (let y = 0; y < SIZE; y++) {
  raw[y * (stride + 1)] = 0;
  pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
}
const idat = deflateSync(raw, { level: 9 });

const png = Buffer.concat([
  SIGNATURE,
  chunk("IHDR", ihdr),
  chunk("IDAT", idat),
  chunk("IEND", Buffer.alloc(0)),
]);

const outPath = process.argv[2] || "logo.png";
const stream = createWriteStream(outPath);
stream.write(png);
stream.end();
stream.on("close", () => console.log(`✓ wrote ${outPath} (${png.length} bytes, ${SIZE}×${SIZE})`));
