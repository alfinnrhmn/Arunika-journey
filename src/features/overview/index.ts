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

/** Nomor minggu ISO dari tanggal kalender YYYY-MM-DD. */
export function isoWeek(day: string): number {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 3 - ((d.getUTCDay() + 6) % 7)); // Kamis pada minggu yang sama
  const jan1 = Date.UTC(d.getUTCFullYear(), 0, 1);
  return Math.floor((d.getTime() - jan1) / (7 * 86_400_000)) + 1;
}

/** Reservasi per minggu (Senin sampai Minggu, WIB), urut lama ke baru; minggu tanpa reservasi bernilai 0. */
export async function weeklyReservations(db: Executor, weeks = 8, now: Date = new Date()) {
  const today = new Date(`${todayInJakarta(now)}T00:00:00Z`);
  const monday = today.getTime() - ((today.getUTCDay() + 6) % 7) * 86_400_000;
  const starts = Array.from({ length: weeks }, (_, i) =>
    new Date(monday - (weeks - 1 - i) * 7 * 86_400_000).toISOString().slice(0, 10),
  );
  const bucket = sql<string>`to_char(date_trunc('week', ${bookings.createdAt} at time zone 'Asia/Jakarta'), 'YYYY-MM-DD')`;
  const rows = await db
    .select({ minggu: bucket, n: count() })
    .from(bookings)
    .where(and(inArray(bookings.status, [...RESERVED]), sql`${bucket} >= ${starts[0]}`))
    .groupBy(sql`1`);
  return starts.map((start) => ({
    label: `W${isoWeek(start)}`,
    n: Number(rows.find((r) => r.minggu === start)?.n ?? 0),
  }));
}
