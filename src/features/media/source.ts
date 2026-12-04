import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { getDb } from '../../server/db';
import { mediaStorage, type ObjectStorage } from '../../server/storage';
import { backfillThumbnails } from './index';

/**
 * Membaca isi foto situs dari sumbernya: `media/...` dari wadah media (disk lokal atau R2), `foto/...` (foto bawaan)
 * dari folder public saat pengembangan atau dist/client saat produksi (adapter Node), lalu dari wadah media bila sudah
 * diunggah (`media:upload-foto`). Null bila tidak ada.
 */
export function siteMediaReader(storage: ObjectStorage = mediaStorage()) {
  const roots = [process.env.PUBLIC_DIR ?? './public', './dist/client'].map((d) => path.resolve(d));
  return async (key: string): Promise<Buffer | null> => {
    if (key.startsWith('media/')) return storage.get(key).catch(() => null);
    for (const root of roots) {
      const file = path.resolve(root, key);
      if (!file.startsWith(root + path.sep)) return null;
      try {
        return await readFile(file);
      } catch {
        // coba folder berikutnya
      }
    }
    // Server tanpa public/foto (build dari Git): foto bawaan yang sudah diunggah ke wadah media.
    return key.startsWith('foto/') ? storage.get(key).catch(() => null) : null;
  };
}

let running: Promise<void> | null = null;
let lastRun = 0;
// Foto yang gagal diolah di proses ini tidak dicoba ulang setiap menit (agar tidak menghalangi foto lain);
// dicoba lagi setelah proses dimulai ulang.
const failed = new Set<string>();

/**
 * Melengkapi thumbnail yang belum ada di latar belakang (paling sering sekali per `intervalMs` per proses, sedikit demi
 * sedikit). Dipanggil saat Pustaka Media dibuka, jadi bekerja di host mana pun tanpa cron atau skrip. Tidak pernah
 * melempar dan tidak menahan halaman.
 */
export function ensureThumbnailsSoon(intervalMs = 60_000, batch = 30): void {
  const now = Date.now();
  if (running || now - lastRun < intervalMs) return;
  lastRun = now;
  running = (async () => {
    try {
      const storage = mediaStorage();
      const r = await backfillThumbnails(getDb(), storage, siteMediaReader(storage), {
        limit: batch,
        skip: [...failed],
      });
      for (const id of r.failed) failed.add(id);
    } catch (e) {
      console.error('[media] pelengkapan thumbnail gagal:', e instanceof Error ? e.message : e);
    } finally {
      running = null;
    }
  })();
}
