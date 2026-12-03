/**
 * Mengenali gambar dari ISI berkas (bukan MIME atau nama dari klien) dan membaca ukurannya tanpa dependensi.
 * Hanya JPEG, PNG, dan WebP. Mengembalikan null untuk berkas lain atau rusak. Fungsi murni (diuji unit).
 */
export interface SniffedImage {
  mime: 'image/jpeg' | 'image/png' | 'image/webp';
  ext: 'jpg' | 'png' | 'webp';
  width: number;
  height: number;
}

/** Batas sisi gambar yang diterima (piksel); di atas ini kemungkinan berkas rusak atau bom dekompresi. */
export const MAX_SIDE = 12_000;

const ok = (
  mime: SniffedImage['mime'],
  ext: SniffedImage['ext'],
  width: number,
  height: number,
): SniffedImage | null =>
  width > 0 && height > 0 && width <= MAX_SIDE && height <= MAX_SIDE
    ? { mime, ext, width, height }
    : null;

function png(b: Buffer): SniffedImage | null {
  if (b.length < 24) return null;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (!sig.every((v, i) => b[i] === v)) return null;
  if (b.subarray(12, 16).toString('latin1') !== 'IHDR') return null;
  return ok('image/png', 'png', b.readUInt32BE(16), b.readUInt32BE(20));
}

const SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function jpeg(b: Buffer): SniffedImage | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return null;
    let marker = b[i + 1]!;
    // Byte pengisi 0xFF boleh berulang sebelum penanda.
    while (marker === 0xff && i + 2 < b.length) {
      i += 1;
      marker = b[i + 1]!;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null; // akhir gambar atau data sebelum ukuran ditemukan
    if (i + 4 > b.length) return null;
    const len = b.readUInt16BE(i + 2);
    if (len < 2) return null;
    if (SOF.has(marker)) {
      if (i + 9 > b.length) return null;
      return ok('image/jpeg', 'jpg', b.readUInt16BE(i + 7), b.readUInt16BE(i + 5));
    }
    i += 2 + len;
  }
  return null;
}

function webp(b: Buffer): SniffedImage | null {
  if (b.length < 30) return null;
  if (b.subarray(0, 4).toString('latin1') !== 'RIFF') return null;
  if (b.subarray(8, 12).toString('latin1') !== 'WEBP') return null;
  const chunk = b.subarray(12, 16).toString('latin1');
  if (chunk === 'VP8 ') {
    // Bingkai kunci: 3 byte tag, lalu kode awal 9d 01 2a, lalu lebar dan tinggi 14 bit.
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return ok('image/webp', 'webp', b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff);
  }
  if (chunk === 'VP8L') {
    if (b[20] !== 0x2f) return null;
    const bits = b.readUInt32LE(21);
    return ok('image/webp', 'webp', (bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  }
  if (chunk === 'VP8X') {
    return ok('image/webp', 'webp', b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1);
  }
  return null;
}

export function sniffImage(data: Buffer): SniffedImage | null {
  return png(data) ?? jpeg(data) ?? webp(data);
}
