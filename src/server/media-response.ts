import { mediaStorage, StorageNotFoundError } from './storage';

/**
 * Menyajikan gambar dari wadah media (disk lokal atau R2) untuk rute /media/... (unggahan Pustaka Media) dan /foto/...
 * (foto bawaan yang diunggah ke wadah). Hanya jenis gambar yang dikenal, kunci dipagari pola ketat (tanpa `..`), dan
 * wadah privat (bukti bayar) tidak pernah tersentuh. Kunci tidak berubah isinya, jadi aman di-cache lama.
 */
const PATH = /^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*\.(webp|jpg|png)$/;
const MIME: Record<string, string> = { webp: 'image/webp', jpg: 'image/jpeg', png: 'image/png' };

export async function storedImageResponse(prefix: 'media' | 'foto', rest: string) {
  const match = PATH.exec(rest);
  if (!match || rest.length > 200) return new Response('Tidak ditemukan', { status: 404 });
  let data: Buffer;
  try {
    data = await mediaStorage().get(`${prefix}/${rest}`);
  } catch (e) {
    if (e instanceof StorageNotFoundError) return new Response('Tidak ditemukan', { status: 404 });
    console.error(`[${prefix}] gagal membaca:`, e instanceof Error ? e.message : e);
    return new Response('Media tidak tersedia', { status: 503 });
  }
  return new Response(new Uint8Array(data), {
    headers: {
      'Content-Type': MIME[match[2]!]!,
      'Content-Length': String(data.length),
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    },
  });
}
