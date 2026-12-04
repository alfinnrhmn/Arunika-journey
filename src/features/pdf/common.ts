import { formatDateShort } from '../../lib/format';

/** Date -> "Kam, 4 Des 2026 pukul 10.15 WIB" (WIB, sama di server mana pun). */
export function wibStamp(d: Date): string {
  const s = new Date(d.getTime() + 7 * 3_600_000);
  const p = (n: number) => String(n).padStart(2, '0');
  const iso = `${s.getUTCFullYear()}-${p(s.getUTCMonth() + 1)}-${p(s.getUTCDate())}`;
  return `${formatDateShort(iso)} pukul ${p(s.getUTCHours())}.${p(s.getUTCMinutes())} WIB`;
}

/** Alamat situs untuk tautan di PDF: PUBLIC_SITE_URL bila diisi, bila tidak asal permintaan. */
export function pdfSiteUrl(requestUrl: URL, env: Record<string, string | undefined> = process.env) {
  return (env.PUBLIC_SITE_URL?.trim() || requestUrl.origin).replace(/\/+$/, '');
}
