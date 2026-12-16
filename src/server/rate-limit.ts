/**
 * Pembatas laju sederhana (jendela tetap) di memori proses, untuk melindungi rute publik yang bisa ditebak
 * (Cek Status, unggah bukti). Cukup untuk satu instance; bila nanti ada beberapa instance di belakang load
 * balancer, ganti penyimpanannya ke Postgres/Redis dengan antarmuka yang sama.
 *
 * Kunci memuat IP dan nama aksi. IP diambil dari header proxy tepercaya oleh pemanggil; jangan memasukkan
 * data pribadi pelanggan (email, telepon) ke dalam kunci.
 */
import { isIP } from 'node:net';

interface Bucket {
  count: number;
  resetAt: number;
}
const buckets = new Map<string, Bucket>();

/**
 * Batas keras jumlah kunci. Kunci memuat teks yang bisa dikendalikan pengirim (email, kode booking), jadi tanpa
 * batas satu klien bisa membengkakkan memori. Bila penuh setelah penyapuan, kunci dengan hitungan TERKECIL dibuang
 * lebih dulu (seri: yang tertua). Kunci yang sudah dibatasi hitungannya tinggi, jadi tidak bisa direset dengan
 * membanjiri pembatas dengan kunci-kunci baru.
 */
export const MAX_BUCKETS = 20_000;
/** Penyapuan bucket kedaluwarsa paling sering sekali per jeda ini (bukan di setiap permintaan). */
const SWEEP_EVERY_MS = 30_000;
let lastSweep = 0;

function sweep(now: number): void {
  if (buckets.size < MAX_BUCKETS && now - lastSweep < SWEEP_EVERY_MS) return;
  lastSweep = now;
  for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
  // Masih penuh (semua masih hidup): buang sepersepuluh sekaligus, supaya penyapuan berikutnya tidak terjadi di
  // setiap permintaan (biaya diratakan). Pengurutan stabil, jadi di antara hitungan yang sama yang tertua dulu.
  if (buckets.size >= MAX_BUCKETS) {
    const byCount = [...buckets].sort((a, b) => a[1].count - b[1].count);
    for (const [k] of byCount.slice(0, Math.ceil(MAX_BUCKETS / 10))) buckets.delete(k);
  }
}

/** Hanya untuk uji. */
export function _resetRateLimitsForTest(): void {
  buckets.clear();
  lastSweep = 0;
}

/** Jumlah kunci yang tersimpan (uji dan pemantauan). */
export const rateLimitSize = () => buckets.size;

export interface RateResult {
  allowed: boolean;
  remaining: number;
  /** Detik sampai jendela berikutnya (untuk header Retry-After). */
  retryAfter: number;
}

export function rateLimit(
  key: string,
  limit: number,
  windowMs: number,
  now: number = Date.now(),
): RateResult {
  let b = buckets.get(key);
  if (!b || b.resetAt <= now) {
    sweep(now);
    b = { count: 0, resetAt: now + windowMs };
    buckets.set(key, b);
  }
  b.count += 1;
  return {
    allowed: b.count <= limit,
    remaining: Math.max(0, limit - b.count),
    retryAfter: Math.max(1, Math.ceil((b.resetAt - now) / 1000)),
  };
}

/**
 * IP klien dari request; di belakang proxy tepercaya (Caddy/Traefik) memakai header X-Forwarded-For. Nilainya dipakai
 * sebagai kunci pembatas laju dan ditulis ke log audit, jadi hanya alamat IP yang sah yang diterima: teks bebas
 * (panjang atau berisi apa pun) dari header yang dipalsukan jatuh ke `fallback`.
 */
export function clientIp(request: Request, fallback = 'unknown'): string {
  const first = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return first && first.length <= 45 && isIP(first) !== 0 ? first : fallback;
}

/**
 * Pemeriksaan TANPA menambah hitungan: apakah kunci ini masih boleh mencoba? Dipakai bersama
 * `rateLimitFail` untuk pembatas yang hanya menghitung percobaan GAGAL (mis. masuk): login yang berhasil tidak
 * boleh memakan jatah, kalau tidak staf yang berbagi IP (satu kantor, satu Wi-Fi) saling mengunci.
 */
export function rateLimitPeek(key: string, limit: number, now: number = Date.now()): RateResult {
  const b = buckets.get(key);
  if (!b || b.resetAt <= now) return { allowed: true, remaining: limit, retryAfter: 1 };
  return {
    allowed: b.count < limit,
    remaining: Math.max(0, limit - b.count),
    retryAfter: Math.max(1, Math.ceil((b.resetAt - now) / 1000)),
  };
}

/** Mencatat satu kegagalan pada kunci (membuka jendela baru bila belum ada atau sudah lewat). */
export function rateLimitFail(key: string, windowMs: number, now: number = Date.now()): void {
  const b = buckets.get(key);
  if (!b || b.resetAt <= now) {
    sweep(now);
    buckets.set(key, { count: 1, resetAt: now + windowMs });
  } else b.count += 1;
}

/** Menghapus hitungan sebuah kunci (mis. email yang berhasil masuk). Jangan dipakai untuk kunci IP. */
export function rateLimitReset(key: string): void {
  buckets.delete(key);
}
