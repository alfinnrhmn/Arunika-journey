import { and, asc, eq, gte, inArray, isNull } from 'drizzle-orm';
import type { Executor } from '../../server/db/codes';
import {
  destinations,
  media,
  tripFaqs,
  tripInclusions,
  tripItineraryDays,
  tripMedia,
  tripSchedules,
  trips,
} from '../../server/db/schema';
import { todayInJakarta } from '../../lib/format';
import { bookabilityOn } from '../booking/schedule';
import { photoRef, type PhotoRef } from '../media/thumb';
import { seatStatus, seatsLeft, type SeatStatus } from '../schedules/seats';
import { matchesTripFilter, matchingSchedules, type TripFilter } from './filters';

/**
 * Kueri baca katalog Open Trip untuk halaman publik. Hanya trip `published` dan belum dihapus yang
 * terlihat; hanya jadwal `open`/`full` yang belum lewat yang ditampilkan. Foto dikembalikan sebagai `PhotoRef`
 * (kunci versi terbaik, ukuran, versi kecil); halaman memetakannya ke atribut <img> lewat `photoImg()`.
 * Paket yang belum punya galeri memakai foto utama destinasinya (bila ada) sebagai foto kartu dan sampul.
 */

/** Foto situs menurut id (yang belum dihapus) sebagai PhotoRef. */
async function photosById(db: Executor, ids: (string | null | undefined)[]) {
  const wanted = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  if (wanted.length === 0) return new Map<string, PhotoRef>();
  const rows = await db
    .select({
      id: media.id,
      key: media.storageKey,
      width: media.width,
      height: media.height,
      variants: media.variants,
    })
    .from(media)
    .where(and(inArray(media.id, wanted), isNull(media.deletedAt)));
  return new Map(rows.map((m) => [m.id, photoRef(m)]));
}

export interface ScheduleView {
  id: string;
  departureDate: string;
  returnDate: string;
  /** Harga per orang untuk jadwal ini (harga jadwal menimpa harga paket), sudah termasuk PPN. */
  price: number;
  capacity: number;
  seatsLeft: number;
  status: SeatStatus;
  /** Dapat dipilih di booking (jadwal terbuka, masih ada kursi, belum lewat batas pemesanan). */
  bookable: boolean;
  /** Masih berstatus terbuka tetapi sudah lewat batas pemesanan (H-n). */
  closed: boolean;
}

export interface TripCard {
  id: string;
  slug: string;
  title: string;
  /** Wilayah destinasi, mis. "Jawa Timur". */
  where: string | null;
  durationDays: number;
  nights: number;
  basePrice: number;
  badge: string | null;
  photo: PhotoRef | null;
  /** Jadwal terdekat (terbuka atau penuh); kosong bila belum ada jadwal. */
  next: ScheduleView | null;
}

export interface ItineraryEntry {
  id: string;
  dayNumber: number;
  timeLabel: string | null;
  place: string | null;
  title: string;
  body: string | null;
  photo: PhotoRef | null;
  lodging: { name: string; photo: PhotoRef | null } | null;
}

export interface TripDetail {
  id: string;
  slug: string;
  title: string;
  tagline: string | null;
  summary: string | null;
  description: string | null;
  where: string | null;
  durationDays: number;
  nights: number;
  basePrice: number;
  maxParticipants: number | null;
  difficulty: string | null;
  meetingPoint: string | null;
  coverPhoto: PhotoRef | null;
  itinerary: ItineraryEntry[];
  includes: string[];
  excludes: string[];
  faqs: { question: string; answer: string }[];
  schedules: ScheduleView[];
}

const UPCOMING_STATUSES = ['open', 'full'] as const;

function toScheduleView(
  row: typeof tripSchedules.$inferSelect,
  basePrice: number,
  today: string,
): ScheduleView {
  const left = seatsLeft(row.capacity, row.seatsTaken);
  const why = bookabilityOn(row, today);
  const status = row.status === 'full' ? 'full' : seatStatus(left);
  return {
    id: row.id,
    departureDate: row.departureDate,
    returnDate: row.returnDate,
    price: row.priceOverride ?? basePrice,
    capacity: row.capacity,
    seatsLeft: left,
    status,
    bookable: why === 'ok' && left > 0,
    closed: why === 'cutoff',
  };
}

const publicTrips = and(
  eq(trips.type, 'open'),
  eq(trips.status, 'published'),
  isNull(trips.deletedAt),
);

/** Pilihan yang tersedia untuk panel filter, dihitung dari SEMUA trip terbit (bukan hanya yang lolos filter). */
export interface ListingFacets {
  /** Wilayah destinasi, urut abjad. */
  regions: string[];
  /** Destinasi yang punya paket terbit, urut nama. */
  destinations: { slug: string; name: string }[];
  /** Bulan keberangkatan (YYYY-MM) yang punya jadwal mendatang, urut waktu. */
  months: string[];
  /** Lencana yang dipakai paket ("Terlaris", ...), urut abjad. */
  badges: string[];
}

/**
 * Daftar Open Trip, diurutkan menurut jadwal terdekat (trip tanpa jadwal di akhir). `filter` menyaring paket (lihat
 * filters.ts); `total` adalah jumlah paket yang lolos. Saat filter bulan atau kuota aktif, `next` pada kartu adalah
 * jadwal terdekat yang MEMENUHI filter itu, supaya tanggal di kartu cocok dengan yang dicari.
 */
export async function listOpenTrips(
  db: Executor,
  opts: { limit?: number; offset?: number; today?: string; filter?: TripFilter } = {},
): Promise<{ items: TripCard[]; total: number; facets: ListingFacets }> {
  const { limit = 12, offset = 0, today = todayInJakarta(), filter } = opts;
  const noFacets: ListingFacets = { regions: [], destinations: [], months: [], badges: [] };

  const rows = await db
    .select({
      trip: trips,
      region: destinations.region,
      destination: destinations.slug,
      destinationName: destinations.name,
      heroMediaId: destinations.heroMediaId,
    })
    .from(trips)
    .leftJoin(destinations, eq(destinations.id, trips.destinationId))
    .where(publicTrips);

  if (rows.length === 0) return { items: [], total: 0, facets: noFacets };
  const ids = rows.map((r) => r.trip.id);

  const [schedules, photos] = await Promise.all([
    db
      .select()
      .from(tripSchedules)
      .where(
        and(
          inArray(tripSchedules.tripId, ids),
          inArray(tripSchedules.status, [...UPCOMING_STATUSES]),
          gte(tripSchedules.departureDate, today),
        ),
      )
      .orderBy(asc(tripSchedules.departureDate)),
    db
      .select({
        tripId: tripMedia.tripId,
        key: media.storageKey,
        width: media.width,
        height: media.height,
        variants: media.variants,
        isHero: tripMedia.isHero,
        position: tripMedia.position,
      })
      .from(tripMedia)
      .innerJoin(media, eq(media.id, tripMedia.mediaId))
      .where(inArray(tripMedia.tripId, ids))
      .orderBy(asc(tripMedia.position)),
  ]);

  const scheduleViews = new Map<string, ScheduleView[]>();
  const basePriceOf = new Map(rows.map((r) => [r.trip.id, r.trip.basePrice ?? 0]));
  for (const sc of schedules) {
    const view = toScheduleView(sc, basePriceOf.get(sc.tripId) ?? 0, today);
    // Daftar katalog tidak menawarkan tanggal yang pemesanannya sudah ditutup.
    if (view.closed) continue;
    const list = scheduleViews.get(sc.tripId) ?? [];
    list.push(view);
    scheduleViews.set(sc.tripId, list);
  }

  const photoByTrip = new Map<string, PhotoRef>();
  for (const p of photos) {
    // Foto kartu: yang bertanda hero; bila tidak ada, foto pertama.
    if (p.isHero) photoByTrip.set(p.tripId, photoRef(p));
    else if (!photoByTrip.has(p.tripId)) photoByTrip.set(p.tripId, photoRef(p));
  }

  const heroes = await photosById(
    db,
    rows.filter((r) => !photoByTrip.has(r.trip.id)).map((r) => r.heroMediaId),
  );

  const facets: ListingFacets = {
    regions: [...new Set(rows.flatMap((r) => (r.region ? [r.region] : [])))].sort((a, b) =>
      a.localeCompare(b),
    ),
    destinations: [
      ...new Map(
        rows.flatMap((r) =>
          r.destination && r.destinationName ? [[r.destination, r.destinationName] as const] : [],
        ),
      ),
    ]
      .map(([slug, name]) => ({ slug, name }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    months: [
      ...new Set(
        [...scheduleViews.values()].flatMap((l) => l.map((v) => v.departureDate.slice(0, 7))),
      ),
    ].sort(),
    badges: [...new Set(rows.flatMap((r) => (r.trip.badge ? [r.trip.badge] : [])))].sort((a, b) =>
      a.localeCompare(b),
    ),
  };

  const kept = filter
    ? rows.filter(({ trip, region, destination }) =>
        matchesTripFilter(
          {
            categories: trip.categories,
            region,
            destination,
            durationDays: trip.durationDays,
            basePrice: trip.basePrice ?? 0,
            badge: trip.badge,
            schedules: scheduleViews.get(trip.id) ?? [],
          },
          filter,
        ),
      )
    : rows;

  const cards: TripCard[] = kept.map(({ trip, region, heroMediaId }) => {
    const own = scheduleViews.get(trip.id) ?? [];
    const next = (filter ? matchingSchedules(own, filter) : own)[0];
    return {
      id: trip.id,
      slug: trip.slug,
      title: trip.title,
      where: region,
      durationDays: trip.durationDays,
      nights: trip.nights,
      basePrice: trip.basePrice ?? 0,
      badge: trip.badge,
      photo: photoByTrip.get(trip.id) ?? (heroMediaId ? heroes.get(heroMediaId) : null) ?? null,
      next: next ?? null,
    };
  });

  cards.sort((a, b) => {
    if (a.next && b.next) {
      const byDate = a.next.departureDate.localeCompare(b.next.departureDate);
      if (byDate !== 0) return byDate;
    } else if (a.next) return -1;
    else if (b.next) return 1;
    // Urutan stabil: judul, lalu slug (tanpa query ORDER BY, dua paket seri bisa bertukar antar permintaan).
    return a.title.localeCompare(b.title) || a.slug.localeCompare(b.slug);
  });

  return { items: cards.slice(offset, offset + limit), total: cards.length, facets };
}

/** Detail satu Open Trip menurut slug; null bila tidak ada, belum terbit, atau sudah dihapus. */
export async function getTripDetail(
  db: Executor,
  slug: string,
  opts: { today?: string } = {},
): Promise<TripDetail | null> {
  const { today = todayInJakarta() } = opts;

  const [row] = await db
    .select({ trip: trips, region: destinations.region, heroMediaId: destinations.heroMediaId })
    .from(trips)
    .leftJoin(destinations, eq(destinations.id, trips.destinationId))
    .where(and(publicTrips, eq(trips.slug, slug)))
    .limit(1);
  if (!row) return null;
  const { trip, region, heroMediaId } = row;

  const [days, inclusions, faqs, schedules, gallery] = await Promise.all([
    db
      .select()
      .from(tripItineraryDays)
      .where(eq(tripItineraryDays.tripId, trip.id))
      .orderBy(asc(tripItineraryDays.position)),
    db
      .select()
      .from(tripInclusions)
      .where(eq(tripInclusions.tripId, trip.id))
      .orderBy(asc(tripInclusions.position)),
    db.select().from(tripFaqs).where(eq(tripFaqs.tripId, trip.id)).orderBy(asc(tripFaqs.position)),
    db
      .select()
      .from(tripSchedules)
      .where(
        and(
          eq(tripSchedules.tripId, trip.id),
          inArray(tripSchedules.status, [...UPCOMING_STATUSES]),
          gte(tripSchedules.departureDate, today),
        ),
      )
      .orderBy(asc(tripSchedules.departureDate)),
    db
      .select({
        key: media.storageKey,
        width: media.width,
        height: media.height,
        variants: media.variants,
      })
      .from(tripMedia)
      .innerJoin(media, eq(media.id, tripMedia.mediaId))
      .where(eq(tripMedia.tripId, trip.id))
      .orderBy(asc(tripMedia.position))
      .limit(1),
  ]);

  // Foto baris itinerary, penginapan, dan (bila galeri kosong) foto utama destinasi dimuat sekaligus.
  const keyById = await photosById(db, [
    ...days.map((d) => d.mediaId),
    ...days.map((d) => d.lodging?.mediaId),
    gallery[0] ? null : heroMediaId,
  ]);

  return {
    id: trip.id,
    slug: trip.slug,
    title: trip.title,
    tagline: trip.tagline,
    summary: trip.summary,
    description: trip.description,
    where: region,
    durationDays: trip.durationDays,
    nights: trip.nights,
    basePrice: trip.basePrice ?? 0,
    maxParticipants: trip.defaultCapacity,
    difficulty: trip.difficulty,
    meetingPoint: trip.meetingPoint,
    coverPhoto: gallery[0]
      ? photoRef(gallery[0])
      : heroMediaId
        ? (keyById.get(heroMediaId) ?? null)
        : null,
    itinerary: days.map((d) => ({
      id: d.id,
      dayNumber: d.dayNumber,
      timeLabel: d.timeLabel,
      place: d.place,
      title: d.title,
      body: d.body,
      photo: d.mediaId ? (keyById.get(d.mediaId) ?? null) : null,
      lodging: d.lodging
        ? {
            name: d.lodging.name,
            photo: d.lodging.mediaId ? (keyById.get(d.lodging.mediaId) ?? null) : null,
          }
        : null,
    })),
    includes: inclusions.filter((i) => i.kind === 'include').map((i) => i.text),
    excludes: inclusions.filter((i) => i.kind === 'exclude').map((i) => i.text),
    faqs: faqs.map((f) => ({ question: f.question, answer: f.answer })),
    schedules: schedules.map((s) => toScheduleView(s, trip.basePrice ?? 0, today)),
  };
}
