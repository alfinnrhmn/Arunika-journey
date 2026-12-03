import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { sniffImage } from '../../src/features/media/image';
import {
  LARGE_WIDTH,
  makeLarge,
  makeThumbnail,
  needsLarge,
  photoRef,
  THUMB_WIDTH,
  thumbKeyFor,
} from '../../src/features/media/thumb';
import { photoImg } from '../../src/lib/photo';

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

describe('versi besar dan atribut <img> publik', () => {
  it('needsLarge: hanya foto lebar atau berat', () => {
    expect(needsLarge(1264, 140 * 1024)).toBe(false);
    expect(needsLarge(2400, 300 * 1024)).toBe(true);
    expect(needsLarge(null, 900 * 1024)).toBe(true);
  });

  it('makeLarge mengecilkan ke 1600 px', async () => {
    const t = await makeLarge(await photo(3200, 1800));
    expect(t).toMatchObject({ width: LARGE_WIDTH, height: 900 });
  });

  it('photoRef memakai versi besar bila ada, rasio terjaga', () => {
    const variants = {
      thumb: { key: 'media/a-480.webp', width: 480 },
      large: { key: 'media/a-1600.webp', width: 1600 },
    };
    expect(photoRef({ key: 'media/a.jpg', width: 4000, height: 3000, variants })).toEqual({
      key: 'media/a-1600.webp',
      width: 1600,
      height: 1200,
      thumb: 'media/a-480.webp',
    });
    expect(photoRef({ key: 'foto/x.webp', width: null, height: null, variants: null })).toEqual({
      key: 'foto/x.webp',
      width: null,
      height: null,
      thumb: null,
    });
  });

  it('photoImg: srcset dengan versi kecil; tanpa versi kecil hanya src', () => {
    const img = photoImg(
      {
        key: 'foto/kawah-ijen.webp',
        width: null,
        height: null,
        thumb: 'media/thumb/foto-kawah-ijen-480.webp',
      },
      '50vw',
    );
    expect(img).toEqual({
      src: '/foto/kawah-ijen.webp',
      srcset: '/media/thumb/foto-kawah-ijen-480.webp 480w, /foto/kawah-ijen.webp 1376w',
      sizes: '50vw',
      width: 1376,
      height: 768,
    });
    expect(
      photoImg({ key: 'foto/kawah-ijen.webp', width: null, height: null, thumb: null }, '50vw'),
    ).toMatchObject({
      srcset: undefined,
      sizes: undefined,
    });
  });
});
