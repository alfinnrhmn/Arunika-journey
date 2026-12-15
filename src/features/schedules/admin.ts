import { and, asc, count, desc, eq, inArray, isNull, ne, sql, type SQL } from 'drizzle-orm';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import type { Executor } from '../../server/db/codes';
import { bookings, tripSchedules, trips } from '../../server/db/schema';
import { todayInJakarta } from '../../lib/format';
import { cancelBookingWithin } from '../booking/cancel';
import { isBookingError } from '../booking/errors';
import { FEW_SEATS_THRESHOLD } from './seats';

/**
 * Pengelolaan Jadwal dan Kuota untuk dashboard (izin `jadwal.kelola`, diperiksa pemanggil). Semua perubahan satu
 * transaksi + audit (tanpa data pribadi).
 *
 * Aturan inti:
 *  - Kursi terisi (`seats_taken`) HANYA diubah `holdSeats`/`releaseSeats`. Mengubah kuota memakai satu UPDATE
 *    bersyarat (`seats_taken <= kuota baru`), bukan baca lalu tulis; status `full`/`open` ikut disesuaikan di
 *    pernyataan yang sama. CHECK di tabel tetap pagar terakhir.
 *  - Tanggal tidak bisa diubah bila jadwal sudah punya booking selain yang kedaluwarsa.
 *  - Membatalkan jadwal ditolak selama masih ada booking aktif (menunggu bayar, confirmed, perlu perhatian), kecuali
 *    pemanggil secara eksplisit meminta `cascade`: semua booking aktif ikut dibatalkan dalam transaksi yang sama,
 *    kursinya dilepas, pesertanya diberi tahu lewat email, dan uang yang sudah masuk diajukan refund PENUH ke Owner
 *    (kegagalan operator, bukan pelanggan). Satu booking yang tidak bisa dibatalkan (mis. bukti bayar belum
 *    diverifikasi) menggagalkan seluruhnya; tidak ada pembatalan setengah jalan.
 *    "Tutup booking" (closed) cukup untuk menghentikan pemesanan baru.
 *  - Transisi status: draft -> open (terbitkan); open/full -> closed (tutup); closed -> open/full (buka lagi);
 *    apa pun selain cancelled -> cancelled (batalkan). cancelled tidak berubah lagi.
 */
type Db = ReturnType<typeof getDb>;

export type ScheduleErrorCode =
  | 'invalid_input'
  | 'not_found'
  | 'trip_not_found'
  | 'invalid_state'
  | 'capacity_below_taken'
  | 'date_locked'
  | 'date_taken'
  | 'has_active_bookings'
  | 'payments_pending'
  | 'reason_required'
  | 'price_forbidden';

export class ScheduleError extends Error {
  readonly code: ScheduleErrorCode;
  readonly detail: Record<string, unknown>;
  constructor(code: ScheduleErrorCode, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ScheduleError';
    this.code = code;
    this.detail = detail;
  }
}
export const isScheduleError = (e: unknown): e is ScheduleError => e instanceof ScheduleError;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const CANCEL_REASON_MIN = 3;
export const CANCEL_REASON_MAX = 500;
export const MAX_CAPACITY = 500;
export const MAX_CUTOFF_DAYS = 60;
export const MAX_REPEAT = 53;
export const NOTE_MAX = 500;

// ------------------------------------------------------------------------------------------------
// Tanggal (kalender UTC, tidak terpengaruh zona waktu server)
// ------------------------------------------------------------------------------------------------

export function isIsoDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
export function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
const diffDays = (a: string, b: string) =>
  Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

// ------------------------------------------------------------------------------------------------
// Masukan form
// ------------------------------------------------------------------------------------------------

export type ScheduleFormInput = {
  capacity: number;
  minParticipants: number;
  bookingCutoffDays: number;
  /** null = ikut harga paket. */
  priceOverride: number | null;
  note: string | null;
};
export type CreateScheduleInput = ScheduleFormInput & {
  tripId: string;
  firstDate: string;
  /** Tanggal terakhir untuk pengulangan mingguan; null = satu tanggal. */
  repeatUntil: string | null;
  status: 'open' | 'draft';
};

const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function intField(
  raw: unknown,
  key: string,
  min: number,
  max: number,
  label: string,
  issues: Record<string, string>,
): number {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!/^\d{1,6}$/.test(s)) {
    issues[key] = `${label} harus berupa angka bulat`;
    return NaN;
  }
  const n = Number(s);
  if (n < min || n > max) {
    issues[key] = `${label} harus antara ${min} dan ${max}`;
    return NaN;
  }
  return n;
}

/** "Rp 1.250.000" atau "1250000" menjadi bilangan bulat; kosong menjadi null (ikut harga paket). */
export function parsePrice(raw: unknown, issues: Record<string, string>): number | null {
  const s = typeof raw === 'string' ? raw.replace(/rp/gi, '').replace(/[.\s]/g, '') : '';
  if (s === '') return null;
  if (!/^\d{1,12}$/.test(s)) {
    issues.harga =
      'Harga harus berupa angka rupiah bulat, atau kosongkan untuk mengikuti harga paket';
    return null;
  }
  const price = Number(s);
  if (price < 1) {
    issues.harga = 'Harga minimal Rp 1, atau kosongkan untuk mengikuti harga paket';
    return null;
  }
  return price;
}

/** Bidang kuota, minimal, tutup booking, harga, dan catatan (dipakai bersama oleh tambah dan ubah). */
export function parseScheduleFields(raw: Record<string, unknown>):
  | {
      ok: true;
      value: ScheduleFormInput;
    }
  | { ok: false; issues: Record<string, string> } {
  const issues: Record<string, string> = {};
  const capacity = intField(raw.kuota, 'kuota', 1, MAX_CAPACITY, 'Kuota', issues);
  const min = intField(raw.minimal, 'minimal', 1, MAX_CAPACITY, 'Minimal peserta', issues);
  const cutoff = intField(raw.tutup, 'tutup', 0, MAX_CUTOFF_DAYS, 'Tutup booking', issues);
  if (!issues.kuota && !issues.minimal && min > capacity) {
    issues.minimal = 'Minimal peserta tidak boleh melebihi kuota';
  }
  const priceOverride = parsePrice(raw.harga, issues);
  const note = text(raw.catatan, NOTE_MAX + 1);
  if (note.length > NOTE_MAX) issues.catatan = `Catatan maksimal ${NOTE_MAX} karakter`;
  if (Object.keys(issues).length > 0) return { ok: false, issues };
  return {
    ok: true,
    value: {
      capacity,
      minParticipants: min,
      bookingCutoffDays: cutoff,
      priceOverride,
      note: note || null,
    },
  };
}

export function parseCreateInput(
  raw: Record<string, unknown>,
  now: Date = new Date(),
): { ok: true; value: CreateScheduleInput } | { ok: false; issues: Record<string, string> } {
  const fields = parseScheduleFields(raw);
  const issues: Record<string, string> = fields.ok ? {} : { ...fields.issues };

  const tripId = text(raw.paket, 64);
  if (!UUID.test(tripId)) issues.paket = 'Pilih paket trip';

  const firstDate = text(raw.tanggal, 10);
  if (!isIsoDate(firstDate)) issues.tanggal = 'Isi tanggal berangkat yang valid';
  else if (firstDate < todayInJakarta(now))
    issues.tanggal = 'Tanggal berangkat tidak boleh di masa lalu';

  let repeatUntil: string | null = null;
  if (raw.jenis === 'mingguan') {
    const until = text(raw.sampai, 10);
    if (!isIsoDate(until)) issues.sampai = 'Isi tanggal akhir pengulangan yang valid';
    else if (isIsoDate(firstDate) && until < firstDate) {
      issues.sampai = 'Tanggal akhir tidak boleh sebelum tanggal berangkat pertama';
    } else if (isIsoDate(firstDate) && diffDays(firstDate, until) > (MAX_REPEAT - 1) * 7) {
      issues.sampai = `Pengulangan maksimal ${MAX_REPEAT} tanggal (satu tahun)`;
    } else repeatUntil = until;
  }

  const status = raw.status === 'draft' ? 'draft' : 'open';
  if (!fields.ok || Object.keys(issues).length > 0) return { ok: false, issues };
  return { ok: true, value: { ...fields.value, tripId, firstDate, repeatUntil, status } };
}

// ------------------------------------------------------------------------------------------------
// Membuat jadwal
// ------------------------------------------------------------------------------------------------

/**
 * Membuat satu jadwal atau serangkaian jadwal mingguan untuk satu paket Open Trip. Tanggal yang sudah punya jadwal
 * untuk paket yang sama dilewati (bukan galat); bila semuanya sudah ada, galat `invalid_input`. Tanggal kembali =
 * berangkat + (durasi paket - 1) hari.
 */
export async function createSchedules(
  db: Db,
  input: CreateScheduleInput & { actorId: string; priceLocked?: boolean },
  now: Date = new Date(),
) {
  if (input.priceLocked && input.priceOverride !== null) {
    throw new ScheduleError('price_forbidden', 'Hanya Owner yang dapat menetapkan harga khusus');
  }
  return db.transaction(async (tx) => {
    const [trip] = await tx
      .select({ id: trips.id, title: trips.title, durationDays: trips.durationDays })
      .from(trips)
      .where(and(eq(trips.id, input.tripId), eq(trips.type, 'open'), isNull(trips.deletedAt)));
    if (!trip) throw new ScheduleError('trip_not_found', 'Paket trip tidak ditemukan');
    if (input.firstDate < todayInJakarta(now)) {
      throw new ScheduleError('invalid_input', 'Tanggal berangkat tidak boleh di masa lalu', {
        issues: { tanggal: 'Tanggal berangkat tidak boleh di masa lalu' },
      });
    }

    const dates = [input.firstDate];
    if (input.repeatUntil) {
      for (
        let d = addDays(input.firstDate, 7);
        d <= input.repeatUntil && dates.length < MAX_REPEAT;
        d = addDays(d, 7)
      ) {
        dates.push(d);
      }
    }

    const created: { id: string; departureDate: string }[] = [];
    for (const date of dates) {
      const [row] = await tx
        .insert(tripSchedules)
        .values({
          tripId: trip.id,
          departureDate: date,
          returnDate: addDays(date, trip.durationDays - 1),
          capacity: input.capacity,
          minParticipants: input.minParticipants,
          bookingCutoffDays: input.bookingCutoffDays,
          priceOverride: input.priceOverride,
          status: input.status,
          note: input.note,
        })
        .onConflictDoNothing({ target: [tripSchedules.tripId, tripSchedules.departureDate] })
        .returning({ id: tripSchedules.id, departureDate: tripSchedules.departureDate });
      if (row) created.push(row);
    }
    if (created.length === 0) {
      throw new ScheduleError('invalid_input', 'Semua tanggal sudah punya jadwal untuk paket ini', {
        issues: { tanggal: 'Semua tanggal ini sudah punya jadwal untuk paket yang sama' },
      });
    }
    for (const c of created) {
      await writeAudit(tx, {
        actorId: input.actorId,
        action: 'schedule.created',
        entity: 'schedule',
        entityId: c.id,
        after: {
          tripId: trip.id,
          departureDate: c.departureDate,
          capacity: input.capacity,
          status: input.status,
          priceOverride: input.priceOverride,
        },
      });
    }
    return {
      created: created.length,
      skipped: dates.length - created.length,
      ids: created.map((c) => c.id),
    };
  });
}

// ------------------------------------------------------------------------------------------------
// Mengubah jadwal
// ------------------------------------------------------------------------------------------------

/**
 * Mengubah kuota, minimal peserta, batas tutup, harga khusus, catatan, dan (bila belum ada booking) tanggal.
 * Kuota tidak boleh di bawah kursi yang sudah terisi/ditahan (`capacity_below_taken`, `detail.seatsTaken`).
 */
export async function updateSchedule(
  db: Db,
  input: {
    id: string;
    actorId: string;
    departureDate?: string;
    priceLocked?: boolean;
  } & ScheduleFormInput,
) {
  return db.transaction(async (tx) => {
    if (!UUID.test(input.id)) throw new ScheduleError('not_found', 'Jadwal tidak ditemukan');
    const [before] = await tx
      .select()
      .from(tripSchedules)
      .where(eq(tripSchedules.id, input.id))
      .for('update');
    if (!before) throw new ScheduleError('not_found', 'Jadwal tidak ditemukan');
    if (before.status === 'cancelled') {
      throw new ScheduleError('invalid_state', 'Jadwal yang dibatalkan tidak dapat diubah', {
        status: before.status,
      });
    }
    if (input.priceLocked && input.priceOverride !== before.priceOverride) {
      throw new ScheduleError('price_forbidden', 'Hanya Owner yang dapat mengubah harga khusus');
    }
    if (input.capacity < before.seatsTaken) {
      throw new ScheduleError('capacity_below_taken', 'Kuota di bawah kursi yang sudah terisi', {
        seatsTaken: before.seatsTaken,
      });
    }

    let departureDate = before.departureDate;
    let returnDate = before.returnDate;
    if (input.departureDate && input.departureDate !== before.departureDate) {
      if (!isIsoDate(input.departureDate)) {
        throw new ScheduleError('invalid_input', 'Tanggal tidak valid', {
          issues: { tanggal: 'Isi tanggal berangkat yang valid' },
        });
      }
      const [booked] = await tx
        .select({ n: count() })
        .from(bookings)
        .where(and(eq(bookings.scheduleId, before.id), ne(bookings.status, 'expired')));
      if (Number(booked?.n ?? 0) > 0) {
        throw new ScheduleError('date_locked', 'Tanggal tidak bisa diubah setelah ada booking');
      }
      const [dup] = await tx
        .select({ id: tripSchedules.id })
        .from(tripSchedules)
        .where(
          and(
            eq(tripSchedules.tripId, before.tripId),
            eq(tripSchedules.departureDate, input.departureDate),
            ne(tripSchedules.id, before.id),
          ),
        );
      if (dup) throw new ScheduleError('date_taken', 'Paket ini sudah punya jadwal di tanggal itu');
      const span = diffDays(before.departureDate, before.returnDate);
      departureDate = input.departureDate;
      returnDate = addDays(departureDate, span);
    }

    const cap = input.capacity;
    const [after] = await tx
      .update(tripSchedules)
      .set({
        departureDate,
        returnDate,
        capacity: cap,
        minParticipants: input.minParticipants,
        bookingCutoffDays: input.bookingCutoffDays,
        priceOverride: input.priceOverride,
        note: input.note,
        // `full` dan `open` mengikuti sisa kursi di pernyataan yang sama (tidak baca lalu tulis).
        status: sql`case
          when ${tripSchedules.status} = 'full' and ${tripSchedules.seatsTaken} < ${cap} then 'open'::schedule_status
          when ${tripSchedules.status} = 'open' and ${tripSchedules.seatsTaken} >= ${cap} then 'full'::schedule_status
          else ${tripSchedules.status} end`,
      })
      .where(
        and(
          eq(tripSchedules.id, before.id),
          ne(tripSchedules.status, 'cancelled'),
          sql`${tripSchedules.seatsTaken} <= ${cap}`,
        ),
      )
      .returning();
    if (!after) {
      // Kursi bertambah di antara pemeriksaan dan pembaruan (kunci baris menutup ini; tetap dijaga).
      throw new ScheduleError('capacity_below_taken', 'Kuota di bawah kursi yang sudah terisi', {
        seatsTaken: before.seatsTaken,
      });
    }

    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'schedule.updated',
      entity: 'schedule',
      entityId: before.id,
      before: pick(before),
      after: pick(after),
    });
    return after;
  });
}

const pick = (s: typeof tripSchedules.$inferSelect) => ({
  departureDate: s.departureDate,
  capacity: s.capacity,
  minParticipants: s.minParticipants,
  bookingCutoffDays: s.bookingCutoffDays,
  priceOverride: s.priceOverride,
  status: s.status,
  note: s.note ? 'ada' : null,
});

// ------------------------------------------------------------------------------------------------
// Status
// ------------------------------------------------------------------------------------------------

export type ScheduleStatusAction = 'terbitkan' | 'tutup' | 'buka';

const ACTION: Record<
  ScheduleStatusAction,
  { from: (typeof tripSchedules.$inferSelect)['status'][]; label: string }
> = {
  terbitkan: { from: ['draft'], label: 'diterbitkan' },
  tutup: { from: ['open', 'full'], label: 'ditutup' },
  buka: { from: ['closed'], label: 'dibuka kembali' },
};

export async function changeScheduleStatus(
  db: Db,
  input: { id: string; actorId: string; action: ScheduleStatusAction },
) {
  const rule = Object.hasOwn(ACTION, input.action) ? ACTION[input.action] : undefined;
  if (!rule) throw new ScheduleError('invalid_state', 'Aksi tidak dikenal');
  return db.transaction(async (tx) => {
    if (!UUID.test(input.id)) throw new ScheduleError('not_found', 'Jadwal tidak ditemukan');
    const [s] = await tx
      .select()
      .from(tripSchedules)
      .where(eq(tripSchedules.id, input.id))
      .for('update');
    if (!s) throw new ScheduleError('not_found', 'Jadwal tidak ditemukan');
    if (!rule.from.includes(s.status)) {
      throw new ScheduleError('invalid_state', 'Status jadwal tidak mengizinkan aksi ini', {
        status: s.status,
      });
    }
    const next = input.action === 'tutup' ? 'closed' : s.seatsTaken >= s.capacity ? 'full' : 'open';
    await tx.update(tripSchedules).set({ status: next }).where(eq(tripSchedules.id, s.id));
    await writeAudit(tx, {
      actorId: input.actorId,
      action: `schedule.${input.action}`,
      entity: 'schedule',
      entityId: s.id,
      before: { status: s.status },
      after: { status: next },
    });
    return { status: next };
  });
}

const ACTIVE_BOOKING = ['pending_payment', 'confirmed', 'needs_attention'] as const;

/**
 * Membatalkan jadwal. Alasan wajib. Ditolak (`has_active_bookings`, `detail.active`) selama masih ada booking aktif;
 * kursi yang sudah terisi tidak disentuh.
 */
export async function cancelSchedule(
  db: Db,
  input: { id: string; actorId: string; reason: string; cascade?: boolean },
) {
  const reason = input.reason.trim();
  if (reason.length < CANCEL_REASON_MIN || reason.length > CANCEL_REASON_MAX) {
    throw new ScheduleError(
      'reason_required',
      'Alasan pembatalan wajib diisi (3 sampai 500 karakter)',
    );
  }
  return db.transaction(async (tx) => {
    if (!UUID.test(input.id)) throw new ScheduleError('not_found', 'Jadwal tidak ditemukan');
    const [s] = await tx
      .select()
      .from(tripSchedules)
      .where(eq(tripSchedules.id, input.id))
      .for('update');
    if (!s) throw new ScheduleError('not_found', 'Jadwal tidak ditemukan');
    if (s.status === 'cancelled') {
      throw new ScheduleError('invalid_state', 'Jadwal sudah dibatalkan', { status: s.status });
    }
    const active = await tx
      .select({ id: bookings.id })
      .from(bookings)
      .where(and(eq(bookings.scheduleId, s.id), inArray(bookings.status, [...ACTIVE_BOOKING])))
      .orderBy(asc(bookings.createdAt), asc(bookings.id))
      .for('update');
    if (active.length > 0 && !input.cascade) {
      throw new ScheduleError('has_active_bookings', 'Jadwal masih punya booking aktif', {
        active: active.length,
      });
    }
    let refundTotal = 0;
    for (const b of active) {
      try {
        const done = await cancelBookingWithin(tx, {
          bookingId: b.id,
          actorId: input.actorId,
          reason,
          mode: 'schedule',
        });
        refundTotal += done.refund;
      } catch (e) {
        if (isBookingError(e) && e.code === 'cancel_blocked') {
          throw new ScheduleError(
            'payments_pending',
            'Ada booking dengan bukti pembayaran yang belum diverifikasi. Putuskan dulu di Pembayaran.',
          );
        }
        throw e;
      }
    }
    await tx.update(tripSchedules).set({ status: 'cancelled' }).where(eq(tripSchedules.id, s.id));
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'schedule.cancelled',
      entity: 'schedule',
      entityId: s.id,
      before: { status: s.status },
      after: { status: 'cancelled', reason, cancelledBookings: active.length, refundTotal },
    });
    return { cancelledBookings: active.length, refundTotal };
  });
}

// ------------------------------------------------------------------------------------------------
// Baca: daftar dan detail
// ------------------------------------------------------------------------------------------------

export const SCHEDULE_TABS = [
  'semua',
  'terbuka',
  'hampir_penuh',
  'penuh',
  'draf',
  'ditutup',
] as const;
export type ScheduleTab = (typeof SCHEDULE_TABS)[number];
export const SCHEDULE_TAB_LABEL: Record<ScheduleTab, string> = {
  semua: 'Semua',
  terbuka: 'Terbuka',
  hampir_penuh: 'Hampir penuh',
  penuh: 'Penuh',
  draf: 'Draf',
  ditutup: 'Ditutup',
};
export const SCHEDULE_STATUS_LABEL = {
  draft: 'Draf',
  open: 'Terbuka',
  full: 'Penuh',
  closed: 'Ditutup',
  cancelled: 'Dibatalkan',
} as const;

export function parseScheduleTab(v: string | null | undefined): ScheduleTab {
  return (SCHEDULE_TABS as readonly string[]).includes(v ?? '') ? (v as ScheduleTab) : 'semua';
}

const fewSeats = sql`${tripSchedules.status} = 'open' and ${tripSchedules.capacity} - ${tripSchedules.seatsTaken} <= ${FEW_SEATS_THRESHOLD}`;

function tabWhere(tab: ScheduleTab): SQL | undefined {
  switch (tab) {
    case 'terbuka':
      return eq(tripSchedules.status, 'open');
    case 'hampir_penuh':
      return fewSeats;
    case 'penuh':
      return eq(tripSchedules.status, 'full');
    case 'draf':
      return eq(tripSchedules.status, 'draft');
    case 'ditutup':
      return inArray(tripSchedules.status, ['closed', 'cancelled']);
    default:
      return undefined;
  }
}

export interface ScheduleListFilters {
  tab?: ScheduleTab;
  /** Hanya satu paket. */
  tripId?: string;
  /** `lewat` = sudah berangkat (terbaru dulu); bawaan `mendatang`. */
  waktu?: 'mendatang' | 'lewat';
  page?: number;
  pageSize?: number;
  now?: Date;
}

export interface ScheduleListItem {
  id: string;
  tripId: string;
  tripTitle: string;
  durationDays: number;
  nights: number;
  departureDate: string;
  returnDate: string;
  capacity: number;
  seatsTaken: number;
  /** Harga per orang yang berlaku (harga jadwal menimpa harga paket). */
  price: number;
  priceOverridden: boolean;
  status: (typeof tripSchedules.$inferSelect)['status'];
}

export async function listSchedules(db: Executor, filters: ScheduleListFilters = {}) {
  const tab = filters.tab ?? 'semua';
  const today = todayInJakarta(filters.now);
  const past = filters.waktu === 'lewat';
  const pageSize = Math.min(Math.max(filters.pageSize ?? 50, 1), 100);
  const base: SQL[] = [
    past
      ? sql`${tripSchedules.departureDate} < ${today}`
      : sql`${tripSchedules.departureDate} >= ${today}`,
  ];
  if (filters.tripId && UUID.test(filters.tripId))
    base.push(eq(tripSchedules.tripId, filters.tripId));

  const where = and(...base, tabWhere(tab));
  const [totalRow] = await db.select({ n: count() }).from(tripSchedules).where(where);
  const total = Number(totalRow?.n ?? 0);
  const lastPage = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(Math.trunc(filters.page ?? 1) || 1, 1), lastPage);

  const rows = await db
    .select({
      id: tripSchedules.id,
      tripId: tripSchedules.tripId,
      tripTitle: trips.title,
      durationDays: trips.durationDays,
      nights: trips.nights,
      departureDate: tripSchedules.departureDate,
      returnDate: tripSchedules.returnDate,
      capacity: tripSchedules.capacity,
      seatsTaken: tripSchedules.seatsTaken,
      priceOverride: tripSchedules.priceOverride,
      basePrice: trips.basePrice,
      status: tripSchedules.status,
    })
    .from(tripSchedules)
    .innerJoin(trips, eq(trips.id, tripSchedules.tripId))
    .where(where)
    .orderBy(
      past ? desc(tripSchedules.departureDate) : asc(tripSchedules.departureDate),
      asc(trips.title),
    )
    .limit(pageSize)
    .offset((page - 1) * pageSize);

  const items: ScheduleListItem[] = rows.map((r) => ({
    id: r.id,
    tripId: r.tripId,
    tripTitle: r.tripTitle,
    durationDays: r.durationDays,
    nights: r.nights,
    departureDate: r.departureDate,
    returnDate: r.returnDate,
    capacity: r.capacity,
    seatsTaken: r.seatsTaken,
    price: r.priceOverride ?? r.basePrice ?? 0,
    priceOverridden: r.priceOverride !== null,
    status: r.status,
  }));

  // Hitungan per tab dan ringkasan, untuk rentang waktu dan paket yang sama (tab sendiri tidak memfilter).
  const baseWhere = and(...base);
  const [agg] = await db
    .select({
      semua: count(),
      terbuka: sql<number>`count(*) filter (where ${tripSchedules.status} = 'open')`,
      hampir: sql<number>`count(*) filter (where ${fewSeats})`,
      penuh: sql<number>`count(*) filter (where ${tripSchedules.status} = 'full')`,
      draf: sql<number>`count(*) filter (where ${tripSchedules.status} = 'draft')`,
      ditutup: sql<number>`count(*) filter (where ${tripSchedules.status} in ('closed','cancelled'))`,
      taken: sql<number>`coalesce(sum(${tripSchedules.seatsTaken}) filter (where ${tripSchedules.status} in ('open','full')), 0)`,
      cap: sql<number>`coalesce(sum(${tripSchedules.capacity}) filter (where ${tripSchedules.status} in ('open','full')), 0)`,
    })
    .from(tripSchedules)
    .where(baseWhere);
  const n = (v: unknown) => Number(v ?? 0);
  const counts: Record<ScheduleTab, number> = {
    semua: n(agg?.semua),
    terbuka: n(agg?.terbuka),
    hampir_penuh: n(agg?.hampir),
    penuh: n(agg?.penuh),
    draf: n(agg?.draf),
    ditutup: n(agg?.ditutup),
  };
  return {
    items,
    total,
    page,
    pageSize,
    counts,
    seatsTaken: n(agg?.taken),
    seatsCapacity: n(agg?.cap),
  };
}

/** Paket Open Trip yang bisa dijadwalkan (untuk pilihan di form dan filter). */
export async function listSchedulableTrips(db: Executor) {
  return db
    .select({
      id: trips.id,
      title: trips.title,
      durationDays: trips.durationDays,
      nights: trips.nights,
      basePrice: trips.basePrice,
      defaultCapacity: trips.defaultCapacity,
      meetingPoint: trips.meetingPoint,
    })
    .from(trips)
    .where(and(eq(trips.type, 'open'), isNull(trips.deletedAt)))
    .orderBy(asc(trips.title));
}

export interface ScheduleBookingRow {
  id: string;
  code: string;
  contactName: string;
  contactEmail: string;
  adults: number;
  children: number;
  seatCount: number;
  totalAmount: number;
  status: (typeof bookings.$inferSelect)['status'];
}

export async function getScheduleDetail(db: Executor, id: string) {
  if (!UUID.test(id)) return null;
  const [row] = await db
    .select({
      schedule: tripSchedules,
      tripTitle: trips.title,
      tripSlug: trips.slug,
      tripStatus: trips.status,
      durationDays: trips.durationDays,
      nights: trips.nights,
      basePrice: trips.basePrice,
      meetingPoint: trips.meetingPoint,
    })
    .from(tripSchedules)
    .innerJoin(trips, eq(trips.id, tripSchedules.tripId))
    .where(eq(tripSchedules.id, id));
  if (!row) return null;

  const list = await db
    .select({
      id: bookings.id,
      code: bookings.code,
      contactName: bookings.contactName,
      contactEmail: bookings.contactEmail,
      adults: bookings.adults,
      children: bookings.children,
      seatCount: bookings.seatCount,
      totalAmount: bookings.totalAmount,
      status: bookings.status,
    })
    .from(bookings)
    .where(eq(bookings.scheduleId, id))
    .orderBy(desc(bookings.createdAt));

  // Kursi menurut status booking: confirmed/selesai (pasti), pending (ditahan sampai batas bayar).
  const seats = (statuses: string[]) =>
    list.filter((b) => statuses.includes(b.status)).reduce((a, b) => a + b.seatCount, 0);
  return {
    ...row,
    bookings: list as ScheduleBookingRow[],
    seatBreakdown: {
      confirmed: seats(['confirmed', 'completed']),
      pending: seats(['pending_payment']),
    },
    activeBookings: list.filter((b) => (ACTIVE_BOOKING as readonly string[]).includes(b.status))
      .length,
    hasBookings: list.some((b) => b.status !== 'expired'),
  };
}
