/**
 * Membuat versi kecil (thumbnail) untuk foto situs yang belum punya: unggahan lama di wadah media dan foto bawaan
 * di public/foto. Aman diulang (hanya foto tanpa thumbnail). Di produksi hal yang sama terjadi otomatis sedikit demi
 * sedikit saat Pustaka Media dibuka; skrip ini untuk pengembangan atau menyelesaikan sekaligus:
 *
 *   npm run media:thumbs
 *
 * Foto bawaan dibaca dari PUBLIC_DIR (bawaan ./public, lalu ./dist/client). Tidak mencetak data pelanggan.
 */
import { backfillThumbnails } from '../src/features/media';
import { siteMediaReader } from '../src/features/media/source';
import { closeDb, getDb } from '../src/server/db';
import { mediaStorage } from '../src/server/storage';

try {
  const storage = mediaStorage();
  const r = await backfillThumbnails(getDb(), storage, siteMediaReader(storage));
  console.log(
    `Thumbnail dibuat: ${r.made}; dilewati (berkas tidak terbaca atau gagal): ${r.skipped}.`,
  );
} finally {
  await closeDb();
}
