import { and, asc, eq, inArray } from 'drizzle-orm';
import { formatDateShort, formatRupiah, todayInJakarta } from '../../lib/format';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import type { Executor } from '../../server/db/codes';
import { bookings, payments, tripSchedules, trips } from '../../server/db/schema';
import { queueEmail } from '../../server/outbox';
import { holdSeats, releaseSeats } from '../schedules/quota';
import { computeBalanceDueDate, hasOpenRefund, paidAndRest } from './balance';
import { REASON_MAX, REASON_MIN, requestRefundsWithin } from './cancel';
import { BookingError } from './errors';
import { planMove, type MovePlan, type MovePlanInput } from './move-plan';
import { bookability } from './schedule';
import { getBookingSettings } from './settings';

type Db = ReturnType<typeof getDb>;

/**
 * Pindah jadwal oleh staf (izin `reservasi.kelola`, diperiksa pemanggil). Aturan bisnis:
 *  - Hanya booking Open Trip berstatus `pending_payment`, `confirmed`, atau `needs_attention` (DP masuk tetapi kursi habis:
 *    jalan keluar selain refund). Tujuan harus jadwal LAIN dari paket yang sama yang masih bisa dipesan dan cukup kursinya.
 *  - Harga mengikuti jadwal tujuan (`planMove`, move-plan.ts): lebih mahal = selisih ditagih lewat pelunasan; lebih
 *    murah = kelebihan bayar dikembalikan penuh lewat refund yang menunggu Owner. Pindah jadwal tanpa biaya.
 *    Kebijakan batal tetap yang tercatat di booking; pembayaran yang sudah masuk tidak berubah.
 *  - Kursi jadwal tujuan ditahan atomik lebih dulu; baru kursi lama dilepas. Kedua baris jadwal dikunci berurutan
 *    menurut id agar dua pemindahan berlawanan arah tidak saling kunci mati.
 *  - Booking `confirmed` yang masih berutang mendapat batas pelunasan baru dari tanggal berangkat baru (pengingat diulang);
 *    `needs_attention` menjadi `confirmed` begitu kursi tujuan didapat.
 *  - Ditahan bila ada bukti pembayaran menunggu verifikasi, ada pengajuan pembatalan dari pelanggan, atau hold sudah berakhir.
 *  - Alasan wajib (3 sampai 500 karakter), dicatat di audit; pemesan menerima email tanggal baru.
 */
const MOVABLE = ['pending_payment', 'confirmed', 'needs_attention'] as const;
const HOLDS_SEATS = new Set<string>(['pending_payment', 'confirmed']);

export interface MovableSchedule {
  id: string;
  departureDate: string;
  returnDate: string;
  left: number;
  /** Harga per orang dewasa jadwal ini. */
  price: number;
  /** Harga booking bila dipindah ke jadwal ini (pratinjau; transaksi pindah menghitung ulang). */
  plan: MovePlan;
}

type MovableBooking = Pick<
  typeof bookings.$inferSelect,
  | 'id'
  | 'scheduleId'
  | 'seatCount'
  | 'status'
  | 'priceLines'
  | 'dpPercent'
  | 'dpAmount'
  | 'totalAmount'
>;

const planFor = (
  booking: MovableBooking,
  paid: number,
  schedule: { priceOverride: number | null },
  trip: { basePrice: number | null; childPrice: number | null },
) => {
  const unit = schedule.priceOverride ?? trip.basePrice;
  if (unit === null) return null;
  return planMove({
    status: booking.status as MovePlanInput['status'],
    priceLines: booking.priceLines,
    total: booking.totalAmount,
    dpPercent: booking.dpPercent,
    dpAmount: booking.dpAmount,
    paid: booking.status === 'pending_payment' ? 0 : paid,
    adultUnitNew: unit,
    childFollowsAdult: trip.childPrice === null,
  });
};

/** Jadwal tujuan yang sah untuk sebuah booking: paket sama, terbuka, mendatang, cukup kursi; beserta harga barunya. */
export async function listMovableSchedules(
  db: Executor,
  booking: MovableBooking,
  now: Date = new Date(),
): Promise<MovableSchedule[]> {
  if (!booking.scheduleId || (await hasOpenRefund(db, booking.id))) return [];
  const [current] = await db
    .select({
      tripId: tripSchedules.tripId,
      basePrice: trips.basePrice,
      childPrice: trips.childPrice,
    })
    .from(tripSchedules)
    .innerJoin(trips, eq(trips.id, tripSchedules.tripId))
    .where(eq(tripSchedules.id, booking.scheduleId));
  if (!current) return [];
  const { paid } = await paidAndRest(db, booking.id, booking.totalAmount);
  const rows = await db
    .select({ schedule: tripSchedules })
    .from(tripSchedules)
    .where(and(eq(tripSchedules.tripId, current.tripId), eq(tripSchedules.status, 'open')))
    .orderBy(asc(tripSchedules.departureDate))
    .limit(100);
  return rows.flatMap((r) => {
    const ok =
      r.schedule.id !== booking.scheduleId &&
      bookability(r.schedule, now) === 'ok' &&
      r.schedule.capacity - r.schedule.seatsTaken >= booking.seatCount;
    const plan = ok ? planFor(booking, paid, r.schedule, current) : null;
    if (!plan) return [];
    return [
      {
        id: r.schedule.id,
        departureDate: r.schedule.departureDate,
        returnDate: r.schedule.returnDate,
        left: r.schedule.capacity - r.schedule.seatsTaken,
        price: (r.schedule.priceOverride ?? current.basePrice)!,
        plan,
      },
    ];
  });
}

export async function moveBookingWithin(
  tx: Executor,
  input: { bookingId: string; actorId: string; targetScheduleId: string; reason: string },
  now: Date = new Date(),
) {
  const reason = input.reason.trim();
  if (reason.length < REASON_MIN || reason.length > REASON_MAX) {
    throw new BookingError('reason_required', 'Alasan wajib diisi (3 sampai 500 karakter)');
  }
  const [booking] = await tx
    .select()
    .from(bookings)
    .where(eq(bookings.id, input.bookingId))
    .for('update');
  if (!booking) throw new BookingError('booking_not_found', 'Booking tidak ditemukan');
  if (!booking.scheduleId || booking.type !== 'open') {
    throw new BookingError('move_invalid', 'Hanya booking Open Trip yang bisa dipindah jadwal');
  }
  if (!(MOVABLE as readonly string[]).includes(booking.status)) {
    throw new BookingError('invalid_state', 'Booking ini tidak bisa dipindah jadwal', {
      status: booking.status,
    });
  }
  if (booking.cancelRequestedAt) {
    throw new BookingError(
      'invalid_state',
      'Ada pengajuan pembatalan dari pelanggan. Putuskan dulu sebelum memindahkan jadwal.',
    );
  }
  if (
    booking.status === 'pending_payment' &&
    booking.holdExpiresAt &&
    booking.holdExpiresAt < now
  ) {
    throw new BookingError('hold_expired', 'Kursi booking ini sudah berakhir masa tahannya');
  }
  const [waiting] = await tx
    .select({ id: payments.id })
    .from(payments)
    .where(and(eq(payments.bookingId, booking.id), eq(payments.status, 'needs_verification')))
    .limit(1);
  if (waiting) {
    throw new BookingError(
      'cancel_blocked',
      'Ada bukti pembayaran yang belum diverifikasi. Putuskan dulu sebelum memindahkan jadwal.',
    );
  }
  if (await hasOpenRefund(tx, booking.id)) {
    throw new BookingError(
      'refund_open',
      'Masih ada refund yang belum selesai. Putuskan dan transfer dulu sebelum memindahkan jadwal.',
    );
  }
  if (input.targetScheduleId === booking.scheduleId) {
    throw new BookingError('move_invalid', 'Pilih jadwal yang berbeda dari jadwal sekarang');
  }

  // Kunci kedua jadwal menurut urutan id (cegah kunci mati antar pemindahan berlawanan arah).
  const locked = await tx
    .select()
    .from(tripSchedules)
    .where(inArray(tripSchedules.id, [booking.scheduleId, input.targetScheduleId]))
    .orderBy(asc(tripSchedules.id))
    .for('update');
  const from = locked.find((s) => s.id === booking.scheduleId);
  const to = locked.find((s) => s.id === input.targetScheduleId);
  if (!from) throw new BookingError('schedule_not_found', 'Jadwal asal tidak ditemukan');
  if (!to) throw new BookingError('schedule_not_found', 'Jadwal tujuan tidak ditemukan');
  if (to.tripId !== from.tripId) {
    throw new BookingError('move_invalid', 'Jadwal tujuan harus dari paket yang sama');
  }
  const can = bookability(to, now);
  if (can === 'full') {
    throw new BookingError('quota_insufficient', 'Jadwal tujuan sudah penuh', {
      seatsLeft: 0,
      requested: booking.seatCount,
    });
  }
  if (can !== 'ok') {
    throw new BookingError('schedule_unavailable', 'Jadwal tujuan tidak bisa dipesan', {
      reason: can,
    });
  }
  const [trip] = await tx
    .select({ title: trips.title, basePrice: trips.basePrice, childPrice: trips.childPrice })
    .from(trips)
    .where(eq(trips.id, to.tripId));
  const { paid } = await paidAndRest(tx, booking.id, booking.totalAmount);
  const plan = trip ? planFor(booking, paid, to, trip) : null;
  if (!trip || !plan) {
    throw new BookingError('move_invalid', 'Harga jadwal tujuan belum ditentukan');
  }

  const held = await holdSeats(tx, to.id, booking.seatCount);
  if (!held) {
    throw new BookingError('quota_insufficient', 'Kursi di jadwal tujuan tidak mencukupi', {
      seatsLeft: Math.max(0, to.capacity - to.seatsTaken),
      requested: booking.seatCount,
    });
  }
  const holding = HOLDS_SEATS.has(booking.status);
  if (holding) await releaseSeats(tx, from.id, booking.seatCount);

  // Status dan pelunasan mengikuti tanggal berangkat dan total baru. Sudah membayar DP (Confirmed atau kursi habis):
  // ada sisa = due dengan batas dari tanggal berangkat baru (pengingat diulang); lunas = paid.
  let status = booking.status;
  let balanceStatus = booking.balanceStatus;
  let balanceDueDate = booking.balanceDueDate;
  let balanceRemindedAt = booking.balanceRemindedAt;
  const recovering = booking.status === 'needs_attention';
  if (booking.status !== 'pending_payment') {
    status = 'confirmed';
    if (plan.rest > 0) {
      balanceStatus = 'due';
      balanceDueDate = computeBalanceDueDate({
        departure: to.departureDate,
        dueDays: (await getBookingSettings(tx)).balanceDueDays,
        today: todayInJakarta(now),
      });
      balanceRemindedAt = null;
    } else {
      balanceStatus = booking.balanceStatus ? 'paid' : null;
      balanceDueDate = null;
      balanceRemindedAt = null;
    }
  }
  await tx
    .update(bookings)
    .set({
      scheduleId: to.id,
      status,
      priceLines: plan.lines,
      totalAmount: plan.total,
      dpAmount: plan.dpAmount,
      balanceStatus,
      balanceDueDate,
      balanceRemindedAt,
    })
    .where(eq(bookings.id, booking.id));
  if (booking.status === 'pending_payment' && plan.dpAmount !== booking.dpAmount) {
    // Tagihan DP yang belum dibayar mengikuti DP baru.
    await tx
      .update(payments)
      .set({ amount: plan.dpAmount })
      .where(
        and(
          eq(payments.bookingId, booking.id),
          eq(payments.kind, 'dp'),
          eq(payments.status, 'pending'),
        ),
      );
  }
  const refunds = await requestRefundsWithin(tx, {
    bookingId: booking.id,
    code: booking.code,
    amount: plan.refund,
    reason: `Selisih harga pindah jadwal: ${reason}`,
    percent: 100,
    actorId: input.actorId,
  });

  await writeAudit(tx, {
    actorId: input.actorId,
    action: 'booking.moved',
    entity: 'booking',
    entityId: booking.id,
    before: {
      status: booking.status,
      scheduleId: from.id,
      departure: from.departureDate,
      total: booking.totalAmount,
    },
    after: {
      status,
      code: booking.code,
      scheduleId: to.id,
      departure: to.departureDate,
      seats: booking.seatCount,
      total: plan.total,
      refund: plan.refund,
      reason,
    },
  });
  await queueEmail(tx, {
    template: 'booking_moved',
    to: booking.contactEmail,
    payload: {
      kode_booking: booking.code,
      nama: booking.contactName,
      paket: trip.title,
      tanggal_lama: from.departureDate,
      tanggal_baru: to.departureDate,
      ...(plan.difference !== 0
        ? {
            total_baru: formatRupiah(plan.total),
            selisih: formatRupiah(Math.abs(plan.difference)),
            arah: plan.difference > 0 ? 'naik' : 'turun',
          }
        : {}),
      ...(plan.refund > 0 ? { refund: formatRupiah(plan.refund) } : {}),
      ...(balanceStatus === 'due' && balanceDueDate
        ? { jatuh_tempo: formatDateShort(balanceDueDate) }
        : {}),
    },
  });
  return {
    code: booking.code,
    status,
    from: from.departureDate,
    to: to.departureDate,
    recovered: recovering,
    total: plan.total,
    difference: plan.difference,
    refund: plan.refund,
    refunds,
  };
}

export async function moveBooking(
  db: Db,
  input: { bookingId: string; actorId: string; targetScheduleId: string; reason: string },
  now: Date = new Date(),
) {
  return db.transaction((tx) => moveBookingWithin(tx, input, now));
}
