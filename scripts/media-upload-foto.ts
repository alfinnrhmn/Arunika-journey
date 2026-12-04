/**
 * Mengunggah foto bawaan situs (folder public/foto, tidak ada di repo publik) ke wadah media (disk lokal atau R2)
 * sebagai `foto/<nama>`, supaya server yang dibangun dari Git tetap menampilkannya. Aman diulang: foto yang sudah ada
 * dilewati kecuali `--ganti`. Tidak memerlukan database.
 *
 *   npm run media:upload-foto                         # dari ./public/foto ke wadah sesuai .env (STORAGE_DRIVER)
 *   npm run media:upload-foto -- --dir D:/foto --ganti
 *   deploy/scripts/ops.sh media-upload-foto --dir /tmp/foto   # di server, setelah folder disalin ke container
 */
import { uploadBuiltinPhotos } from '../src/features/media/builtin';
import { mediaStorage, storageDriver } from '../src/server/storage';

const args = process.argv.slice(2);
const at = args.indexOf('--dir');
const dir = at >= 0 ? args[at + 1] : './public/foto';
if (!dir) {
  console.error('Pemakaian: media-upload-foto [--dir <folder>] [--ganti]');
  process.exit(2);
}

try {
  const r = await uploadBuiltinPhotos(mediaStorage(), dir, { replace: args.includes('--ganti') });
  console.log(
    `Wadah ${storageDriver()}: diunggah ${r.uploaded.length}, sudah ada ${r.existing.length}, dilewati ${r.invalid.length}.`,
  );
  if (r.invalid.length > 0) {
    console.log(
      `Dilewati (nama di luar pola a-z0-9_- atau bukan JPEG/PNG/WebP): ${r.invalid.join(', ')}`,
    );
  }
} catch (e) {
  console.error('Gagal mengunggah:', e instanceof Error ? e.message : e);
  process.exitCode = 1;
}
