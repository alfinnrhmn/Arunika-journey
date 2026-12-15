import { and, asc, count, eq, inArray, sql } from 'drizzle-orm';
import type { Executor } from '../../server/db/codes';
import { todayInJakarta } from '../../lib/format';
import { bookings, payments, quoteRequests, tripSchedules } from '../../server/db/schema';
import { FEW_SEATS_THRESHOLD } from '../schedules/seats';

/**
 * Angka untuk halaman Ringkasan dashboard: hanya hitungan yang menuntut tindakan staf. Pemeriksaan izin dilakukan
 * halaman (kartu hanya diminta bila perannya boleh membuka halaman tujuannya); fungsi ini murni membaca.
 */
export interface RequestWorkload {
  /** Pending Review: belum ada yang mulai menyusun. */
  baru: number;
  /** Disetujui pelanggan, menunggu admin membuat booking dan tagihan DP. */
  siapBooking: number;
  /** Pelanggan meminta revisi: menunggu versi proposal baru. */
  revisi: number;
}

export async function requestWorkload(db: Executor): Promise<RequestWorkload> {
  const rows = await db
    .select({ status: quoteRequests.status, n: count() })
    .from(quoteRequests)
    .where(inArray(quoteRequests.status, ['pending_review', 'approved', 'revision_requested']))
    .groupBy(quoteRequests.status);
  const n = (s: string) => Number(rows.find((r) => r.status === s)?.n ?? 0);
  return {
    baru: n('pending_review'),
    siapBooking: n('approved'),
    revisi: n('revision_requested'),
  };
}

/** Booking (Open dan Private Trip) yang menunggu DP, termasuk yang buktinya sedang diperiksa. */
export async function countAwaitingDeposit(db: Executor): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(bookings)
    .where(eq(bookings.status, 'pending_payment'));
  return Number(row?.n ?? 0);
}

/** Jadwal terbuka mendatang yang sisa kursinya tinggal sedikit (1 sampai FEW_SEATS_THRESHOLD); jadwal penuh tidak dihitung. */
export async function countAlmostFullSchedules(
  db: Executor,
  now: Date = new Date(),
): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(tripSchedules)
    .where(
      and(
        eq(tripSchedules.status, 'open'),
        sql`${tripSchedules.departureDate} >= ${todayInJakarta(now)}`,
        sql`${tripSchedules.capacity} - ${tripSchedules.seatsTaken} between 1 and ${FEW_SEATS_THRESHOLD}`,
      ),
    );
  return Number(row?.n ?? 0);
}

export interface BalanceWorkload {
  /** Booking Confirmed yang pelunasannya belum selesai dan belum lewat batas. */
  belumLunas: number;
  /** Sudah melewati batas pelunasan. */
  lewatTempo: number;
  /** Bukti pelunasan menunggu verifikasi (juga tampil di antrean Pembayaran). */
  menungguVerifikasi: number;
}

export async function balanceWorkload(db: Executor): Promise<BalanceWorkload> {
  const rows = await db
    .select({ s: bookings.balanceStatus, n: count() })
    .from(bookings)
    .where(
      and(eq(bookings.status, 'confirmed'), inArray(bookings.balanceStatus, ['due', 'overdue'])),
    )
    .groupBy(bookings.balanceStatus);
  const n = (k: string) => Number(rows.find((r) => r.s === k)?.n ?? 0);
  const [proof] = await db
    .select({ n: count() })
    .from(payments)
    .where(and(eq(payments.kind, 'balance'), eq(payments.status, 'needs_verification')));
  return {
    belumLunas: n('due'),
    lewatTempo: n('overdue'),
    menungguVerifikasi: Number(proof?.n ?? 0),
  };
}

/** Status booking yang dihitung sebagai reservasi (bukan draf, kedaluwarsa, batal, atau refund). */
const RESERVED = ['pending_payment', 'confirmed', 'completed', 'needs_attention'] as const;

/**
 * Reservasi Open Trip bulan kalender ini, dan bulan sebelumnya HANYA sampai tanggal yang sama (WIB). Membandingkan
 * dengan sebulan penuh membuat awal bulan selalu terlihat anjlok.
 */
export async function monthlyReservations(db: Executor, now: Date = new Date()) {
  const today = todayInJakarta(now);
  const month = today.slice(0, 7);
  const day = today.slice(8, 10);
  const [y, m] = month.split('-').map(Number) as [number, number];
  const previous = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
  const bucket = sql<string>`to_char(${bookings.createdAt} at time zone 'Asia/Jakarta', 'YYYY-MM')`;
  const rows = await db
    .select({ bulan: bucket, n: count() })
    .from(bookings)
    .where(
      and(
        eq(bookings.type, 'open'),
        inArray(bookings.status, [...RESERVED]),
        sql`(${bucket} = ${month} or (${bucket} = ${previous} and to_char(${bookings.createdAt} at time zone 'Asia/Jakarta', 'DD') <= ${day}))`,
      ),
    )
    .groupBy(sql`1`);
  const n = (k: string) => Number(rows.find((r) => r.bulan === k)?.n ?? 0);
  return { bulanIni: n(month), bulanLalu: n(previous) };
}

/** Permintaan Private Trip yang masih berjalan (belum jadi booking, ditolak, atau kedaluwarsa). */
export async function countActiveRequests(db: Executor): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(quoteRequests)
    .where(
      inArray(quoteRequests.status, [
        'pending_review',
        'in_progress',
        'proposal_sent',
        'approved',
        'revision_requested',
      ]),
    );
  return Number(row?.n ?? 0);
}

/** Permintaan Pending Review yang paling lama menunggu. */
export async function oldestPendingRequest(db: Executor) {
  const [row] = await db
    .select({ code: quoteRequests.code, createdAt: quoteRequests.createdAt })
    .from(quoteRequests)
    .where(eq(quoteRequests.status, 'pending_review'))
    .orderBy(asc(quoteRequests.createdAt))
    .limit(1);
  return row ?? null;
}

/** Panjang satu "minggu" pada grafik Ringkasan: W1 = tanggal 1-7, W2 = 8-14, dan seterusnya (W5 = 29 sampai akhir bulan). */
const WEEK_DAYS = 7;

/**
 * Reservasi per minggu dalam bulan kalender berjalan (tanggal WIB), diberi label W1, W2, ... Minggu yang belum
 * datang atau tanpa reservasi bernilai 0; `current` menandai minggu yang memuat hari ini.
 */
export async function weeklyReservations(db: Executor, now: Date = new Date()) {
  const today = todayInJakarta(now);
  const month = today.slice(0, 7);
  const [y, m] = month.split('-').map(Number) as [number, number];
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const weeks = Math.ceil(daysInMonth / WEEK_DAYS);
  const currentWeek = Math.floor((Number(today.slice(8, 10)) - 1) / WEEK_DAYS) + 1;

  const local = sql`${bookings.createdAt} at time zone 'Asia/Jakarta'`;
  const week = sql<number>`((extract(day from ${local})::int - 1) / ${WEEK_DAYS}) + 1`;
  const rows = await db
    .select({ minggu: week, n: count() })
    .from(bookings)
    .where(
      and(
        // Sama dengan kartu "Reservasi Open Trip" (monthlyReservations): angka grafik dan kartu harus cocok.
        eq(bookings.type, 'open'),
        inArray(bookings.status, [...RESERVED]),
        sql`to_char(${local}, 'YYYY-MM') = ${month}`,
      ),
    )
    .groupBy(sql`1`);
  return Array.from({ length: weeks }, (_, i) => ({
    label: `W${i + 1}`,
    n: Number(rows.find((r) => Number(r.minggu) === i + 1)?.n ?? 0),
    current: i + 1 === currentWeek,
  }));
}
