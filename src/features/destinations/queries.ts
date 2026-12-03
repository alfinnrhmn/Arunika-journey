import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { Executor } from '../../server/db/codes';
import { destinations, media } from '../../server/db/schema';
import { photoRef, type PhotoRef } from '../media/thumb';

/**
 * Kueri baca destinasi untuk halaman publik. Hanya destinasi `published` yang belum dihapus dan punya foto utama
 * (foto yang belum dihapus) yang dikembalikan.
 */

export interface DestinationPhoto {
  photo: PhotoRef;
  /** Teks alternatif dari Pustaka Media; null bila belum diisi. */
  alt: string | null;
}

/** Foto utama destinasi terbit menurut slug. Slug tanpa destinasi atau tanpa foto tidak ada di peta. */
export async function destinationPhotos(
  db: Executor,
  slugs: string[],
): Promise<Map<string, DestinationPhoto>> {
  if (slugs.length === 0) return new Map();
  const rows = await db
    .select({
      slug: destinations.slug,
      key: media.storageKey,
      width: media.width,
      height: media.height,
      variants: media.variants,
      alt: media.alt,
    })
    .from(destinations)
    .innerJoin(media, eq(media.id, destinations.heroMediaId))
    .where(
      and(
        inArray(destinations.slug, slugs),
        eq(destinations.status, 'published'),
        isNull(destinations.deletedAt),
        isNull(media.deletedAt),
      ),
    );
  return new Map(rows.map((r) => [r.slug, { photo: photoRef(r), alt: r.alt }]));
}
