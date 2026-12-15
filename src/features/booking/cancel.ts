import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { formatDateShort, formatRupiah, todayInJakarta } from '../../lib/format';
import { addDaysIso } from '../quotes/proposal-schemas';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import type { Executor } from '../../server/db/codes';
import { bookings, cancellationPolicies, payments, refunds } from '../../server/db/schema';
import { queueEmail } from '../../server/outbox';
import { releaseSeats } from '../schedules/quota';
import { departureOf, OVERDUE_CANCEL_GRACE_DAYS } from './balance';
import {
  DEFAULT_TIERS,
  daysBetween,
  parseTiers,
  refundAmountFor,
  refundPercentFor,
  type CancelTier,
} from './cancel-policy';
import { hashToken } from './draft';
import { BookingError } from './errors';

type Db = ReturnType<typeof getDb>;

/**
 * Pembatalan booking dan pengajuan refund. Aturan bisnis:
 *  - Hanya booking `pending_payment`, `confirmed`, dan `needs_attention` yang bisa dibatalkan. Kursi dilepas bila
 *    booking menahan kursi (`pending_payment`, `confirmed`); `needs_attention` tidak menahan kursi.
 *  - Bukti pembayaran yang belum diverifikasi menahan pembatalan (`cancel_blocked`): putuskan dulu, supaya uang yang
 *    masuk tidak terlewat dari perhitungan refund.
 *  - Refund dihitung server dari kebijakan batal (tingkat per jumlah hari sebelum berangkat) terhadap yang SUDAH
 *    DIBAYAR. Admin boleh menetapkan nominal lain (wajib, bila tanggal berangkat tidak diketahui seperti Private
 *    Trip tanpa tanggal), tetapi tidak pernah melebihi yang dibayar. Pembatalan karena kursi habis
 *    (`needs_attention`) atau jadwal dibatalkan operator: bawaannya refund penuh.
 *  - Refund SELALU menunggu persetujuan Owner (`refund.setujui`); pembatalan sendiri tidak menunggu siapa pun. Nominal
 *    dibagi ke pembayaran yang lunas, yang terbaru dulu, satu baris `refunds` per pembayaran.
 *  - Pelanggan boleh membatalkan sendiri hanya booking yang belum membayar apa pun; booking Confirmed hanya bisa
 *    MENGAJUKAN pembatalan, dan admin yang memutuskan (tidak ada pembatalan sepihak atas uang yang sudah masuk).
 */
export const REASON_MIN = 3;
export const REASON_MAX = 500;
const CANCELLABLE = ['pending_payment', 'confirmed', 'needs_attention'] as const;
const HOLDS_SEATS = new Set(['pending_payment', 'confirmed']);

/** `overdue`: dibatalkan sistem karena pelunasan lewat batas + masa tenggang (lihat `sweepOverdueCancellations`). */
export type CancelMode = 'staff' | 'customer' | 'schedule' | 'overdue';

export interface RefundQuote {
  /** Tanggal berangkat; kosong (Private Trip tanpa tanggal) berarti persentase tidak bisa dihitung. */
  departure: string | null;
  daysBefore: number | null;
  percent: number | null;
  /** Jumlah yang sudah dibayar dan masih bisa direfund. */
  refundable: number;
  /** Nominal usulan kebijakan; kosong bila persentase tidak bisa dihitung. */
  suggested: number | null;
  source: 'booking' | 'terbaru' | 'bawaan';
}

/**
 * Kebijakan yang berlaku: yang tercatat di booking. Booking TANPA catatan kebijakan dibuat saat belum ada kebijakan
 * terbit, jadi pelanggan menyetujui angka bawaan; versi yang terbit sesudahnya tidak boleh berlaku surut baginya.
 * Catatan yang rusak (kebijakan hilang atau tak terbaca) jatuh ke versi terbaru, lalu angka bawaan.
 */
async function tiersFor(
  tx: Executor,
  policyId: string | null,
): Promise<{ tiers: readonly CancelTier[]; source: RefundQuote['source'] }> {
  if (!policyId) return { tiers: DEFAULT_TIERS, source: 'bawaan' };
  const [p] = await tx
    .select({ tiers: cancellationPolicies.tiers })
    .from(cancellationPolicies)
    .where(eq(cancellationPolicies.id, policyId));
  const recorded = parseTiers(p?.tiers);
  if (recorded.length > 0) return { tiers: recorded, source: 'booking' };
  const [latest] = await tx
    .select({ tiers: cancellationPolicies.tiers })
    .from(cancellationPolicies)
    .orderBy(desc(cancellationPolicies.version))
    .limit(1);
  const tiers = parseTiers(latest?.tiers);
  if (tiers.length > 0) return { tiers, source: 'terbaru' };
  return { tiers: DEFAULT_TIERS, source: 'bawaan' };
}

/**
 * Pembayaran lunas beserta yang sudah (atau sedang diajukan untuk) direfund, terbaru dulu. `excludePending` tidak
 * menghitung pengajuan yang masih menunggu persetujuan (dipakai Owner saat mengubah nominal pengajuan itu).
 */
export async function refundableRows(
  tx: Executor,
  bookingId: string,
  opts: { excludePending?: boolean } = {},
) {
  const skip = opts.excludePending ? sql` and r.status <> 'pending_approval'` : sql``;
  const rows = await tx
    .select({
      id: payments.id,
      amount: payments.amount,
      refunded: sql<number>`coalesce((select sum(r.amount) from refunds r where r.payment_id = "payments"."id" and r.status <> 'rejected'${skip}), 0)::bigint`,
    })
    .from(payments)
    .where(
      and(
        eq(payments.bookingId, bookingId),
        inArray(payments.status, ['paid', 'partially_refunded']),
      ),
    )
    .orderBy(desc(payments.createdAt), desc(payments.id));
  return rows.map((r) => ({
    id: r.id,
    room: Math.max(0, r.amount - Number(r.refunded)),
    paid: r.amount,
  }));
}

/** Membagi nominal ke pembayaran (terbaru dulu) tanpa melampaui sisa tiap pembayaran. */
export function allocateRefund(rows: { id: string; room: number }[], amount: number) {
  const out: { paymentId: string; amount: number }[] = [];
  let left = amount;
  for (const r of rows) {
    if (left <= 0) break;
    const take = Math.min(left, r.room);
    if (take > 0) out.push({ paymentId: r.id, amount: take });
    left -= take;
  }
  return left > 0 ? null : out;
}

/**
 * Usulan refund untuk pembatalan; dipakai tampilan (admin dan pelanggan) dan perhitungan akhir. Hari acuan kebijakan
 * adalah saat pelanggan MENGAJUKAN pembatalan (`cancelRequestedAt`) bila ada, bukan saat admin memutuskan: antrean
 * admin tidak boleh menurunkan persentase refund pelanggan. Tanpa pengajuan, acuannya `now`.
 */
export async function cancellationQuote(
  tx: Executor,
  booking: Pick<
    typeof bookings.$inferSelect,
    'id' | 'scheduleId' | 'proposalId' | 'cancellationPolicyId'
  > &
    Partial<Pick<typeof bookings.$inferSelect, 'cancelRequestedAt'>>,
  now: Date = new Date(),
): Promise<RefundQuote> {
  const rows = await refundableRows(tx, booking.id);
  const refundable = rows.reduce((s, r) => s + r.room, 0);
  const { tiers, source } = await tiersFor(tx, booking.cancellationPolicyId);
  const departure = await departureOf(tx, booking);
  if (!departure) {
    return {
      departure: null,
      daysBefore: null,
      percent: null,
      refundable,
      suggested: null,
      source,
    };
  }
  const daysBefore = daysBetween(todayInJakarta(booking.cancelRequestedAt ?? now), departure);
  const percent = refundPercentFor(tiers, daysBefore);
  return {
    departure,
    daysBefore,
    percent,
    refundable,
    suggested: refundAmountFor(refundable, percent),
    source,
  };
}

/**
 * Mengajukan refund `amount` atas pembayaran lunas sebuah booking (dibagi ke pembayaran terbaru dulu, satu baris per
 * pembayaran), semuanya `pending_approval` menunggu Owner, dengan audit per baris. Dipakai pembatalan, ubah jumlah
 * peserta, dan pindah jadwal. Gagal (`refund_invalid`) bila melebihi yang bisa direfund.
 */
export async function requestRefundsWithin(
  tx: Executor,
  input: {
    bookingId: string;
    code: string;
    amount: number;
    reason: string;
    percent: number | null;
    actorId: string | null;
  },
): Promise<{ id: string; amount: number }[]> {
  if (input.amount <= 0) return [];
  const split = allocateRefund(await refundableRows(tx, input.bookingId), input.amount);
  if (!split) throw new BookingError('refund_invalid', 'Nominal refund melebihi yang dibayar');
  const created: { id: string; amount: number }[] = [];
  for (const part of split) {
    const [r] = await tx
      .insert(refunds)
      .values({
        paymentId: part.paymentId,
        amount: part.amount,
        reason: input.reason,
        percent: input.percent,
        requestedBy: input.actorId,
      })
      .returning({ id: refunds.id });
    created.push({ id: r!.id, amount: part.amount });
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'refund.requested',
      entity: 'refund',
      entityId: r!.id,
      after: {
        status: 'pending_approval',
        code: input.code,
        amount: part.amount,
        percent: input.percent,
      },
    });
  }
  return created;
}

/** Usulan refund untuk booking menurut id; null bila booking tidak ada. */
export async function cancellationQuoteById(
  tx: Executor,
  bookingId: string,
  now: Date = new Date(),
): Promise<RefundQuote | null> {
  const [b] = await tx
    .select({
      id: bookings.id,
      scheduleId: bookings.scheduleId,
      proposalId: bookings.proposalId,
      cancellationPolicyId: bookings.cancellationPolicyId,
      cancelRequestedAt: bookings.cancelRequestedAt,
    })
    .from(bookings)
    .where(eq(bookings.id, bookingId));
  return b ? cancellationQuote(tx, b, now) : null;
}

const cleanReason = (raw: string, required: boolean) => {
  const reason = raw.trim();
  if ((required || reason) && (reason.length < REASON_MIN || reason.length > REASON_MAX)) {
    throw new BookingError('reason_required', 'Alasan wajib diisi (3 sampai 500 karakter)');
  }
  return reason;
};

/**
 * Membatalkan booking di dalam transaksi pemanggil (dipakai pembatalan staf, pembatalan oleh pelanggan, dan
 * pembatalan jadwal massal). Mengunci booking, melepas kursi, mengantrekan refund (bila ada), mencatat audit,
 * dan mengantrekan email.
 */
export async function cancelBookingWithin(
  tx: Executor,
  input: {
    bookingId: string;
    actorId: string | null;
    reason: string;
    mode: CancelMode;
    /** Nominal refund yang ditetapkan admin; kosong = usulan kebijakan (atau penuh untuk kasus di luar kebijakan). */
    refundAmount?: number | null;
  },
  now: Date = new Date(),
) {
  const reason = cleanReason(input.reason, input.mode !== 'customer');
  const [booking] = await tx
    .select()
    .from(bookings)
    .where(eq(bookings.id, input.bookingId))
    .for('update');
  if (!booking) throw new BookingError('booking_not_found', 'Booking tidak ditemukan');
  if (!(CANCELLABLE as readonly string[]).includes(booking.status)) {
    throw new BookingError('invalid_state', 'Booking ini tidak bisa dibatalkan', {
      status: booking.status,
    });
  }
  const [waiting] = await tx
    .select({ id: payments.id })
    .from(payments)
    .where(and(eq(payments.bookingId, booking.id), eq(payments.status, 'needs_verification')))
    .limit(1);
  if (waiting) {
    throw new BookingError(
      'cancel_blocked',
      'Ada bukti pembayaran yang belum diverifikasi. Putuskan dulu sebelum membatalkan.',
    );
  }

  if (
    input.mode === 'overdue' &&
    !(booking.status === 'confirmed' && booking.balanceStatus === 'overdue')
  ) {
    // Diperiksa ulang di bawah kunci: pelunasan bisa saja baru dicatat atau batasnya diperpanjang.
    throw new BookingError('invalid_state', 'Booking ini tidak lagi lewat batas pelunasan');
  }
  const quote = await cancellationQuote(tx, booking, now);
  if (input.mode === 'customer' && quote.refundable > 0) {
    // Uang sudah masuk: bukan keputusan pelanggan sendiri.
    throw new BookingError(
      'invalid_state',
      'Booking yang sudah dibayar hanya bisa diajukan pembatalannya',
    );
  }

  // Nominal refund: ditetapkan admin, atau usulan kebijakan; penuh bila kursi habis atau jadwal dibatalkan operator.
  const full = input.mode === 'schedule' || booking.status === 'needs_attention';
  let amount: number;
  let percent: number | null = null;
  if (quote.refundable === 0) {
    amount = 0;
  } else if (input.refundAmount !== undefined && input.refundAmount !== null) {
    amount = input.refundAmount;
    if (!Number.isInteger(amount) || amount < 0 || amount > quote.refundable) {
      throw new BookingError('refund_invalid', 'Nominal refund di luar jumlah yang sudah dibayar', {
        max: quote.refundable,
      });
    }
    percent = amount === quote.suggested ? quote.percent : null;
  } else if (full) {
    amount = quote.refundable;
    percent = 100;
  } else if (quote.suggested !== null) {
    amount = quote.suggested;
    percent = quote.percent;
  } else {
    throw new BookingError(
      'refund_invalid',
      'Tanggal berangkat belum diketahui: tentukan nominal refund secara manual',
      { max: quote.refundable },
    );
  }

  await tx
    .update(payments)
    .set({ status: 'expired' })
    .where(and(eq(payments.bookingId, booking.id), eq(payments.status, 'pending')));
  const seats = HOLDS_SEATS.has(booking.status) && booking.scheduleId;
  if (seats) await releaseSeats(tx, booking.scheduleId!, booking.seatCount);

  const created = await requestRefundsWithin(tx, {
    bookingId: booking.id,
    code: booking.code,
    amount,
    reason,
    percent,
    actorId: input.actorId,
  });

  await tx
    .update(bookings)
    .set({
      status: 'cancelled',
      balanceStatus: null,
      balanceDueDate: null,
      cancelRequestedAt: null,
      cancelRequestReason: null,
    })
    .where(eq(bookings.id, booking.id));
  await writeAudit(tx, {
    actorId: input.actorId,
    action: 'booking.cancelled',
    entity: 'booking',
    entityId: booking.id,
    before: { status: booking.status },
    after: {
      status: 'cancelled',
      code: booking.code,
      mode: input.mode,
      reason,
      releasedSeats: seats ? booking.seatCount : 0,
      refund: { amount, percent, paid: quote.refundable },
    },
  });
  await queueEmail(tx, {
    template: 'booking_cancelled',
    to: booking.contactEmail,
    payload: {
      kode_booking: booking.code,
      nama: booking.contactName,
      oleh: input.mode === 'customer' ? 'anda' : 'tim',
      // Alasan hanya diteruskan untuk pembatalan jadwal; catatan staf lain bersifat internal.
      ...(input.mode === 'schedule' || input.mode === 'overdue' ? { alasan: reason } : {}),
      ...(amount > 0 ? { refund: formatRupiah(amount) } : {}),
    },
  });
  return { code: booking.code, refund: amount, refunds: created, releasedSeats: !!seats };
}

/**
 * Pembatalan otomatis booking yang pelunasannya tidak masuk: Confirmed, `overdue`, dan batasnya sudah lewat lebih dari
 * `OVERDUE_CANCEL_GRACE_DAYS` hari. Refund mengikuti kebijakan batal (dengan batas H-7 biasanya 0%: DP hangus), tetap
 * menunggu persetujuan Owner. Booking dengan bukti bayar yang belum diverifikasi dilewati (staf memutuskannya dulu).
 * Tiap booking transaksi sendiri; yang gagal dilewati tanpa menghentikan yang lain. Staf dapat mencegahnya dengan
 * memperpanjang batas pelunasan.
 */
export async function sweepOverdueCancellations(db: Db, now: Date = new Date()): Promise<number> {
  const today = todayInJakarta(now);
  const limit = addDaysIso(today, -OVERDUE_CANCEL_GRACE_DAYS);
  const rows = await db
    .select({ id: bookings.id, due: bookings.balanceDueDate })
    .from(bookings)
    .where(
      and(
        eq(bookings.status, 'confirmed'),
        eq(bookings.balanceStatus, 'overdue'),
        sql`${bookings.balanceDueDate} < ${limit}::date`,
        sql`not exists (select 1 from payments p where p.booking_id = "bookings"."id" and p.status = 'needs_verification')`,
      ),
    )
    .limit(50);
  let cancelled = 0;
  for (const r of rows) {
    try {
      await db.transaction((tx) =>
        cancelBookingWithin(
          tx,
          {
            bookingId: r.id,
            actorId: null,
            mode: 'overdue',
            reason: `Pelunasan belum diterima sampai batas ${formatDateShort(r.due!)} dan masa tenggang ${OVERDUE_CANCEL_GRACE_DAYS} hari`,
          },
          now,
        ),
      );
      cancelled++;
    } catch (e) {
      // Status berubah di tengah jalan (BookingError) itu wajar; galat lain dicatat tanpa menahan booking berikutnya.
      if (!(e instanceof BookingError)) {
        console.error('[booking] batal otomatis gagal:', r.id, e instanceof Error ? e.message : e);
      }
    }
  }
  return cancelled;
}

/** Pembatalan oleh staf (izin `reservasi.kelola`, diperiksa pemanggil). Booking Confirmed dengan uang masuk membuat refund. */
export async function cancelBooking(
  db: Db,
  input: { bookingId: string; actorId: string; reason: string; refundAmount?: number | null },
  now: Date = new Date(),
) {
  return db.transaction((tx) => cancelBookingWithin(tx, { ...input, mode: 'staff' }, now));
}

/**
 * Pelanggan membatalkan atau mengajukan pembatalan (hanya pemegang token akses). Booking yang belum membayar apa pun
 * langsung dibatalkan dan kursinya dilepas; booking Confirmed hanya diajukan (satu pengajuan aktif, idempotent) dan
 * diputuskan admin.
 */
export async function requestCancellation(
  db: Db,
  input: { code: string; token: string; reason: string },
  now: Date = new Date(),
): Promise<{ result: 'cancelled' | 'requested' }> {
  const [found] = await db
    .select({ id: bookings.id })
    .from(bookings)
    .where(
      and(eq(bookings.code, input.code), eq(bookings.accessTokenHash, hashToken(input.token))),
    );
  if (!found) throw new BookingError('booking_not_found', 'Booking tidak ditemukan');
  const reason = cleanReason(input.reason, false);

  return db.transaction(async (tx) => {
    const [booking] = await tx
      .select()
      .from(bookings)
      .where(eq(bookings.id, found.id))
      .for('update');
    if (!booking) throw new BookingError('booking_not_found', 'Booking tidak ditemukan');

    if (booking.status === 'pending_payment') {
      await cancelBookingWithin(
        tx,
        {
          bookingId: booking.id,
          actorId: null,
          reason: reason || 'Dibatalkan pelanggan',
          mode: 'customer',
        },
        now,
      );
      return { result: 'cancelled' as const };
    }
    if (booking.status !== 'confirmed') {
      throw new BookingError('invalid_state', 'Booking ini tidak bisa diajukan pembatalannya', {
        status: booking.status,
      });
    }
    if (!booking.cancelRequestedAt) {
      await tx
        .update(bookings)
        .set({ cancelRequestedAt: now, cancelRequestReason: reason || null })
        .where(eq(bookings.id, booking.id));
      await writeAudit(tx, {
        action: 'booking.cancel_requested',
        entity: 'booking',
        entityId: booking.id,
        before: { status: booking.status },
        after: { status: booking.status, code: booking.code, reason: reason || null },
      });
    }
    return { result: 'requested' as const };
  });
}

/** Admin menolak pengajuan pembatalan (alasan wajib, dikirim ke pelanggan); booking tetap Confirmed. */
export async function declineCancelRequest(
  db: Db,
  input: { bookingId: string; actorId: string; reason: string },
) {
  const reason = cleanReason(input.reason, true);
  return db.transaction(async (tx) => {
    const [booking] = await tx
      .select()
      .from(bookings)
      .where(eq(bookings.id, input.bookingId))
      .for('update');
    if (!booking) throw new BookingError('booking_not_found', 'Booking tidak ditemukan');
    if (!booking.cancelRequestedAt) {
      throw new BookingError('invalid_state', 'Tidak ada pengajuan pembatalan untuk booking ini');
    }
    await tx
      .update(bookings)
      .set({ cancelRequestedAt: null, cancelRequestReason: null })
      .where(eq(bookings.id, booking.id));
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'booking.cancel_request_declined',
      entity: 'booking',
      entityId: booking.id,
      before: { cancelRequested: true },
      after: { code: booking.code, reason },
    });
    await queueEmail(tx, {
      template: 'cancel_request_declined',
      to: booking.contactEmail,
      payload: { kode_booking: booking.code, nama: booking.contactName, alasan: reason },
    });
  });
}
