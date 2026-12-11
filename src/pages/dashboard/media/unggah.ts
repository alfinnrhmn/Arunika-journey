// Unggah satu foto ke Pustaka Media dari jendela pilih foto di editor Post (JSON, tanpa meninggalkan halaman).
// Aturan sama dengan aksi `unggah` di halaman Pustaka Media: JPG/PNG/WebP yang utuh, maks 5 MB, teks alt maks 200
// karakter, izin `konten.kelola`. Foto langsung tercatat di pustaka (dengan versi kecil), jadi tidak perlu diunggah
// dua kali. Cek asal untuk POST dilakukan middleware; balasan memakai teks tetap, tidak memantulkan masukan.
import type { APIRoute } from 'astro';
import { ALT_MAX, isMediaError, MEDIA_MAX_BYTES, uploadMedia } from '../../../features/media';
import { mediaUrl } from '../../../lib/photo';
import { guard } from '../../../server/auth/guard';
import { getDb } from '../../../server/db';
import { mediaStorage, StorageError } from '../../../server/storage';

const json = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

const fail = (message: string, status: number) => json({ ok: false, message }, status);

export const POST: APIRoute = async ({ request, locals }) => {
  const g = guard(locals, 'konten.kelola');
  if ('response' in g) return g.response;

  // Tolak sebelum membaca isi agar unggahan raksasa tidak ditampung di memori.
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MEDIA_MAX_BYTES + 256 * 1024) {
    return fail('Ukuran foto maksimal 5 MB. Kecilkan dulu, lalu unggah lagi.', 413);
  }
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return fail('Berkas tidak terbaca. Coba lagi.', 400);
  }
  const file = form.get('berkas');
  if (!(file instanceof File) || file.size === 0) {
    return fail('Pilih berkas foto terlebih dulu.', 400);
  }
  if (file.size > MEDIA_MAX_BYTES) {
    return fail('Ukuran foto maksimal 5 MB. Kecilkan dulu, lalu unggah lagi.', 413);
  }
  const alt = String(form.get('alt') ?? '').slice(0, ALT_MAX + 50);

  try {
    const item = await uploadMedia(getDb(), mediaStorage(), {
      data: Buffer.from(await file.arrayBuffer()),
      alt,
      actorId: g.staff.id,
    });
    return json({
      ok: true,
      item: {
        id: item.id,
        key: item.key,
        alt: item.alt ?? '',
        src: mediaUrl(item.thumbKey ?? item.key),
      },
    });
  } catch (e) {
    if (e instanceof StorageError) {
      console.error('[media] penyimpanan:', e.message);
      return fail('Penyimpanan berkas tidak bisa dijangkau. Coba lagi beberapa saat lagi.', 503);
    }
    if (!isMediaError(e)) throw e;
    if (e.code === 'file_too_large') {
      return fail('Ukuran foto maksimal 5 MB. Kecilkan dulu, lalu unggah lagi.', 413);
    }
    if (e.code === 'text_invalid') {
      return fail(`Teks alternatif maksimal ${ALT_MAX} karakter.`, 400);
    }
    return fail('Berkas harus foto JPG, PNG, atau WebP yang utuh.', 400);
  }
};
