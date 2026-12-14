import { and, asc, count, desc, eq, inArray, sql } from 'drizzle-orm';
import { formatRupiah } from '../../lib/format';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import type { Executor } from '../../server/db/codes';
import {
  bookings,
  payments,
  proposals,
  quoteRequests,
  refunds,
  tripSchedules,
  trips,
  users,
} from '../../server/db/schema';
import { queueEmail } from '../../server/outbox';
import { allocateRefund, BookingError, REASON_MAX, REASON_MIN, refundableRows } from '../booking';

type Db = ReturnType<typeof getDb>;

/**
 * Keputusan atas refund. Refund diajukan saat booking dibatalkan (lihat booking/cancel.ts) dan SELALU menunggu
 * Owner; tidak ada refund otomatis. Alur: `pending_approval` → Owner menyetujui (`approved`, boleh mengubah nominal)
 * atau menolak (`rejected`, alasan wajib) → setelah dana ditransfer manual, staf menandai `processed` (booking menjadi
 * `refunded`, status pembayaran menjadi `refunded` atau `partially_refunded`).
 *
 * Izin diperiksa pemanggil: setujui/tolak = `refund.setujui` (Owner), tandai ditransfer = `pembayaran.verifikasi`.
 * Semua keputusan satu transaksi, mengunci booking lebih dulu (urutan kunci sama dengan pembatalan), dan memutuskan
 * SEMUA baris refund yang menunggu pada booking itu sekaligus (pengajuan dibagi ke beberapa pembayaran, keputusannya satu).
 */
export type RefundTab = 'menunggu' | 'transfer' | 'riwayat';
export type RefundStatus = (typeof refunds.$inferSelect)['status'];

const TAB_STATUSES: Record<RefundTab, RefundStatus[]> = {
  menunggu: ['pending_approval'],
  transfer: ['approved'],
  riwayat: ['processed', 'rejected'],
};

export interface RefundCase {
  bookingId: string;
  code: string;
  contactName: string;
  tripTitle: string;
  /** Tanggal berangkat (YYYY-MM-DD) atau kosong bila belum ditentukan. */
  departureDate: string;
  seatCount: number;
  bookingStatus: (typeof bookings.$inferSelect)['status'];
  status: RefundStatus;
  /** Jumlah semua baris refund pada keputusan ini. */
  amount: number;
  percent: number | null;
  reason: string;
  paid: number;
  totalAmount: number;
  requestedByName: string | null;
  requestedAt: Date;
  decidedAt: Date | null;
  decisionNote: string | null;
  processedNote: string | null;
  refundIds: string[];
}

/** Daftar keputusan refund per booking dan status. Baris-baris refund satu booking digabung menjadi satu kasus. */
export async function listRefundCases(
  db: Executor,
  tab: RefundTab,
  limit = 50,
): Promise<RefundCase[]> {
  const rows = await db
    .select({
      id: refunds.id,
      status: refunds.status,
      amount: refunds.amount,
      percent: refunds.percent,
      reason: refunds.reason,
      decisionNote: refunds.decisionNote,
      processedNote: refunds.processedNote,
      createdAt: refunds.createdAt,
      updatedAt: refunds.updatedAt,
      approvedAt: refunds.approvedAt,
      processedAt: refunds.processedAt,
      requestedByName: users.name,
      bookingId: bookings.id,
      code: bookings.code,
      contactName: bookings.contactName,
      bookingStatus: bookings.status,
      totalAmount: bookings.totalAmount,
      seatCount: bookings.seatCount,
      tripTitle: sql<string>`coalesce(${trips.title}, 'Private Trip ' || coalesce(${quoteRequests.destination}, ''))`,
      departureDate: sql<string>`coalesce(${tripSchedules.departureDate}::text, ${quoteRequests.startDate}::text, '')`,
    })
    .from(refunds)
    .innerJoin(payments, eq(payments.id, refunds.paymentId))
    .innerJoin(bookings, eq(bookings.id, payments.bookingId))
    .leftJoin(users, eq(users.id, refunds.requestedBy))
    .leftJoin(tripSchedules, eq(tripSchedules.id, bookings.scheduleId))
    .leftJoin(trips, eq(trips.id, tripSchedules.tripId))
    .leftJoin(proposals, eq(proposals.id, bookings.proposalId))
    .leftJoin(quoteRequests, eq(quoteRequests.id, proposals.quoteRequestId))
    .where(inArray(refunds.status, TAB_STATUSES[tab]))
    .orderBy(tab === 'riwayat' ? desc(refunds.updatedAt) : asc(refunds.createdAt))
    .limit(limit * 3);

  const byKey = new Map<string, RefundCase>();
  for (const r of rows) {
    const key = `${r.bookingId}:${r.status}`;
    const have = byKey.get(key);
    if (have) {
      have.amount += r.amount;
      have.refundIds.push(r.id);
      continue;
    }
    byKey.set(key, {
      bookingId: r.bookingId,
      code: r.code,
      contactName: r.contactName,
      tripTitle: r.tripTitle.trim(),
      departureDate: r.departureDate,
      seatCount: r.seatCount,
      bookingStatus: r.bookingStatus,
      status: r.status,
      amount: r.amount,
      percent: r.percent,
      reason: r.reason,
      paid: 0,
      totalAmount: r.totalAmount,
      requestedByName: r.requestedByName,
      requestedAt: r.createdAt,
      decidedAt: r.processedAt ?? r.approvedAt ?? (r.status === 'rejected' ? r.updatedAt : null),
      decisionNote: r.decisionNote,
      processedNote: r.processedNote,
      refundIds: [r.id],
    });
  }
  const cases = [...byKey.values()].slice(0, limit);
  if (cases.length > 0) {
    const paid = await db
      .select({
        bookingId: payments.bookingId,
        n: sql<number>`coalesce(sum(${payments.amount}), 0)::bigint`,
      })
      .from(payments)
      .where(
        and(
          inArray(
            payments.bookingId,
            cases.map((c) => c.bookingId),
          ),
          inArray(payments.status, ['paid', 'refunded', 'partially_refunded']),
        ),
      )
      .groupBy(payments.bookingId);
    for (const c of cases) c.paid = Number(paid.find((p) => p.bookingId === c.bookingId)?.n ?? 0);
  }
  return cases;
}

/** Jumlah keputusan refund per tab untuk lencana dan kartu Ringkasan (per booking, bukan per baris). */
export async function refundCounts(db: Executor): Promise<{ menunggu: number; transfer: number }> {
  const rows = await db
    .select({
      status: refunds.status,
      n: sql<number>`count(distinct ${payments.bookingId})`,
    })
    .from(refunds)
    .innerJoin(payments, eq(payments.id, refunds.paymentId))
    .where(inArray(refunds.status, ['pending_approval', 'approved']))
    .groupBy(refunds.status);
  const n = (s: string) => Number(rows.find((r) => r.status === s)?.n ?? 0);
  return { menunggu: n('pending_approval'), transfer: n('approved') };
}

/** Permintaan pembatalan dari pelanggan yang menunggu keputusan admin (kartu Ringkasan). */
export async function countCancelRequests(db: Executor): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(bookings)
    .where(and(eq(bookings.status, 'confirmed'), sql`${bookings.cancelRequestedAt} is not null`));
  return Number(row?.n ?? 0);
}

/** Refund sebuah booking untuk halaman reservasi dan halaman pesanan (semua status, terbaru dulu). */
export async function refundsOfBooking(db: Executor, bookingId: string) {
  const rows = await db
    .select({
      id: refunds.id,
      amount: refunds.amount,
      status: refunds.status,
      percent: refunds.percent,
      decisionNote: refunds.decisionNote,
      processedNote: refunds.processedNote,
      createdAt: refunds.createdAt,
      approvedAt: refunds.approvedAt,
      processedAt: refunds.processedAt,
    })
    .from(refunds)
    .innerJoin(payments, eq(payments.id, refunds.paymentId))
    .where(eq(payments.bookingId, bookingId))
    .orderBy(desc(refunds.createdAt));
  const total = (status: RefundStatus) =>
    rows.filter((r) => r.status === status).reduce((s, r) => s + r.amount, 0);
  return {
    rows,
    /** Status keputusan terkini: menunggu Owner, disetujui (belum ditransfer), sudah ditransfer, atau ditolak. */
    status: rows.length === 0 ? null : (rows[0]!.status as RefundStatus),
    pending: total('pending_approval'),
    approved: total('approved'),
    processed: total('processed'),
    rejected: total('rejected'),
  };
}

const cleanNote = (raw: string, required: boolean) => {
  const note = raw.trim();
  if ((required || note) && (note.length < REASON_MIN || note.length > REASON_MAX)) {
    throw new BookingError('reason_required', 'Catatan wajib diisi (3 sampai 500 karakter)');
  }
  return note;
};

/** Mengunci booking lalu membaca baris refund pada status tertentu (urutan kunci sama dengan pembatalan). */
async function lockCase(tx: Executor, bookingId: string, status: RefundStatus) {
  const [booking] = await tx
    .select()
    .from(bookings)
    .where(eq(bookings.id, bookingId))
    .for('update');
  if (!booking) throw new BookingError('booking_not_found', 'Booking tidak ditemukan');
  const rows = await tx
    .select({
      id: refunds.id,
      paymentId: refunds.paymentId,
      amount: refunds.amount,
      reason: refunds.reason,
      percent: refunds.percent,
      requestedBy: refunds.requestedBy,
    })
    .from(refunds)
    .innerJoin(payments, eq(payments.id, refunds.paymentId))
    .where(and(eq(payments.bookingId, bookingId), eq(refunds.status, status)));
  if (rows.length === 0) {
    throw new BookingError(
      'refund_state',
      'Tidak ada refund pada status ini untuk booking tersebut',
    );
  }
  return { booking, rows };
}

/** Booking yang masih berjalan: uang yang menutup total booking tidak boleh ikut direfund. */
const ACTIVE_BOOKING: ReadonlySet<string> = new Set([
  'pending_payment',
  'confirmed',
  'needs_attention',
  'completed',
]);

/**
 * Batas nominal refund yang boleh disetujui untuk booking ini (di luar pengajuan yang sedang menunggu). Booking yang
 * dibatalkan: semua yang sudah dibayar dan belum direfund. Booking yang masih berjalan (mis. refund pengurangan peserta):
 * hanya KELEBIHAN bayar di atas total booking, agar persetujuan tidak membuat booking lunas kembali punya sisa tagihan.
 */
export async function refundCap(
  tx: Executor,
  booking: { id: string; status: string; totalAmount: number },
): Promise<number> {
  const room = (await refundableRows(tx, booking.id, { excludePending: true })).reduce(
    (s, r) => s + r.room,
    0,
  );
  return ACTIVE_BOOKING.has(booking.status) ? Math.max(0, room - booking.totalAmount) : room;
}

/**
 * Owner menyetujui refund. `amount` (total, opsional) mengubah nominal yang diajukan: harus lebih dari nol (untuk
 * membatalkan refund, tolak) dan tidak melebihi `refundCap`. Nominal dibagi ulang ke pembayaran.
 */
export async function approveRefunds(
  db: Db,
  input: { bookingId: string; actorId: string; note?: string; amount?: number | null },
  now: Date = new Date(),
) {
  const note = cleanNote(input.note ?? '', false);
  return db.transaction(async (tx) => {
    const { booking, rows } = await lockCase(tx, input.bookingId, 'pending_approval');
    const asked = rows.reduce((s, r) => s + r.amount, 0);
    let final = rows.map((r) => ({ id: r.id, amount: r.amount }));
    const changed = input.amount !== undefined && input.amount !== null && input.amount !== asked;
    const wanted = changed ? input.amount! : asked;
    // Selalu diperiksa, juga bila nominal tidak diubah: pengajuan lama bisa sudah tidak cocok dengan total booking.
    const cap = await refundCap(tx, booking);
    if (!Number.isInteger(wanted) || wanted < 1 || wanted > cap) {
      throw new BookingError(
        'refund_invalid',
        'Nominal refund di luar batas yang boleh dikembalikan',
        { max: cap },
      );
    }
    if (changed) {
      const room = await refundableRows(tx, booking.id, { excludePending: true });
      const split = allocateRefund(room, wanted)!;
      await tx.delete(refunds).where(
        inArray(
          refunds.id,
          rows.map((r) => r.id),
        ),
      );
      final = [];
      for (const part of split) {
        const [r] = await tx
          .insert(refunds)
          .values({
            paymentId: part.paymentId,
            amount: part.amount,
            reason: rows[0]!.reason,
            percent: null,
            requestedBy: rows[0]!.requestedBy,
          })
          .returning({ id: refunds.id });
        final.push({ id: r!.id, amount: part.amount });
      }
    }
    const total = final.reduce((s, r) => s + r.amount, 0);
    await tx
      .update(refunds)
      .set({
        status: 'approved',
        approvedBy: input.actorId,
        approvedAt: now,
        decisionNote: note || null,
      })
      .where(
        inArray(
          refunds.id,
          final.map((r) => r.id),
        ),
      );
    for (const r of final) {
      await writeAudit(tx, {
        actorId: input.actorId,
        action: 'refund.approved',
        entity: 'refund',
        entityId: r.id,
        before: { status: 'pending_approval', asked },
        after: { status: 'approved', code: booking.code, amount: r.amount, total },
      });
    }
    await queueEmail(tx, {
      template: 'refund_approved',
      to: booking.contactEmail,
      payload: {
        kode_booking: booking.code,
        nama: booking.contactName,
        jumlah: formatRupiah(total),
      },
    });
    return { code: booking.code, amount: total };
  });
}

/** Owner menolak refund (alasan wajib, dikirim ke pelanggan). Booking tetap Dibatalkan; tidak ada dana yang kembali. */
export async function rejectRefunds(
  db: Db,
  input: { bookingId: string; actorId: string; note: string },
  now: Date = new Date(),
) {
  const note = cleanNote(input.note, true);
  return db.transaction(async (tx) => {
    const { booking, rows } = await lockCase(tx, input.bookingId, 'pending_approval');
    await tx
      .update(refunds)
      .set({ status: 'rejected', decisionNote: note, approvedAt: now })
      .where(
        inArray(
          refunds.id,
          rows.map((r) => r.id),
        ),
      );
    for (const r of rows) {
      await writeAudit(tx, {
        actorId: input.actorId,
        action: 'refund.rejected',
        entity: 'refund',
        entityId: r.id,
        before: { status: 'pending_approval' },
        after: { status: 'rejected', code: booking.code, amount: r.amount, note },
      });
    }
    await queueEmail(tx, {
      template: 'refund_rejected',
      to: booking.contactEmail,
      payload: { kode_booking: booking.code, nama: booking.contactName, alasan: note },
    });
    return { code: booking.code };
  });
}

/**
 * Menandai refund yang sudah disetujui sebagai ditransfer. Pembayaran menjadi `refunded` (semua uang kembali) atau
 * `partially_refunded`; booking yang dibatalkan menjadi `refunded`. Catatan transfer (mis. tanggal) wajib agar
 * keuangan bisa menelusuri; jangan memasukkan nomor rekening lengkap.
 */
export async function processRefunds(
  db: Db,
  input: { bookingId: string; actorId: string; note: string },
  now: Date = new Date(),
) {
  const note = cleanNote(input.note, true);
  return db.transaction(async (tx) => {
    const { booking, rows } = await lockCase(tx, input.bookingId, 'approved');
    await tx
      .update(refunds)
      .set({
        status: 'processed',
        processedBy: input.actorId,
        processedAt: now,
        processedNote: note,
      })
      .where(
        inArray(
          refunds.id,
          rows.map((r) => r.id),
        ),
      );
    for (const paymentId of new Set(rows.map((r) => r.paymentId))) {
      const [p] = await tx.select().from(payments).where(eq(payments.id, paymentId)).for('update');
      const [done] = await tx
        .select({ n: sql<number>`coalesce(sum(${refunds.amount}), 0)::bigint` })
        .from(refunds)
        .where(and(eq(refunds.paymentId, paymentId), eq(refunds.status, 'processed')));
      const refunded = Number(done?.n ?? 0);
      await tx
        .update(payments)
        .set({ status: refunded >= p!.amount ? 'refunded' : 'partially_refunded' })
        .where(eq(payments.id, paymentId));
    }
    if (booking.status === 'cancelled') {
      await tx.update(bookings).set({ status: 'refunded' }).where(eq(bookings.id, booking.id));
    }
    const total = rows.reduce((s, r) => s + r.amount, 0);
    for (const r of rows) {
      await writeAudit(tx, {
        actorId: input.actorId,
        action: 'refund.processed',
        entity: 'refund',
        entityId: r.id,
        before: { status: 'approved' },
        after: { status: 'processed', code: booking.code, amount: r.amount, note },
      });
    }
    await queueEmail(tx, {
      template: 'refund_processed',
      to: booking.contactEmail,
      payload: {
        kode_booking: booking.code,
        nama: booking.contactName,
        jumlah: formatRupiah(total),
      },
    });
    return { code: booking.code, amount: total };
  });
}
