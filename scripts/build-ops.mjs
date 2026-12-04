/**
 * Membundel skrip operasional (TypeScript di scripts/) menjadi JavaScript siap jalan di dist/ops/, agar bisa
 * dijalankan di image produksi yang tidak berisi src/, tsx, maupun devDependencies:
 *
 *   docker compose ... exec app node dist/ops/create-user.mjs --email ... --role owner
 *   (atau lewat deploy/scripts/ops.sh)
 *
 * Kode proyek (src/) ikut dibundel; paket npm dibiarkan sebagai import biasa dan harus ada di `dependencies`
 * (bukan devDependencies). Build gagal bila sebuah bundel mengimpor paket di luar `dependencies`, supaya skrip tidak
 * baru ketahuan rusak saat dijalankan di server. Dijalankan otomatis oleh `npm run build`.
 */
import { readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { build } from 'esbuild';

/** Skrip yang ikut ke produksi. Skrip seed dan alat CI sengaja tidak. */
export const OPS_SCRIPTS = [
  'create-user',
  'reset-2fa',
  'reset-link',
  'housekeeping',
  'send-outbox',
  'media-thumbs',
  'media-upload-foto',
];

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const allowed = new Set(Object.keys(pkg.dependencies ?? {}));
const builtin = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
const packageOf = (spec) =>
  spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];

await rm('dist/ops', { recursive: true, force: true });
const result = await build({
  entryPoints: Object.fromEntries(OPS_SCRIPTS.map((n) => [n, `scripts/${n}.ts`])),
  outdir: 'dist/ops',
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  packages: 'external',
  // Kode proyek kadang membaca import.meta.env (Vite); di luar Vite nilainya tidak ada, jadi pakai NODE_ENV.
  define: { 'import.meta.env': 'undefined' },
  splitting: true,
  chunkNames: 'chunks/[name]-[hash]',
  sourcemap: false,
  legalComments: 'none',
  metafile: true,
  logLevel: 'warning',
});

const bad = new Map();
for (const [file, out] of Object.entries(result.metafile.outputs)) {
  for (const imp of out.imports) {
    if (!imp.external || builtin.has(imp.path)) continue;
    const name = packageOf(imp.path);
    if (!allowed.has(name)) bad.set(name, file);
  }
}
if (bad.size > 0) {
  for (const [name, file] of bad) {
    console.error(`[build-ops] ${file} mengimpor "${name}" yang bukan dependencies produksi`);
  }
  process.exit(1);
}
console.log(`[build-ops] ${OPS_SCRIPTS.length} skrip operasional dibundel ke dist/ops/`);
