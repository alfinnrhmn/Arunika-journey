import { and, desc, eq, ilike, inArray, isNull, or, type SQL } from 'drizzle-orm';
import type { Executor } from '../../server/db/codes';
import {
  bookings,
  destinations,
  posts,
  quoteRequests,
  tripSchedules,
  trips,
} from '../../server/db/schema';
import { can, type Ability, type Role } from '../../server/auth/permissions';
import { BOOKING_STATUS_LABEL, LISTED } from '../reservations/queries';
import { REQUEST_STATUS_LABEL } from '../quotes/admin';

/**
 * Pencarian global dashboard (kotak "Cari" di bilah atas). Hanya baca. Tiap kelompok hasil hanya dicari bila peran
 * punya izinnya (sama dengan halaman daftarnya), jadi Admin Ops tidak melihat hasil yang tidak boleh dibukanya.
 * Pencocokan ILIKE pada kolom yang sama dengan pencarian di halaman daftar masing-masing; hasil dibatasi per kelompok.
 */
export const SEARCH_MIN = 2;
export const SEARCH_MAX = 60;
export const SEARCH_PER_GROUP = 5;

export interface SearchItem {
  title: string;
  sub: string;
  href: string;
}

export interface SearchGroup {
  key: 'reservasi' | 'request' | 'paket' | 'destinasi' | 'post';
  label: string;
  /** Halaman daftar penuh untuk kata yang sama ("Lihat semua"). */
  all: string;
  items: SearchItem[];
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, '\\$&');

/** Teks pencarian yang dipakai (dipangkas dan dirapikan); kosong bila terlalu pendek. */
export function normalizeQuery(raw: string | null | undefined): string {
  const q = (raw ?? '').replace(/\s+/g, ' ').trim().slice(0, SEARCH_MAX);
  return q.length >= SEARCH_MIN ? q : '';
}

const q2 = (q: string) => encodeURIComponent(q);

export async function searchDashboard(
  db: Executor,
  role: Role,
  raw: string,
): Promise<SearchGroup[]> {
  const q = normalizeQuery(raw);
  if (!q) return [];
  const like = `%${escapeLike(q)}%`;
  const allowed = (a: Ability) => can(role, a);

  const jobs: Promise<SearchGroup | null>[] = [];

  if (allowed('reservasi.kelola')) {
    jobs.push(
      (async () => {
        const rows = await db
          .select({
            id: bookings.id,
            code: bookings.code,
            name: bookings.contactName,
            status: bookings.status,
            trip: trips.title,
          })
          .from(bookings)
          .leftJoin(tripSchedules, eq(tripSchedules.id, bookings.scheduleId))
          .leftJoin(trips, eq(trips.id, tripSchedules.tripId))
          .where(
            and(
              inArray(bookings.status, LISTED),
              or(
                ilike(bookings.code, like),
                ilike(bookings.contactName, like),
                ilike(bookings.contactEmail, like),
                ilike(bookings.contactPhone, like),
                ilike(trips.title, like),
              ) as SQL,
            ),
          )
          .orderBy(desc(bookings.createdAt))
          .limit(SEARCH_PER_GROUP);
        return {
          key: 'reservasi',
          label: 'Reservasi',
          all: `/dashboard/reservasi?q=${q2(q)}`,
          items: rows.map((r) => ({
            title: r.code,
            sub: [r.name, r.trip, BOOKING_STATUS_LABEL[r.status]].filter(Boolean).join(' · '),
            href: `/dashboard/reservasi/${r.id}`,
          })),
        };
      })(),
    );
  }

  if (allowed('request.kelola')) {
    jobs.push(
      (async () => {
        const rows = await db
          .select({
            id: quoteRequests.id,
            code: quoteRequests.code,
            name: quoteRequests.contactName,
            destination: quoteRequests.destination,
            status: quoteRequests.status,
          })
          .from(quoteRequests)
          .where(
            or(
              ilike(quoteRequests.code, like),
              ilike(quoteRequests.contactName, like),
              ilike(quoteRequests.contactEmail, like),
              ilike(quoteRequests.destination, like),
            ),
          )
          .orderBy(desc(quoteRequests.createdAt))
          .limit(SEARCH_PER_GROUP);
        return {
          key: 'request',
          label: 'Request Private Trip',
          all: `/dashboard/request?q=${q2(q)}`,
          items: rows.map((r) => ({
            title: r.code,
            sub: [r.name, r.destination, REQUEST_STATUS_LABEL[r.status]]
              .filter(Boolean)
              .join(' · '),
            href: `/dashboard/request/${r.id}`,
          })),
        };
      })(),
    );
  }

  if (allowed('paket.konten')) {
    jobs.push(
      (async () => {
        const rows = await db
          .select({
            id: trips.id,
            title: trips.title,
            type: trips.type,
            status: trips.status,
            destination: destinations.name,
          })
          .from(trips)
          .leftJoin(destinations, eq(destinations.id, trips.destinationId))
          .where(
            and(
              isNull(trips.deletedAt),
              or(ilike(trips.title, like), ilike(destinations.name, like)),
            ),
          )
          .orderBy(trips.title)
          .limit(SEARCH_PER_GROUP);
        return {
          key: 'paket',
          label: 'Paket Trip',
          all: `/dashboard/paket?q=${q2(q)}`,
          items: rows.map((r) => ({
            title: r.title,
            sub: [
              r.type === 'open' ? 'Open Trip' : 'Private Trip',
              r.destination,
              r.status === 'published' ? 'Terbit' : 'Draf',
            ]
              .filter(Boolean)
              .join(' · '),
            href: `/dashboard/paket/${r.id}`,
          })),
        };
      })(),
      (async () => {
        const rows = await db
          .select({
            id: destinations.id,
            name: destinations.name,
            region: destinations.region,
            status: destinations.status,
          })
          .from(destinations)
          .where(
            and(
              isNull(destinations.deletedAt),
              or(ilike(destinations.name, like), ilike(destinations.region, like)),
            ),
          )
          .orderBy(destinations.name)
          .limit(SEARCH_PER_GROUP);
        return {
          key: 'destinasi',
          label: 'Destinasi',
          all: `/dashboard/destinasi?q=${q2(q)}`,
          items: rows.map((r) => ({
            title: r.name,
            sub: [r.region, r.status === 'published' ? 'Terbit' : 'Draf']
              .filter(Boolean)
              .join(' · '),
            href: `/dashboard/destinasi/${r.id}`,
          })),
        };
      })(),
    );
  }

  if (allowed('konten.kelola')) {
    jobs.push(
      (async () => {
        const rows = await db
          .select({ id: posts.id, title: posts.title, status: posts.status, slug: posts.slug })
          .from(posts)
          .where(
            and(isNull(posts.deletedAt), or(ilike(posts.title, like), ilike(posts.slug, like))),
          )
          .orderBy(desc(posts.updatedAt))
          .limit(SEARCH_PER_GROUP);
        const LABEL = {
          draft: 'Draf',
          scheduled: 'Terjadwal',
          published: 'Terbit',
          archived: 'Arsip',
        } as const;
        return {
          key: 'post',
          label: 'Post',
          all: `/dashboard/journal?q=${q2(q)}`,
          items: rows.map((r) => ({
            title: r.title,
            sub: `/journal/${r.slug} · ${LABEL[r.status]}`,
            href: `/dashboard/journal/${r.id}`,
          })),
        };
      })(),
    );
  }

  const groups = await Promise.all(jobs);
  return groups.filter((g): g is SearchGroup => !!g && g.items.length > 0);
}
