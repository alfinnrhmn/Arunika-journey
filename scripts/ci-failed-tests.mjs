/**
 * Ringkasan tes yang gagal untuk CI. Membaca laporan JSON vitest dan mencetak satu anotasi `::error` per tes yang
 * gagal (nama berkas, nama tes, dan awal pesan galat). Anotasi terlihat di halaman run tanpa perlu membuka log penuh
 * (dan terbaca lewat API publik untuk repo publik). Tidak pernah menggagalkan langkahnya sendiri.
 *
 *   node scripts/ci-failed-tests.mjs vitest-integration.json
 */
import { existsSync, readFileSync } from 'node:fs';

const file = process.argv[2];
if (!file || !existsSync(file)) {
  console.log('Laporan tes tidak ada (vitest berhenti sebelum menulisnya); lihat log langkah tes.');
  process.exit(0);
}

const strip = (s) =>
  s
    .replace(/\u001b\[[0-9;]*m/g, '')
    .replace(/\s+/g, ' ')
    .trim();
let failed = 0;
try {
  const report = JSON.parse(readFileSync(file, 'utf8'));
  for (const suite of report.testResults ?? []) {
    const name = String(suite.name ?? '')
      .split('/tests/')
      .pop();
    if (suite.status === 'failed' && (suite.assertionResults ?? []).length === 0) {
      failed++;
      console.log(
        `::error title=Berkas tes gagal dimuat::${name} | ${strip(String(suite.message ?? '')).slice(0, 500)}`,
      );
    }
    for (const t of suite.assertionResults ?? []) {
      if (t.status !== 'failed') continue;
      failed++;
      const message = strip((t.failureMessages ?? []).join(' ')).slice(0, 500);
      console.log(`::error title=Tes gagal::${name} > ${t.fullName} | ${message}`);
    }
  }
} catch (e) {
  console.log(`Laporan tes tidak terbaca: ${e instanceof Error ? e.message : e}`);
}
console.log(`Total tes gagal: ${failed}`);
