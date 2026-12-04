/**
 * Cloudflare Turnstile untuk form publik (anti-bot). Aktif hanya bila TURNSTILE_SITE dan TURNSTILE_SECRET keduanya
 * diisi; tanpa itu (pengembangan, uji, CI) widget tidak dirender dan verifikasi dianggap lulus. Di produksi kunci
 * wajib diisi (lihat deploy/.env.release.example).
 *
 * Token diverifikasi di server ke siteverify, sekali pakai, dan `action` di token harus sama dengan form yang
 * menerimanya supaya token dari satu form tidak bisa dipakai di form lain. Bila Cloudflare tidak bisa dihubungi
 * (batas waktu, galat jaringan atau 5xx) permintaan DITOLAK (gagal tertutup); pelanggan diminta mencoba lagi.
 * Pembatas laju per IP tetap berjalan di depannya.
 */

export const TURNSTILE_FIELD = 'cf-turnstile-response';
const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TIMEOUT_MS = 5_000;

/** Nama aksi per form (huruf, angka, garis bawah, tanda hubung; maks 32 menurut Cloudflare). */
export const TURNSTILE_ACTIONS = [
  'kontak',
  'cek-status',
  'cek-status-private',
  'bayar',
  'request',
  'beri-tahu',
  'minta-akses',
  'lupa-sandi',
] as const;
export type TurnstileAction = (typeof TURNSTILE_ACTIONS)[number];

type Env = Record<string, string | undefined>;

export interface TurnstileConfig {
  siteKey: string;
  secret: string;
  verifyUrl: string;
}

/** Konfigurasi aktif, atau null bila Turnstile mati (kunci belum lengkap). */
export function turnstileConfig(env: Env = process.env): TurnstileConfig | null {
  const siteKey = env.TURNSTILE_SITE?.trim();
  const secret = env.TURNSTILE_SECRET?.trim();
  if (!siteKey || !secret) return null;
  // Alamat verifikasi hanya bisa diganti di luar produksi (uji e2e dengan server tiruan).
  const override = env.NODE_ENV !== 'production' ? env.TURNSTILE_VERIFY_URL?.trim() : '';
  return { siteKey, secret, verifyUrl: override || VERIFY_URL };
}

/** Kunci situs untuk widget; null = jangan render widget. Kunci situs memang publik. */
export const turnstileSiteKey = (env: Env = process.env) => turnstileConfig(env)?.siteKey ?? null;

export type TurnstileResult =
  { ok: true } | { ok: false; reason: 'missing' | 'invalid' | 'unavailable' };

/** Teks untuk pelanggan menurut alasan gagal (tanpa rincian teknis). */
export const TURNSTILE_MESSAGE: Record<'missing' | 'invalid' | 'unavailable', string> = {
  missing: 'Selesaikan verifikasi keamanan di atas tombol kirim, lalu kirim lagi.',
  invalid:
    'Verifikasi keamanan tidak berhasil atau sudah kedaluwarsa. Ulangi verifikasi, lalu kirim lagi.',
  unavailable: 'Verifikasi keamanan sedang tidak bisa diperiksa. Coba lagi sebentar lagi.',
};

export async function verifyTurnstile(
  token: unknown,
  opts: {
    action: TurnstileAction;
    ip?: string;
    env?: Env;
    fetchImpl?: typeof fetch;
  },
): Promise<TurnstileResult> {
  const cfg = turnstileConfig(opts.env);
  if (!cfg) return { ok: true };
  if (typeof token !== 'string' || !token.trim() || token.length > 2048) {
    return { ok: false, reason: 'missing' };
  }
  const body = new URLSearchParams({ secret: cfg.secret, response: token.trim() });
  if (opts.ip && opts.ip !== 'unknown') body.set('remoteip', opts.ip);
  let data: { success?: unknown; action?: unknown };
  try {
    const res = await (opts.fetchImpl ?? fetch)(cfg.verifyUrl, {
      method: 'POST',
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return { ok: false, reason: 'unavailable' };
    data = (await res.json()) as typeof data;
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
  if (data.success !== true) return { ok: false, reason: 'invalid' };
  if (data.action !== opts.action) return { ok: false, reason: 'invalid' };
  return { ok: true };
}

/** Untuk form HTML: ambil token dari FormData lalu verifikasi. Null = lulus; string = pesan galat untuk pelanggan. */
export async function turnstileFormError(
  form: FormData | null,
  action: TurnstileAction,
  ip: string,
  env: Env = process.env,
): Promise<string | null> {
  const r = await verifyTurnstile(form?.get(TURNSTILE_FIELD), { action, ip, env });
  return r.ok ? null : TURNSTILE_MESSAGE[r.reason];
}
