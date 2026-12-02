import { transportFromEnv, type EmailTransport } from './transport';

export * from './templates';
export * from './transport';
export * from './sender';

/**
 * Konfigurasi pengirim dari lingkungan, atau null bila belum siap: produksi tanpa `EMAIL_API_KEY`/`EMAIL_FROM`
 * atau tanpa `PUBLIC_SITE_URL` (tautan di email butuh alamat situs yang pasti; tidak ditebak dari permintaan).
 * Dalam keadaan null antrean dibiarkan `pending`, tidak pernah ditandai terkirim.
 */
export function emailRuntime(
  env: Record<string, string | undefined> = process.env,
): { transport: EmailTransport; from: string; siteUrl: string } | null {
  const t = transportFromEnv(env);
  if (!t) return null;
  const siteUrl =
    env.PUBLIC_SITE_URL?.trim() || (env.NODE_ENV === 'production' ? '' : 'http://localhost:4321');
  if (!siteUrl) return null;
  return { ...t, siteUrl };
}
