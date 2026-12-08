import { and, asc, count, eq, inArray, isNull, sql } from 'drizzle-orm';
import { todayInJakarta } from '../../lib/format';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import type { Executor } from '../../server/db/codes';
import { scheduleWaitlist, trips } from '../../server/db/schema';
import { queueEmail } from '../../server/outbox';
import { csvCell, wibStamp } from '../audit/log';
import { contactSchema } from '../booking/schemas';
import {
  readUnsubscribeToken,
  unsubscribePath,
  unsubscribeSecret,
  unsubscribeToken,
} from './unsubscribe';

type Db = ReturnType<typeof getDb>;

/**
 * Waitlist "Beri tahu saya" (tabel `schedule_waitlist`): pelanggan meninggalkan email di halaman Open Trip yang sedang
 * tidak punya jadwal yang bisa dipesan, lalu diberi tahu SEKALI begitu ada jadwal yang bisa dipesan. Aturan bisnis:
 *  - Tidak menahan kursi dan tidak menjanjikan tempat: pemberitahuan dikirim ke semua pendaftar (urut waktu daftar),
 *    lalu kursi tetap dikunci atomik di alur booking biasa (yang bayar duluan yang dapat).
 *  - Persetujuan wajib (`consent_at`). Satu baris per paket per email (unik, huruf kecil). Mendaftar lagi setelah pernah
 *    diberi tahu mengaktifkan ulang pemberitahuan. Hasil SELALU sama ("terdaftar"), jadi formulir tidak membocorkan
 *    apakah sebuah email sudah terdaftar. Tidak ada email konfirmasi saat mendaftar: siapa pun yang mengetik email orang
 *    lain hanya memicu satu pemberitahuan nanti, bukan email langsung.
 *  - Paling banyak `MAX_ACTIVE_PER_EMAIL` pendaftaran aktif per email (pagar penyalahgunaan).
 *  - Pendaftaran hanya diterima bila paket memang sedang tanpa jadwal yang bisa dipesan (definisi yang sama dengan
 *    halaman trip). Penyapu memakai definisi yang lebih ketat (memperhitungkan batas pesan) agar pemberitahuan tidak
 *    dikirim untuk jadwal yang sebenarnya sudah tidak bisa dipesan.
 *  - Email pemberitahuan membawa tautan berhenti bertanda tangan (lihat unsubscribe.ts); pelanggan menghapus sendiri
 *    pendaftarannya lewat halaman /beri-tahu/berhenti. Staf juga bisa menghapus dan mengekspor CSV di Ubah Paket.
 *  - Audit tanpa email (data pribadi).
 */
export const MAX_ACTIVE_PER_EMAIL = 10;

export type WaitlistErrorCode =
  'trip_not_found' | 'email_invalid' | 'consent_required' | 'schedule_open' | 'too_many';

export class WaitlistError extends Error {
  constructor(
    readonly code: WaitlistErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'WaitlistError';
  }
}

/** Paket punya jadwal yang tampil bisa dipesan di halaman trip (terbuka, masih ada kursi, belum berangkat). */
const publicBookable = (today: string) => sql`exists (
  select 1 from trip_schedules s
  where s.trip_id = "trips"."id" and s.status = 'open' and s.seats_taken < s.capacity
    and s.departure_date >= ${today}::date)`;

/** Ketat: juga belum lewat batas pesan (H-n), sama dengan `bookability` di alur booking. */
const strictlyBookable = (today: string) => sql`exists (
  select 1 from trip_schedules s
  where s.trip_id = "trips"."id" and s.status = 'open' and s.seats_taken < s.capacity
    and s.departure_date - s.booking_cutoff_days >= ${today}::date)`;

export async function joinWaitlist(
  db: Db,
  input: { slug: string; email: string; consent: boolean },
  now: Date = new Date(),
): Promise<{ status: 'joined' }> {
  const email = contactSchema.shape.email.safeParse(input.email);
  if (!email.success) throw new WaitlistError('email_invalid', 'Format email belum benar');
  if (!input.consent) throw new WaitlistError('consent_required', 'Persetujuan wajib dicentang');
  const today = todayInJakarta(now);

  return db.transaction(async (tx) => {
    const [trip] = await tx
      .select({ id: trips.id, open: sql<boolean>`${publicBookable(today)}` })
      .from(trips)
      .where(
        and(
          eq(trips.slug, input.slug),
          eq(trips.type, 'open'),
          eq(trips.status, 'published'),
          isNull(trips.deletedAt),
        ),
      );
    if (!trip) throw new WaitlistError('trip_not_found', 'Paket tidak ditemukan');
    if (trip.open)
      throw new WaitlistError('schedule_open', 'Paket ini sedang punya jadwal terbuka');

    // Kunci per email agar dua kiriman bersamaan tidak melampaui batas aktif atau bentrok unik.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`waitlist:${email.data}`}))`);
    const [existing] = await tx
      .select({ id: scheduleWaitlist.id, notifiedAt: scheduleWaitlist.notifiedAt })
      .from(scheduleWaitlist)
      .where(
        and(
          eq(scheduleWaitlist.tripId, trip.id),
          sql`lower(${scheduleWaitlist.email}) = ${email.data}`,
        ),
      );
    if (existing && !existing.notifiedAt) return { status: 'joined' as const };

    const [active] = await tx
      .select({ n: count() })
      .from(scheduleWaitlist)
      .where(
        and(
          sql`lower(${scheduleWaitlist.email}) = ${email.data}`,
          isNull(scheduleWaitlist.notifiedAt),
        ),
      );
    if ((active?.n ?? 0) >= MAX_ACTIVE_PER_EMAIL) {
      throw new WaitlistError('too_many', 'Terlalu banyak pendaftaran aktif untuk email ini');
    }

    if (existing) {
      await tx
        .update(scheduleWaitlist)
        .set({ consentAt: now, notifiedAt: null })
        .where(eq(scheduleWaitlist.id, existing.id));
    } else {
      await tx
        .insert(scheduleWaitlist)
        .values({ tripId: trip.id, email: email.data, consentAt: now });
    }
    await writeAudit(tx, {
      actorId: null,
      action: 'waitlist.joined',
      entity: 'trip',
      entityId: trip.id,
      after: { renewed: !!existing },
    });
    return { status: 'joined' as const };
  });
}

/**
 * Penyapu (idempotent, aman paralel lewat SKIP LOCKED): pendaftar yang belum diberi tahu pada paket yang SEKARANG punya
 * jadwal yang bisa dipesan menerima satu email, urut waktu daftar, lalu ditandai `notified_at`. Dipanggil housekeeping.
 */
export async function notifyWaitlist(db: Db, now: Date = new Date(), batch = 200) {
  const today = todayInJakarta(now);
  const secret = unsubscribeSecret();
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({
        id: scheduleWaitlist.id,
        email: scheduleWaitlist.email,
        title: trips.title,
        slug: trips.slug,
      })
      .from(scheduleWaitlist)
      .innerJoin(trips, eq(trips.id, scheduleWaitlist.tripId))
      .where(
        and(
          isNull(scheduleWaitlist.notifiedAt),
          eq(trips.type, 'open'),
          eq(trips.status, 'published'),
          isNull(trips.deletedAt),
          strictlyBookable(today),
        ),
      )
      .orderBy(asc(scheduleWaitlist.createdAt), asc(scheduleWaitlist.id))
      .limit(batch)
      .for('update', { of: scheduleWaitlist, skipLocked: true });
    for (const r of rows) {
      await queueEmail(tx, {
        template: 'waitlist_schedule_open',
        to: r.email,
        payload: {
          paket: r.title,
          link: `/trips/${r.slug}#pesan`,
          unsubscribe: unsubscribePath(unsubscribeToken(r.id, secret)),
        },
      });
    }
    if (rows.length > 0) {
      await tx
        .update(scheduleWaitlist)
        .set({ notifiedAt: now })
        .where(
          inArray(
            scheduleWaitlist.id,
            rows.map((r) => r.id),
          ),
        );
    }
    return { notified: rows.length };
  });
}

/** Jumlah pendaftar yang masih menunggu per paket (untuk dashboard); tanpa email. */
export async function waitingCounts(db: Executor): Promise<Map<string, number>> {
  const rows = await db
    .select({ tripId: scheduleWaitlist.tripId, n: count() })
    .from(scheduleWaitlist)
    .where(isNull(scheduleWaitlist.notifiedAt))
    .groupBy(scheduleWaitlist.tripId);
  return new Map(rows.map((r) => [r.tripId, r.n]));
}

export interface WaitlistEntry {
  id: string;
  email: string;
  createdAt: Date;
  notifiedAt: Date | null;
}

/** Pendaftar satu paket untuk staf (menunggu dulu, lalu urut waktu daftar). Email hanya tampil di dashboard. */
export async function listWaitlist(
  db: Executor,
  tripId: string,
  limit = 200,
): Promise<{ items: WaitlistEntry[]; total: number; waiting: number }> {
  const [items, [totals]] = await Promise.all([
    db
      .select({
        id: scheduleWaitlist.id,
        email: scheduleWaitlist.email,
        createdAt: scheduleWaitlist.createdAt,
        notifiedAt: scheduleWaitlist.notifiedAt,
      })
      .from(scheduleWaitlist)
      .where(eq(scheduleWaitlist.tripId, tripId))
      .orderBy(
        sql`${scheduleWaitlist.notifiedAt} is not null`,
        asc(scheduleWaitlist.createdAt),
        asc(scheduleWaitlist.id),
      )
      .limit(limit),
    db
      .select({
        total: count(),
        waiting: sql<number>`count(*) filter (where ${scheduleWaitlist.notifiedAt} is null)::int`,
      })
      .from(scheduleWaitlist)
      .where(eq(scheduleWaitlist.tripId, tripId)),
  ]);
  return { items, total: totals?.total ?? 0, waiting: Number(totals?.waiting ?? 0) };
}

/**
 * Staf menghapus satu pendaftar (mis. pelanggan minta berhenti diberi tahu lewat WhatsApp/email). Hanya baris milik
 * paket itu; audit tanpa email. Mengembalikan false bila baris sudah tidak ada.
 */
export async function removeWaitlistEntry(
  db: Db,
  input: { tripId: string; entryId: string; actorId: string },
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [gone] = await tx
      .delete(scheduleWaitlist)
      .where(and(eq(scheduleWaitlist.id, input.entryId), eq(scheduleWaitlist.tripId, input.tripId)))
      .returning({ notifiedAt: scheduleWaitlist.notifiedAt });
    if (!gone) return false;
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'waitlist.removed',
      entity: 'trip',
      entityId: input.tripId,
      before: { notified: gone.notifiedAt !== null },
    });
    return true;
  });
}

// ------------------------------------------------------------------------------------------------
// Berhenti lewat tautan email
// ------------------------------------------------------------------------------------------------

export type UnsubscribeLookup =
  { status: 'invalid' } | { status: 'gone' } | { status: 'found'; tripTitle: string };

/** Untuk halaman konfirmasi: token sah dan pendaftarannya masih ada? Email tidak dikembalikan. */
export async function lookupUnsubscribe(
  db: Executor,
  token: string,
  secret: string = unsubscribeSecret(),
): Promise<UnsubscribeLookup> {
  const id = readUnsubscribeToken(token, secret);
  if (!id) return { status: 'invalid' };
  const [row] = await db
    .select({ title: trips.title })
    .from(scheduleWaitlist)
    .innerJoin(trips, eq(trips.id, scheduleWaitlist.tripId))
    .where(eq(scheduleWaitlist.id, id));
  return row ? { status: 'found', tripTitle: row.title } : { status: 'gone' };
}

/**
 * Pelanggan berhenti: baris pendaftar dihapus (bukan sekadar ditandai), sehingga emailnya tidak disimpan lagi.
 * `gone` bila sudah dihapus sebelumnya (klik dua kali, staf sudah menghapus); audit tanpa email.
 */
export async function unsubscribeWaitlist(
  db: Db,
  token: string,
  secret: string = unsubscribeSecret(),
): Promise<'invalid' | 'gone' | 'removed'> {
  const id = readUnsubscribeToken(token, secret);
  if (!id) return 'invalid';
  return db.transaction(async (tx) => {
    const [gone] = await tx
      .delete(scheduleWaitlist)
      .where(eq(scheduleWaitlist.id, id))
      .returning({ tripId: scheduleWaitlist.tripId, notifiedAt: scheduleWaitlist.notifiedAt });
    if (!gone) return 'gone' as const;
    await writeAudit(tx, {
      actorId: null,
      action: 'waitlist.unsubscribed',
      entity: 'trip',
      entityId: gone.tripId,
      before: { notified: gone.notifiedAt !== null },
    });
    return 'removed' as const;
  });
}

// ------------------------------------------------------------------------------------------------
// Ekspor CSV
// ------------------------------------------------------------------------------------------------

/** Batas baris ekspor per paket. */
export const WAITLIST_EXPORT_MAX = 5000;

/** CSV pendaftar satu paket (urutan sama dengan daftar di dashboard). Sel rumus dinetralkan. */
export function waitlistCsv(items: WaitlistEntry[]): string {
  const head = ['Email', 'Status', 'Daftar (WIB)', 'Diberi tahu (WIB)'];
  const lines = [head.map(csvCell).join(',')];
  for (const w of items) {
    lines.push(
      [
        w.email,
        w.notifiedAt ? 'Sudah diberi tahu' : 'Menunggu',
        wibStamp(w.createdAt),
        w.notifiedAt ? wibStamp(w.notifiedAt) : '',
      ]
        .map(csvCell)
        .join(','),
    );
  }
  // BOM agar Excel membaca UTF-8; CRLF sesuai RFC 4180.
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

/** Ringkasan daftar tunggu per paket untuk Kotak Masuk (angka saja). */
export async function waitlistOverview(db: Executor) {
  const rows = await db
    .select({
      tripId: scheduleWaitlist.tripId,
      title: trips.title,
      total: count(),
      waiting: sql<number>`count(*) filter (where ${scheduleWaitlist.notifiedAt} is null)::int`,
    })
    .from(scheduleWaitlist)
    .innerJoin(trips, eq(trips.id, scheduleWaitlist.tripId))
    .groupBy(scheduleWaitlist.tripId, trips.title)
    .orderBy(sql`count(*) desc`, asc(trips.title));
  const items = rows.map((r) => ({ ...r, total: Number(r.total), waiting: Number(r.waiting) }));
  return {
    items,
    total: items.reduce((a, r) => a + r.total, 0),
    waiting: items.reduce((a, r) => a + r.waiting, 0),
  };
}

/** Pendaftar semua paket (atau satu paket), menunggu dulu. Halaman menampilkan email tersamar. */
export async function listAllWaitlist(db: Executor, tripId?: string, limit = 200) {
  return db
    .select({
      id: scheduleWaitlist.id,
      email: scheduleWaitlist.email,
      tripTitle: trips.title,
      createdAt: scheduleWaitlist.createdAt,
      notifiedAt: scheduleWaitlist.notifiedAt,
    })
    .from(scheduleWaitlist)
    .innerJoin(trips, eq(trips.id, scheduleWaitlist.tripId))
    .where(tripId ? eq(scheduleWaitlist.tripId, tripId) : undefined)
    .orderBy(sql`${scheduleWaitlist.notifiedAt} is not null`, asc(scheduleWaitlist.createdAt))
    .limit(limit);
}
