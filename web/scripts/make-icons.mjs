// Renders the app icons (a cricket ball on navy) as PNGs with no dependencies: a tiny
// rasteriser with 4x4 supersampling, encoded with node:zlib. Run: node scripts/make-icons.mjs
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const c = Buffer.alloc(4);
  c.writeUInt32BE(crc(td));
  return Buffer.concat([len, td, c]);
};

function render(size, { maskable }) {
  const bg = [11, 18, 32], ball = [225, 29, 72], seam = [255, 255, 255];
  const r = size * (maskable ? 0.3 : 0.38), cx = size / 2, cy = size / 2, corner = maskable ? 0 : size * 0.2;
  const px = Buffer.alloc(size * (size * 4 + 1));
  const S = 4;
  for (let y = 0; y < size; y++) {
    px[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      let acc = [0, 0, 0, 0];
      for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
        const X = x + (sx + 0.5) / S, Y = y + (sy + 0.5) / S;
        // rounded-square background
        const qx = Math.max(Math.abs(X - cx) - (size / 2 - corner), 0), qy = Math.max(Math.abs(Y - cy) - (size / 2 - corner), 0);
        if (Math.hypot(qx, qy) > corner && corner > 0) continue;
        let col = bg;
        const d = Math.hypot(X - cx, Y - cy);
        if (d <= r) {
          col = ball;
          // two curved seams with stitches
          const t = (Y - cy) / r;
          const bow = r * 0.32 * (1 - t * t);
          for (const side of [-1, 1]) {
            const sxPos = cx + side * (r * 0.48 - bow);
            const dist = Math.abs(X - sxPos);
            if (dist < r * 0.035) col = seam;
            else if (dist < r * 0.11 && Math.floor((Y - cy + r) / (r * 0.12)) % 2 === 0 && dist > r * 0.065) col = seam;
          }
        }
        acc = [acc[0] + col[0], acc[1] + col[1], acc[2] + col[2], acc[3] + 255];
      }
      const o = y * (size * 4 + 1) + 1 + x * 4, n = S * S;
      const a = acc[3] / n;
      px[o] = a ? acc[0] / (acc[3] / 255) : 0;
      px[o + 1] = a ? acc[1] / (acc[3] / 255) : 0;
      px[o + 2] = a ? acc[2] / (acc[3] / 255) : 0;
      px[o + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(px, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

writeFileSync('public/icons/icon-192.png', render(192, { maskable: false }));
writeFileSync('public/icons/icon-512.png', render(512, { maskable: false }));
writeFileSync('public/icons/icon-maskable-512.png', render(512, { maskable: true }));
console.log('icons written');
