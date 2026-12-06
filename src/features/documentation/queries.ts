import { and, desc, eq, isNull } from 'drizzle-orm';
import type { Executor } from '../../server/db/codes';
import {
  destinations,
  documentationItems,
  media,
  tripSchedules,
  trips,
} from '../../server/db/schema';
import { photoRef, type PhotoRef } from '../media/thumb';
import { monthLabel } from '../reviews';

/**
 * Dokumentasi yang tampil di /dokumentasi: butir berstatus Tampil dan belum dihapus, fotonya masih ada, paketnya
 * terbit dan belum dihapus, serta paket itu punya destinasi terbit (butir dikelompokkan menurut slug destinasi).
 * Terbaru dulu, paling banyak `MAX_PUBLIC` butir.
 */
export const MAX_PUBLIC = 120;

export interface PublicDocItem {
  id: string;
  destinationSlug: string;
  kind: 'open' | 'private';
  caption: string;
  alt: string;
  tripTitle: string;
  /** Bulan keberangkatan ("Agustus 2026"); kosong bila jadwal tidak diisi. */
  month: string;
  photo: PhotoRef;
}

export async function publicDocumentation(db: Executor): Promise<PublicDocItem[]> {
  const rows = await db
    .select({
      id: documentationItems.id,
      caption: documentationItems.caption,
      kind: trips.type,
      tripTitle: trips.title,
      destinationSlug: destinations.slug,
      departure: tripSchedules.departureDate,
      key: media.storageKey,
      width: media.width,
      height: media.height,
      variants: media.variants,
      alt: media.alt,
    })
    .from(documentationItems)
    .innerJoin(media, eq(media.id, documentationItems.mediaId))
    .innerJoin(trips, eq(trips.id, documentationItems.tripId))
    .innerJoin(destinations, eq(destinations.id, trips.destinationId))
    .leftJoin(tripSchedules, eq(tripSchedules.id, documentationItems.scheduleId))
    .where(
      and(
        eq(documentationItems.status, 'approved'),
        isNull(documentationItems.deletedAt),
        isNull(media.deletedAt),
        eq(trips.status, 'published'),
        isNull(trips.deletedAt),
        eq(destinations.status, 'published'),
        isNull(destinations.deletedAt),
      ),
    )
    .orderBy(desc(documentationItems.createdAt), desc(documentationItems.id))
    .limit(MAX_PUBLIC);
  return rows.map((r) => ({
    id: r.id,
    destinationSlug: r.destinationSlug,
    kind: r.kind,
    caption: r.caption ?? '',
    alt: r.alt?.trim() || r.caption || r.tripTitle,
    tripTitle: r.tripTitle,
    month: monthLabel(r.departure),
    photo: photoRef(r),
  }));
}
