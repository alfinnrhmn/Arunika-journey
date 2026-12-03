import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { sniffImage } from '../../src/features/media/image';
import { makeThumbnail, THUMB_WIDTH, thumbKeyFor } from '../../src/features/media/thumb';

const photo = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: '#b77a6c' } })
    .jpeg()
    .toBuffer();

describe('thumbnail', () => {
  it('foto besar dikecilkan ke lebar THUMB_WIDTH, WebP, rasio terjaga', async () => {
    const t = await makeThumbnail(await photo(1600, 900));
    expect(t).not.toBeNull();
    expect(t!.width).toBe(THUMB_WIDTH);
    expect(t!.height).toBe(270);
    expect(sniffImage(t!.data)).toMatchObject({
      mime: 'image/webp',
      width: THUMB_WIDTH,
      height: 270,
    });
  });

  it('foto kecil tidak diperbesar', async () => {
    const t = await makeThumbnail(await photo(300, 200));
    expect(t).toMatchObject({ width: 300, height: 200 });
  });

  it('berkas rusak menghasilkan null, tidak melempar', async () => {
    expect(await makeThumbnail(Buffer.from('bukan gambar'))).toBeNull();
  });

  it('kunci thumbnail: unggahan di samping aslinya, foto bawaan di media/thumb', () => {
    expect(thumbKeyFor('media/2026/01a2-x.png')).toBe('media/2026/01a2-x-480.webp');
    expect(thumbKeyFor('foto/kawah-ijen.webp')).toBe('media/thumb/foto-kawah-ijen-480.webp');
  });
});
