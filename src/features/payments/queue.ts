import { and, asc, count, desc, eq, inArray, sql } from 'drizzle-orm';
import { todayInJakarta } from '../../lib/format';
import type { Executor } from '../../server/db/codes';
import {
  bookingParticipants,
  bookings,
  media,
  payments,
  proposals,
  refunds,
  quoteRequests,
  tripSchedules,
  trips,
  users,
} from '../../server/db/schema';

/**
 * Antrean verifikasi pembayaran untuk dashboard (DB-04). Hanya dibaca oleh staf yang berizin
 * `pembayaran.verifikasi`; pemeriksaan izin dilakukan pemanggil (halaman dan endpoint), bukan di sini.
 * Keputusan (setujui/tolak) memakai `approvePayment`/`rejectPayment` dari domain booking.
 */
export type QueueTab = 'verifikasi' | 'terverifikasi' | 'ditolak' | 'semua' | 'riwayat';

export interface PaymentQueueItem {
  id: string;
  status: (typeof payments.$inferSelect)['status'];
  kind: (typeof payments.$inferSelect)['kind'];
  amount: number;
  /** Kapan bukti masuk antrean (pembayaran dibuat/diperbarui). */
  submittedAt: Date;
  decidedAt: Date | null;
  bookingId: string;
  code: string;
  bookingStatus: (typeof bookings.$inferSelect)['status'];
  /** Keadaan sisa tagihan booking (kosong bila tidak ada); `paid` = booking sudah lunas. */
  balanceStatus: (typeof bookings.$inferSelect)['balanceStatus'];
  contactName: string;
  seatCount: number;
  totalAmount: number;
  tripTitle: string;
  departureDate: string;
  hasProof: boolean;
}

/** Status yang tampil di tiap tab. Antrean berisi yang menunggu keputusan; riwayat berisi yang sudah diputuskan. */
const TAB_STATUSES = {
  verifikasi: ['needs_verification'],
  terverifikasi: ['paid'],
  ditolak: ['rejected'],
  semua: ['needs_verification', 'paid', 'rejected', 'refunded', 'partially_refunded'],
  riwayat: ['paid', 'rejected', 'refunded', 'partially_refunded'],
} as const;

export async function listPayments(
  db: Executor,
  tab: QueueTab,
  limit = 50,
): Promise<PaymentQueueItem[]> {
  const rows = await db
    .select({
      id: payments.id,
      status: payments.status,
      kind: payments.kind,
      amount: payments.amount,
      updatedAt: payments.updatedAt,
      // Waktu unggah bukti; `updatedAt` berubah lagi saat pembayaran diputuskan.
      proofAt: media.createdAt,
      verifiedAt: payments.verifiedAt,
      proofMediaId: payments.proofMediaId,
      bookingId: bookings.id,
      code: bookings.code,
      bookingStatus: bookings.status,
      balanceStatus: bookings.balanceStatus,
      contactName: bookings.contactName,
      seatCount: bookings.seatCount,
      totalAmount: bookings.totalAmount,
      // Private Trip tidak punya jadwal atau trip: judul dan tanggal dari permintaan lewat proposal.
      tripTitle: sql<string>`coalesce(${trips.title}, 'Private Trip ' || coalesce(${quoteRequests.destination}, ''))`,
      departureDate: sql<string>`coalesce(${tripSchedules.departureDate}::text, ${quoteRequests.startDate}::text, '')`,
    })
    .from(payments)
    .innerJoin(bookings, eq(bookings.id, payments.bookingId))
    .leftJoin(tripSchedules, eq(tripSchedules.id, bookings.scheduleId))
    .leftJoin(trips, eq(trips.id, tripSchedules.tripId))
    .leftJoin(proposals, eq(proposals.id, bookings.proposalId))
    .leftJoin(quoteRequests, eq(quoteRequests.id, proposals.quoteRequestId))
    .leftJoin(media, eq(media.id, payments.proofMediaId))
    .where(inArray(payments.status, [...TAB_STATUSES[tab]]))
    // Antrean: yang paling lama menunggu di atas (FIFO). Riwayat: yang terbaru di atas.
    .orderBy(
      tab === 'verifikasi'
        ? asc(sql`coalesce(${media.createdAt}, ${payments.updatedAt})`)
        : desc(payments.updatedAt),
    )
    .limit(limit);

  return rows.map((r) => ({
    id: r.id,
    status: r.status,
    kind: r.kind,
    amount: r.amount,
    submittedAt: r.proofAt ?? r.updatedAt,
    decidedAt: r.verifiedAt,
    bookingId: r.bookingId,
    code: r.code,
    bookingStatus: r.bookingStatus,
    balanceStatus: r.balanceStatus,
    contactName: r.contactName,
    seatCount: r.seatCount,
    totalAmount: r.totalAmount,
    tripTitle: r.tripTitle,
    departureDate: r.departureDate,
    hasProof: !!r.proofMediaId,
  }));
}

/** Jumlah yang menunggu verifikasi (lencana menu dan KPI Ringkasan). */
export async function countAwaitingVerification(db: Executor): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(payments)
    .where(eq(payments.status, 'needs_verification'));
  return row?.n ?? 0;
}

export interface PaymentReview {
  payment: PaymentQueueItem & { method: string | null };
  booking: {
    contactEmail: string;
    contactPhone: string;
    adults: number;
    children: number;
    priceLines: (typeof bookings.$inferSelect)['priceLines'];
    dpPercent: number;
    dpAmount: number;
    holdExpiresAt: Date | null;
    createdAt: Date;
  };
  participants: {
    fullName: string;
    kind: 'adult' | 'child' | 'infant';
    specialNeeds: string | null;
  }[];
  proof: { mime: string; size: number } | null;
  decidedBy: string | null;
}

/** Detail satu pembayaran untuk ditinjau admin. null bila tidak ada. */
export async function getPaymentReview(
  db: Executor,
  paymentId: string,
): Promise<PaymentReview | null> {
  const [p] = await db
    .select({
      id: payments.id,
      status: payments.status,
      kind: payments.kind,
      method: payments.method,
      amount: payments.amount,
      updatedAt: payments.updatedAt,
      verifiedAt: payments.verifiedAt,
      verifiedBy: payments.verifiedBy,
      proofMediaId: payments.proofMediaId,
      b: bookings,
      // Private Trip tidak punya jadwal atau trip: judul dan tanggal dari permintaan lewat proposal.
      tripTitle: sql<string>`coalesce(${trips.title}, 'Private Trip ' || coalesce(${quoteRequests.destination}, ''))`,
      departureDate: sql<string>`coalesce(${tripSchedules.departureDate}::text, ${quoteRequests.startDate}::text, '')`,
    })
    .from(payments)
    .innerJoin(bookings, eq(bookings.id, payments.bookingId))
    .leftJoin(tripSchedules, eq(tripSchedules.id, bookings.scheduleId))
    .leftJoin(trips, eq(trips.id, tripSchedules.tripId))
    .leftJoin(proposals, eq(proposals.id, bookings.proposalId))
    .leftJoin(quoteRequests, eq(quoteRequests.id, proposals.quoteRequestId))
    .where(eq(payments.id, paymentId));
  if (!p) return null;

  const [people, proof, decider] = await Promise.all([
    db
      .select({
        fullName: bookingParticipants.fullName,
        kind: bookingParticipants.kind,
        specialNeeds: bookingParticipants.specialNeeds,
      })
      .from(bookingParticipants)
      .where(eq(bookingParticipants.bookingId, p.b.id))
      .orderBy(asc(bookingParticipants.position)),
    p.proofMediaId
      ? db
          .select({ mime: media.mime, size: media.size, createdAt: media.createdAt })
          .from(media)
          .where(and(eq(media.id, p.proofMediaId)))
          .then((r) => r[0] ?? null)
      : Promise.resolve(null),
    p.verifiedBy
      ? db
          .select({ name: users.name })
          .from(users)
          .where(eq(users.id, p.verifiedBy))
          .then((r) => r[0] ?? null)
      : Promise.resolve(null),
  ]);

  return {
    payment: {
      id: p.id,
      status: p.status,
      kind: p.kind,
      method: p.method,
      amount: p.amount,
      submittedAt: proof?.createdAt ?? p.updatedAt,
      decidedAt: p.verifiedAt,
      bookingId: p.b.id,
      code: p.b.code,
      bookingStatus: p.b.status,
      balanceStatus: p.b.balanceStatus,
      contactName: p.b.contactName,
      seatCount: p.b.seatCount,
      totalAmount: p.b.totalAmount,
      tripTitle: p.tripTitle,
      departureDate: p.departureDate,
      hasProof: !!p.proofMediaId,
    },
    booking: {
      contactEmail: p.b.contactEmail,
      contactPhone: p.b.contactPhone,
      adults: p.b.adults,
      children: p.b.children,
      priceLines: p.b.priceLines,
      dpPercent: p.b.dpPercent,
      dpAmount: p.b.dpAmount,
      holdExpiresAt: p.b.holdExpiresAt,
      createdAt: p.b.createdAt,
    },
    participants: people,
    proof: proof && { mime: proof.mime, size: proof.size },
    decidedBy: decider?.name ?? null,
  };
}

/** Kunci penyimpanan dan jenis berkas bukti sebuah pembayaran, untuk disajikan ke staf berizin. */
export async function getProofFile(db: Executor, paymentId: string) {
  const [row] = await db
    .select({ key: media.storageKey, mime: media.mime })
    .from(payments)
    .innerJoin(media, eq(media.id, payments.proofMediaId))
    .where(eq(payments.id, paymentId));
  return row ?? null;
}

/** Angka kartu dan tab halaman Pembayaran. "Hari ini" dan "bulan ini" memakai kalender WIB. */
export async function paymentStats(db: Executor, now: Date = new Date()) {
  const today = todayInJakarta(now);
  const decided = sql`to_char(${payments.verifiedAt} at time zone 'Asia/Jakarta', 'YYYY-MM-DD')`;
  // Uang yang pernah diterima: termasuk yang kemudian dikembalikan sebagian atau seluruhnya.
  const received = sql`${payments.status} in ('paid', 'partially_refunded', 'refunded')`;
  const todayPaid = sql`${received} and ${decided} = ${today}`;
  const monthDp = sql`${received} and ${payments.kind} = 'dp' and left(${decided}, 7) = ${today.slice(0, 7)}`;
  const [row] = await db
    .select({
      terverifikasi: sql<string>`count(*) filter (where ${payments.status} = 'paid')`,
      ditolak: sql<string>`count(*) filter (where ${payments.status} = 'rejected')`,
      semua: sql<string>`count(*) filter (where ${payments.status} in ('needs_verification','paid','rejected','refunded','partially_refunded'))`,
      hariIni: sql<string>`count(*) filter (where ${todayPaid})`,
      hariIniTotal: sql<string>`coalesce(sum(${payments.amount}) filter (where ${todayPaid}), 0)`,
      dpBulanIni: sql<string>`coalesce(sum(${payments.amount}) filter (where ${monthDp}), 0)`,
      dpBooking: sql<string>`count(distinct ${payments.bookingId}) filter (where ${monthDp})`,
    })
    .from(payments);
  const [attention] = await db
    .select({ n: count() })
    .from(bookings)
    .where(eq(bookings.status, 'needs_attention'));
  const n = (v: unknown) => Number(v ?? 0);
  return {
    terverifikasi: n(row?.terverifikasi),
    ditolak: n(row?.ditolak),
    semua: n(row?.semua),
    hariIni: n(row?.hariIni),
    hariIniTotal: n(row?.hariIniTotal),
    dpBulanIni: n(row?.dpBulanIni),
    dpBooking: n(row?.dpBooking),
    perluPerhatian: n(attention?.n),
  };
}

/**
 * Pendapatan dari uang yang BENAR-BENAR diterima: pembayaran terverifikasi (DP dan pelunasan, termasuk yang kemudian
 * direfund) dikurangi refund yang sudah ditransfer. Bukan nilai booking: booking yang belum dibayar, batal tanpa
 * dibayar, atau sisa pelunasan yang belum masuk tidak dihitung (sisa itu dilaporkan terpisah sebagai `belumMasuk`).
 * "Bulan ini" memakai kalender WIB dan tanggal keputusan (verifikasi atau transfer refund).
 */
export async function revenueStats(db: Executor, now: Date = new Date()) {
  const month = todayInJakarta(now).slice(0, 7);
  const received = sql`${payments.status} in ('paid', 'partially_refunded', 'refunded')`;
  const verifiedMonth = sql`left(to_char(${payments.verifiedAt} at time zone 'Asia/Jakarta', 'YYYY-MM-DD'), 7) = ${month}`;
  const [pay] = await db
    .select({
      total: sql<string>`coalesce(sum(${payments.amount}) filter (where ${received}), 0)`,
      dp: sql<string>`coalesce(sum(${payments.amount}) filter (where ${received} and ${payments.kind} = 'dp'), 0)`,
      balance: sql<string>`coalesce(sum(${payments.amount}) filter (where ${received} and ${payments.kind} = 'balance'), 0)`,
      month: sql<string>`coalesce(sum(${payments.amount}) filter (where ${received} and ${verifiedMonth}), 0)`,
    })
    .from(payments);
  const processedMonth = sql`left(to_char(${refunds.processedAt} at time zone 'Asia/Jakarta', 'YYYY-MM-DD'), 7) = ${month}`;
  const [ref] = await db
    .select({
      total: sql<string>`coalesce(sum(${refunds.amount}) filter (where ${refunds.status} = 'processed'), 0)`,
      month: sql<string>`coalesce(sum(${refunds.amount}) filter (where ${refunds.status} = 'processed' and ${processedMonth}), 0)`,
    })
    .from(refunds);
  const [lunas] = await db
    .select({ n: count() })
    .from(bookings)
    .where(
      and(eq(bookings.balanceStatus, 'paid'), inArray(bookings.status, ['confirmed', 'completed'])),
    );
  const outstanding = await listOutstandingBalances(db, 500);
  const n = (v: unknown) => Number(v ?? 0);
  return {
    /** Uang masuk dikurangi refund. */
    bersih: n(pay?.total) - n(ref?.total),
    bersihBulanIni: n(pay?.month) - n(ref?.month),
    masukDp: n(pay?.dp),
    masukPelunasan: n(pay?.balance),
    refund: n(ref?.total),
    bookingLunas: lunas?.n ?? 0,
    /** Sisa pelunasan booking Confirmed yang belum masuk. */
    belumMasuk: outstanding.reduce((a, r) => a + r.rest, 0),
    bookingBelumLunas: outstanding.length,
  };
}

/** Booking Confirmed yang pelunasannya belum selesai, jatuh tempo terdekat di atas (tab Pelunasan). */
export async function listOutstandingBalances(db: Executor, limit = 100) {
  // Sama dengan paidAndRest: uang diterima dikurangi refund yang sudah ditransfer.
  const received = sql<string>`(select coalesce(sum(p.amount), 0) from payments p where p.booking_id = ${bookings}.id and p.status in ('paid', 'partially_refunded', 'refunded'))`;
  const returned = sql<string>`(select coalesce(sum(r.amount), 0) from refunds r inner join payments p on p.id = r.payment_id where p.booking_id = ${bookings}.id and r.status = 'processed')`;
  const rows = await db
    .select({
      id: bookings.id,
      code: bookings.code,
      contactName: bookings.contactName,
      seatCount: bookings.seatCount,
      totalAmount: bookings.totalAmount,
      balanceStatus: bookings.balanceStatus,
      balanceDueDate: bookings.balanceDueDate,
      remindedAt: bookings.balanceRemindedAt,
      tripTitle: sql<string>`coalesce(${trips.title}, 'Private Trip ' || coalesce(${quoteRequests.destination}, ''))`,
      departureDate: sql<string>`coalesce(${tripSchedules.departureDate}::text, ${quoteRequests.startDate}::text, '')`,
      received,
      returned,
    })
    .from(bookings)
    .leftJoin(tripSchedules, eq(tripSchedules.id, bookings.scheduleId))
    .leftJoin(trips, eq(trips.id, tripSchedules.tripId))
    .leftJoin(proposals, eq(proposals.id, bookings.proposalId))
    .leftJoin(quoteRequests, eq(quoteRequests.id, proposals.quoteRequestId))
    .where(
      and(eq(bookings.status, 'confirmed'), inArray(bookings.balanceStatus, ['due', 'overdue'])),
    )
    .orderBy(sql`${bookings.balanceDueDate} asc nulls last`, asc(bookings.code))
    .limit(limit);
  return rows.map(({ received: masuk, returned: kembali, ...r }) => {
    const paid = Math.max(0, Number(masuk) - Number(kembali));
    return { ...r, paid, rest: Math.max(0, r.totalAmount - paid) };
  });
}
