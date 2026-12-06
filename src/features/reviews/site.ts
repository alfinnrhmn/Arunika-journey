import { getDb } from '../../server/db';
import { publicReviews, reviewSummary, type PublicReview } from './index';

/**
 * Ulasan terverifikasi untuk bagian testimoni di Home, Tentang Kami, Dokumentasi, dan Private Trip. Bagian itu
 * memakai ulasan sungguhan bila sudah ada yang tampil; selama belum ada satu pun, komponennya menampilkan ulasan
 * CONTOH berlabel (src/content). Kegagalan memuat tidak boleh merusak halaman: hasilnya kosong.
 */
export interface SiteReviews {
  reviews: PublicReview[];
  /** Rata-rata bintang dan jumlah ulasan yang tampil (seluruh situs); null bila belum ada. */
  summary: { average: number; count: number } | null;
}

export async function siteReviews(
  opts: { limit?: number; kind?: 'open' | 'private' } = {},
): Promise<SiteReviews> {
  try {
    const db = getDb();
    const [reviews, summary] = await Promise.all([
      publicReviews(db, { limit: opts.limit ?? 6, kind: opts.kind }),
      reviewSummary(db),
    ]);
    return { reviews, summary };
  } catch {
    return { reviews: [], summary: null };
  }
}

/** "Nadia K., Bromo Sunrise Experience · Agustus 2026" */
export const reviewByline = (r: PublicReview) =>
  `${r.authorName}, ${r.tripTitle}${r.month ? ` · ${r.month}` : ''}`;

/** "4,8 / 5 dari 12 ulasan" (desimal koma, gaya Indonesia). */
export const ratingText = (s: { average: number; count: number }) =>
  `${String(s.average).replace('.', ',')} / 5 dari ${s.count} ulasan`;

/** Catatan di bawah kutipan ulasan sungguhan. */
export const VERIFIED_NOTE = 'Ulasan terverifikasi dari peserta yang berangkat.';
