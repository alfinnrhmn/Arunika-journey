/**
 * Versi foto yang lebih ringan, dibuat dengan sharp (dimuat dinamis):
 *  - `thumb`: WebP lebar `THUMB_WIDTH` px, untuk daftar dashboard, kartu paket, dan ringkasan kecil.
 *  - `large`: WebP lebar `LARGE_WIDTH` px, hanya untuk foto yang lebar atau berat (`needsLarge`); halaman publik
 *    memakainya sebagai pengganti foto asli (hero, kartu di layar padat piksel).
 * Orientasi EXIF diterapkan, metadata dibuang, foto tidak diperbesar. Bila sharp tidak tersedia di host, fungsi
 * mengembalikan null dan pemanggil memakai foto asli. Tidak pernah melempar.
 */
export const THUMB_WIDTH = 480;
export const LARGE_WIDTH = 1600;
/** Foto di atas ukuran ini mendapat versi `large` walau lebarnya tidak melebihi LARGE_WIDTH. */
export const LARGE_MIN_BYTES = 600 * 1024;

export const needsLarge = (width: number | null, size: number) =>
  (width ?? 0) > LARGE_WIDTH || size > LARGE_MIN_BYTES;

type Sharp = (typeof import('sharp'))['default'];
let loaded: Promise<Sharp | null> | null = null;

function loadSharp(): Promise<Sharp | null> {
  loaded ??= import('sharp')
    .then((m) => m.default)
    .catch((e: unknown) => {
      console.error(
        '[media] sharp tidak tersedia, versi kecil dilewati:',
        e instanceof Error ? e.message : e,
      );
      return null;
    });
  return loaded;
}

export interface Thumbnail {
  data: Buffer;
  width: number;
  height: number;
}

export async function makeVariant(
  input: Buffer,
  width: number,
  quality: number,
): Promise<Thumbnail | null> {
  const sharp = await loadSharp();
  if (!sharp) return null;
  try {
    const { data, info } = await sharp(input, { failOn: 'error' })
      .rotate()
      .resize({ width, withoutEnlargement: true })
      .webp({ quality })
      .toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height };
  } catch (e) {
    console.error('[media] versi foto gagal dibuat:', e instanceof Error ? e.message : e);
    return null;
  }
}

export const makeThumbnail = (input: Buffer) => makeVariant(input, THUMB_WIDTH, 72);
export const makeLarge = (input: Buffer) => makeVariant(input, LARGE_WIDTH, 80);

/** Kunci versi foto di wadah media (`media/2026/x.png` → `media/2026/x-480.webp`). */
export function variantKeyFor(key: string, width: number): string {
  if (key.startsWith('media/')) return `${key.replace(/\.[a-z0-9]+$/, '')}-${width}.webp`;
  // Foto bawaan (public/foto) tidak ada di wadah media; versinya disimpan terpisah.
  const name = key.replace(/^foto\//, '').replace(/\.[a-z0-9]+$/, '');
  return `media/thumb/foto-${name}-${width}.webp`;
}

export const thumbKeyFor = (key: string) => variantKeyFor(key, THUMB_WIDTH);

export type MediaVariants = Record<string, { key: string; width: number }> | null;

/**
 * Foto untuk halaman publik: `key` = versi terbaik untuk tampilan penuh (`large` bila ada, selain itu asli), ukuran
 * aslinya (bila diketahui), dan `thumb` untuk srcset atau gambar kecil.
 */
export interface PhotoRef {
  key: string;
  width: number | null;
  height: number | null;
  thumb: string | null;
}

export function photoRef(r: {
  key: string;
  width: number | null;
  height: number | null;
  variants: MediaVariants;
}): PhotoRef {
  const large = r.variants?.large;
  const scaled =
    large && r.width && r.height ? Math.round((r.height * large.width) / r.width) : null;
  return {
    key: large?.key ?? r.key,
    width: large ? large.width : r.width,
    height: large ? scaled : r.height,
    thumb: r.variants?.thumb?.key ?? null,
  };
}
