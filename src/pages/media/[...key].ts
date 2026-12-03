import type { APIRoute } from 'astro';
import { mediaStorage, StorageNotFoundError } from '../../server/storage';

/**
 * Menyajikan foto Pustaka Media dari wadah media (disk lokal atau R2) di /media/<kunci>. Dipakai bila
 * `PUBLIC_MEDIA_BASE` kosong; bila terisi, halaman mengambil foto langsung dari bucket publik. Hanya jenis gambar
 * yang dikenal yang disajikan, kunci dipagari pola ketat (tanpa `..`), dan wadah privat (bukti bayar) tidak pernah
 * tersentuh rute ini. Kunci unik per unggahan, jadi aman di-cache lama.
 */
const KEY = /^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*\.(webp|jpg|png)$/;
const MIME: Record<string, string> = { webp: 'image/webp', jpg: 'image/jpeg', png: 'image/png' };

export const GET: APIRoute = async ({ params }) => {
  const rest = params.key ?? '';
  const match = KEY.exec(rest);
  if (!match || rest.length > 200) return new Response('Tidak ditemukan', { status: 404 });
  let data: Buffer;
  try {
    data = await mediaStorage().get(`media/${rest}`);
  } catch (e) {
    if (e instanceof StorageNotFoundError) return new Response('Tidak ditemukan', { status: 404 });
    console.error('[media] gagal membaca:', e instanceof Error ? e.message : e);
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
};
