import { describe, expect, it } from 'vitest';
import { MAX_SIDE, sniffImage } from '../../src/features/media/image';

const pngOf = (w: number, h: number) => {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
};

/** JPEG: SOI, segmen APP0 (16 byte), lalu SOF0 dengan tinggi dan lebar. */
const jpegOf = (w: number, h: number, sof = 0xc0) => {
  const app0 = Buffer.alloc(18);
  app0[0] = 0xff;
  app0[1] = 0xe0;
  app0.writeUInt16BE(16, 2);
  const sofSeg = Buffer.alloc(19);
  sofSeg[0] = 0xff;
  sofSeg[1] = sof;
  sofSeg.writeUInt16BE(17, 2);
  sofSeg[4] = 8;
  sofSeg.writeUInt16BE(h, 5);
  sofSeg.writeUInt16BE(w, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, Buffer.from([0xff]), sofSeg]);
};

const riff = (chunk: string, body: Buffer) => {
  const head = Buffer.alloc(20);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(12 + body.length, 4);
  head.write('WEBP', 8, 'latin1');
  head.write(chunk, 12, 'latin1');
  head.writeUInt32LE(body.length, 16);
  return Buffer.concat([head, body]);
};
const vp8 = (w: number, h: number) => {
  const body = Buffer.alloc(20);
  body[3] = 0x9d;
  body[4] = 0x01;
  body[5] = 0x2a;
  body.writeUInt16LE(w, 6);
  body.writeUInt16LE(h, 8);
  return riff('VP8 ', body);
};
const vp8l = (w: number, h: number) => {
  const body = Buffer.alloc(20);
  body[0] = 0x2f;
  body.writeUInt32LE(((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14), 1);
  return riff('VP8L', body);
};
const vp8x = (w: number, h: number) => {
  const body = Buffer.alloc(20);
  body.writeUIntLE(w - 1, 4, 3);
  body.writeUIntLE(h - 1, 7, 3);
  return riff('VP8X', body);
};

describe('sniffImage', () => {
  it('PNG', () => {
    expect(sniffImage(pngOf(1600, 900))).toEqual({
      mime: 'image/png',
      ext: 'png',
      width: 1600,
      height: 900,
    });
  });
  it('JPEG baseline dan progresif, melewati segmen lain dan byte pengisi', () => {
    expect(sniffImage(jpegOf(2048, 1365))).toMatchObject({
      mime: 'image/jpeg',
      width: 2048,
      height: 1365,
    });
    expect(sniffImage(jpegOf(800, 600, 0xc2))).toMatchObject({ width: 800, height: 600 });
  });
  it('WebP VP8, VP8L, VP8X', () => {
    expect(sniffImage(vp8(1200, 800))).toMatchObject({
      mime: 'image/webp',
      ext: 'webp',
      width: 1200,
      height: 800,
    });
    expect(sniffImage(vp8l(640, 480))).toMatchObject({ width: 640, height: 480 });
    expect(sniffImage(vp8x(4000, 3000))).toMatchObject({ width: 4000, height: 3000 });
  });
  it('menolak berkas lain, terpotong, nol, atau terlalu besar', () => {
    expect(sniffImage(Buffer.from('%PDF-1.7 bukan gambar'))).toBeNull();
    expect(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(sniffImage(Buffer.alloc(0))).toBeNull();
    expect(sniffImage(pngOf(1600, 900).subarray(0, 20))).toBeNull();
    expect(sniffImage(jpegOf(800, 600).subarray(0, 25))).toBeNull();
    expect(sniffImage(pngOf(0, 900))).toBeNull();
    expect(sniffImage(pngOf(MAX_SIDE + 1, 10))).toBeNull();
  });
});
