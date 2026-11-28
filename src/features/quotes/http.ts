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

const confirmSchema = z.object({
  code: z.string().regex(/^RQ-\d{4}-\d{4}$/),
  sentAt: z.string().min(10).max(40),
  rows: z.array(z.tuple([z.string().max(60), z.string().max(400)])).max(12),
});
export type ConfirmFlash = z.infer<typeof confirmSchema>;

export function setConfirmCookie(cookies: AstroCookies, flash: ConfirmFlash) {
  cookies.set(CONFIRM_COOKIE, JSON.stringify(flash), {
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
