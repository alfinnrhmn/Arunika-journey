/**
 * Versi kecil (thumbnail) foto untuk dashboard: WebP lebar `THUMB_WIDTH` piksel (tidak diperbesar), orientasi EXIF
 * diterapkan, metadata dibuang. Dibuat dengan sharp yang dimuat dinamis: bila sharp tidak tersedia di host (mis.
 * server tanpa biner bawaan), fungsi mengembalikan null dan pemanggil memakai foto asli. Tidak pernah melempar.
 */
export const THUMB_WIDTH = 480;
const QUALITY = 72;

type Sharp = (typeof import('sharp'))['default'];
let loaded: Promise<Sharp | null> | null = null;

function loadSharp(): Promise<Sharp | null> {
  loaded ??= import('sharp')
    .then((m) => m.default)
    .catch((e: unknown) => {
      console.error(
        '[media] sharp tidak tersedia, thumbnail dilewati:',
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

export async function makeThumbnail(input: Buffer): Promise<Thumbnail | null> {
  const sharp = await loadSharp();
  if (!sharp) return null;
  try {
    const { data, info } = await sharp(input, { failOn: 'error' })
      .rotate()
      .resize({ width: THUMB_WIDTH, withoutEnlargement: true })
      .webp({ quality: QUALITY })
      .toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height };
  } catch (e) {
    console.error('[media] thumbnail gagal dibuat:', e instanceof Error ? e.message : e);
    return null;
  }
}

/** Kunci thumbnail di wadah media untuk sebuah kunci foto (`media/2026/x.png` → `media/2026/x-480.webp`). */
export function thumbKeyFor(key: string): string {
  if (key.startsWith('media/')) return `${key.replace(/\.[a-z0-9]+$/, '')}-${THUMB_WIDTH}.webp`;
  // Foto bawaan (public/foto) tidak ada di wadah media; thumbnail-nya disimpan terpisah.
  const name = key.replace(/^foto\//, '').replace(/\.[a-z0-9]+$/, '');
  return `media/thumb/foto-${name}-${THUMB_WIDTH}.webp`;
}
