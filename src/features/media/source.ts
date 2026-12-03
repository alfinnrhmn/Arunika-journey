import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { getDb } from '../../server/db';
import { mediaStorage, type ObjectStorage } from '../../server/storage';
import { backfillThumbnails } from './index';

/**
 * Membaca isi foto situs dari sumbernya: `media/...` dari wadah media (disk lokal atau R2), `foto/...` (foto bawaan)
 * dari folder public saat pengembangan atau dist/client saat produksi (adapter Node). Null bila tidak ada.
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
    return null;
  };
}

let running: Promise<void> | null = null;
let lastRun = 0;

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
      await backfillThumbnails(getDb(), storage, siteMediaReader(storage), batch);
    } catch (e) {
      console.error('[media] pelengkapan thumbnail gagal:', e instanceof Error ? e.message : e);
    } finally {
      running = null;
    }
  })();
}
