// Размер снимка по первым байтам файла: JPEG (с поворотом EXIF), PNG, WebP, GIF.
// Нужен, чтобы клиент знал форму плитки ещё до загрузки фото и не запрашивал для этого кусок файла.
function imageSize(b) {
  if (!Buffer.isBuffer(b)) return null;
  const n = b.length;
  const r16 = (at, little) => little ? b[at] | (b[at + 1] << 8) : (b[at] << 8) | b[at + 1];
  const r32 = (at, little) => little ? b.readUInt32LE(at) : b.readUInt32BE(at);
  let size = null;
  if (n > 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) size = { width: r32(16), height: r32(20) };
  else if (n > 10 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) size = { width: r16(6, true), height: r16(8, true) };
  else if (n > 30 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") {
    const kind = b.toString("ascii", 12, 16);
    if (kind === "VP8X") size = { width: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), height: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) };
    else if (kind === "VP8L") size = { width: 1 + (((b[22] & 0x3f) << 8) | b[21]), height: 1 + (((b[24] & 0x0f) << 10) | (b[23] << 2) | ((b[22] & 0xc0) >> 6)) };
    else if (kind === "VP8 ") size = { width: (b[26] | (b[27] << 8)) & 0x3fff, height: (b[28] | (b[29] << 8)) & 0x3fff };
  } else if (n >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2, orient = 1;
    while (i + 9 < n) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1];
      if (m === 0xff) { i++; continue; }
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      const len = (b[i + 2] << 8) | b[i + 3];
      if (m === 0xe1 && len >= 14 && b.toString("ascii", i + 4, i + 8) === "Exif") {
        const o = i + 10, le = b[o] === 0x49;
        if (o + 12 < n) {
          const ifd = o + r32(o + 4, le);
          if (ifd + 2 < n) {
            const cnt = r16(ifd, le);
            for (let k = 0; k < cnt && ifd + 2 + 12 * k + 10 < n; k++) {
              const e = ifd + 2 + 12 * k;
              if (r16(e, le) === 0x0112) { orient = r16(e + 8, le); break; }
            }
          }
        }
      }
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        const h = (b[i + 5] << 8) | b[i + 6], w = (b[i + 7] << 8) | b[i + 8];
        size = orient >= 5 && orient <= 8 ? { width: h, height: w } : { width: w, height: h };
        break;
      }
      i += 2 + len;
    }
  }
  if (!size || !(size.width > 0) || !(size.height > 0) || size.width > 20000 || size.height > 20000) return null;
  return size;
}
module.exports = { imageSize };
