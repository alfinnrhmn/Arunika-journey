import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { StorageNotFoundError, type ObjectStorage } from '../../server/storage';
import { sniffImage } from './image';

/**
 * Foto bawaan situs (kunci `foto/<nama>.<ext>`). Foldernya `public/foto` sengaja tidak ada di repo publik, jadi build
 * dari Git (CI, Cloudflare) tidak membawanya. Foto diunggah SEKALI ke wadah media (disk lokal atau R2) lewat
 * `uploadBuiltinPhotos`; rute /foto/... lalu membacanya dari sana bila berkas statisnya tidak ada, atau halaman
 * mengambilnya langsung dari bucket publik bila `PUBLIC_MEDIA_BASE` terisi.
 */
export const BUILTIN_NAME = /^[a-z0-9][a-z0-9_-]*\.(webp|jpg|png)$/;
export const BUILTIN_MIME: Record<string, string> = {
  webp: 'image/webp',
  jpg: 'image/jpeg',
  png: 'image/png',
};
const MAX_BYTES = 15 * 1024 * 1024;

export interface BuiltinUploadReport {
  uploaded: string[];
  /** Sudah ada di wadah (tidak ditimpa tanpa `replace`). */
  existing: string[];
  /** Nama berkas di luar pola, bukan gambar yang dikenal, jenisnya tidak cocok dengan ekstensi, atau terlalu besar. */
  invalid: string[];
}

const exists = async (storage: ObjectStorage, key: string) =>
  storage.get(key).then(
    () => true,
    (e: unknown) => {
      if (e instanceof StorageNotFoundError) return false;
      throw e;
    },
  );

/** Mengunggah isi folder (tidak rekursif) sebagai `foto/<nama>`. Aman diulang: yang sudah ada dilewati. */
export async function uploadBuiltinPhotos(
  storage: ObjectStorage,
  dir: string,
  opts: { replace?: boolean } = {},
): Promise<BuiltinUploadReport> {
  const report: BuiltinUploadReport = { uploaded: [], existing: [], invalid: [] };
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries
    .filter((e) => e.isFile())
    .sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const name = entry.name;
    const match = BUILTIN_NAME.exec(name);
    if (!match) {
      report.invalid.push(name);
      continue;
    }
    const data = await readFile(path.join(dir, name));
    const sniffed = sniffImage(data);
    if (!sniffed || sniffed.ext !== match[1] || data.length > MAX_BYTES) {
      report.invalid.push(name);
      continue;
    }
    const key = `foto/${name}`;
    if (!opts.replace && (await exists(storage, key))) {
      report.existing.push(name);
      continue;
    }
    await storage.put(key, data, BUILTIN_MIME[match[1]!]!);
    report.uploaded.push(name);
  }
  return report;
}
