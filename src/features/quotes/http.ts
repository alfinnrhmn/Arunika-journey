import type { AstroCookies } from 'astro';
import { z } from 'zod';

/**
 * Jembatan HTTP untuk Request a Quote: cookie "kilas" yang membawa hasil pengiriman ke halaman konfirmasi
 * (PRG: kirim lewat fetch, lalu pindah ke /private-trip/request/konfirmasi).
 *
 * Cookie ini HANYA menampilkan ringkasan milik pengirim sendiri. Ia tidak memberi akses ke data apa pun di
 * server: halaman konfirmasi tidak membaca database, jadi memalsukan isinya hanya mengubah tampilan di peramban
 * pemalsunya sendiri. Akses ke status permintaan tetap lewat Cek Status (kode + email).
 */
export const CONFIRM_COOKIE = 'arj_rq_ok';
const isProd = import.meta.env?.PROD ?? process.env.NODE_ENV === 'production';

/** Batas panjang satu nilai ringkasan; cookie punya batas ukuran. */
const MAX_VALUE = 400;
const fit = (v: string) => (v.length > MAX_VALUE ? `${v.slice(0, MAX_VALUE - 1)}…` : v);

const confirmSchema = z.object({
  code: z.string().regex(/^RQ-\d{4}-\d{4}$/),
  sentAt: z.string().min(10).max(40),
  rows: z.array(z.tuple([z.string().max(60), z.string().max(MAX_VALUE)])).max(12),
});
export type ConfirmFlash = z.infer<typeof confirmSchema>;

export function setConfirmCookie(cookies: AstroCookies, flash: ConfirmFlash) {
  const rows = flash.rows.map(([label, value]): [string, string] => [label, fit(value)]);
  cookies.set(CONFIRM_COOKIE, JSON.stringify({ ...flash, rows }), {
    path: '/private-trip',
    httpOnly: true,
    sameSite: 'lax',
    secure: isProd,
    maxAge: 30 * 60,
  });
}

export function readConfirmCookie(cookies: AstroCookies): ConfirmFlash | null {
  const raw = cookies.get(CONFIRM_COOKIE)?.value;
  if (!raw) return null;
  try {
    const parsed = confirmSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Kode permintaan yang valid secara bentuk (RQ-YYMM-NNNN). */
export const isRequestCode = (s: string) => /^RQ-\d{4}-\d{4}$/.test(s);

// ------------------------------------------------------------------------------------------------
// Cookie akses proposal (pelanggan)
// ------------------------------------------------------------------------------------------------

/**
 * Token akses proposal disimpan di cookie per kode (`arj_p_RQ-2611-0001`), berlaku di /private-trip/proposal
 * selama 30 hari. Sumbernya: tautan email (`?t=`, ditukar menjadi cookie lalu dibersihkan dari URL) atau Cek
 * Status setelah kode + email terverifikasi. Token tidak pernah dipantulkan ke HTML.
 */
const proposalCookie = (code: string) => `arj_p_${code}`;
export function setProposalCookie(cookies: AstroCookies, code: string, token: string) {
  cookies.set(proposalCookie(code), token, {
    path: '/private-trip/proposal',
    httpOnly: true,
    sameSite: 'lax',
    secure: isProd,
    maxAge: 30 * 24 * 3600,
  });
}
export const readProposalToken = (cookies: AstroCookies, code: string) =>
  isRequestCode(code) ? (cookies.get(proposalCookie(code))?.value ?? '') : '';
