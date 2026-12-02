import { and, asc, eq, inArray } from 'drizzle-orm';
import { formatDateShort, todayInJakarta } from '../../lib/format';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import type { Executor } from '../../server/db/codes';
import { bookings, payments, tripSchedules, trips } from '../../server/db/schema';
import { queueEmail } from '../../server/outbox';
import { holdSeats, releaseSeats } from '../schedules/quota';
import { computeBalanceDueDate, paidAndRest } from './balance';
import { REASON_MAX, REASON_MIN } from './cancel';
import { BookingError } from './errors';
import { bookability } from './schedule';
import { getBookingSettings } from './settings';

type Db = ReturnType<typeof getDb>;

/**
 * Pindah jadwal oleh staf (izin `reservasi.kelola`, diperiksa pemanggil). Aturan bisnis:
 *  - Hanya booking Open Trip berstatus `pending_payment`, `confirmed`, atau `needs_attention` (DP masuk tetapi kursi habis:
 *    jalan keluar selain refund). Tujuan harus jadwal LAIN dari paket yang sama yang masih bisa dipesan dan cukup kursinya.
 *  - Harga, total, DP, dan kebijakan batal tetap yang dibekukan saat booking dibuat; selisih harga jadwal tidak ditagih
 *    atau dikembalikan. Pembayaran yang sudah masuk tidak berubah.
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
}

/** Jadwal tujuan yang sah untuk sebuah booking: paket sama, terbuka, mendatang, cukup kursi. */
export async function listMovableSchedules(
  db: Executor,
  booking: { scheduleId: string | null; seatCount: number },
  now: Date = new Date(),
): Promise<MovableSchedule[]> {
  if (!booking.scheduleId) return [];
  const [current] = await db
    .select({ tripId: tripSchedules.tripId })
    .from(tripSchedules)
    .where(eq(tripSchedules.id, booking.scheduleId));
  if (!current) return [];
  const rows = await db
    .select({ schedule: tripSchedules })
    .from(tripSchedules)
    .where(and(eq(tripSchedules.tripId, current.tripId), eq(tripSchedules.status, 'open')))
    .orderBy(asc(tripSchedules.departureDate))
    .limit(100);
  return rows
    .filter(
      (r) =>
        r.schedule.id !== booking.scheduleId &&
        bookability(r.schedule, now) === 'ok' &&
        r.schedule.capacity - r.schedule.seatsTaken >= booking.seatCount,
    )
    .map((r) => ({
      id: r.schedule.id,
      departureDate: r.schedule.departureDate,
      returnDate: r.schedule.returnDate,
      left: r.schedule.capacity - r.schedule.seatsTaken,
    }));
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
  const held = await holdSeats(tx, to.id, booking.seatCount);
  if (!held) {
    throw new BookingError('quota_insufficient', 'Kursi di jadwal tujuan tidak mencukupi', {
      seatsLeft: Math.max(0, to.capacity - to.seatsTaken),
      requested: booking.seatCount,
    });
  }
  const holding = HOLDS_SEATS.has(booking.status);
  if (holding) await releaseSeats(tx, from.id, booking.seatCount);

  // Status dan batas pelunasan mengikuti tanggal berangkat baru.
  let status = booking.status;
  let balanceStatus = booking.balanceStatus;
  let balanceDueDate = booking.balanceDueDate;
  let balanceRemindedAt = booking.balanceRemindedAt;
  const owesNow =
    booking.status === 'confirmed' &&
    (booking.balanceStatus === 'due' || booking.balanceStatus === 'overdue');
  const recovering = booking.status === 'needs_attention';
  if (owesNow || recovering) {
    const owes = owesNow || (await paidAndRest(tx, booking.id, booking.totalAmount)).rest > 0;
    status = 'confirmed';
    balanceStatus = owes ? 'due' : null;
    balanceDueDate = owes
      ? computeBalanceDueDate({
          departure: to.departureDate,
          dueDays: (await getBookingSettings(tx)).balanceDueDays,
          today: todayInJakarta(now),
        })
      : null;
    balanceRemindedAt = null;
  }
  await tx
    .update(bookings)
    .set({ scheduleId: to.id, status, balanceStatus, balanceDueDate, balanceRemindedAt })
    .where(eq(bookings.id, booking.id));

  await writeAudit(tx, {
    actorId: input.actorId,
    action: 'booking.moved',
    entity: 'booking',
    entityId: booking.id,
    before: { status: booking.status, scheduleId: from.id, departure: from.departureDate },
    after: {
      status,
      code: booking.code,
      scheduleId: to.id,
      departure: to.departureDate,
      seats: booking.seatCount,
      reason,
    },
  });
  const [trip] = await tx.select({ title: trips.title }).from(trips).where(eq(trips.id, to.tripId));
  await queueEmail(tx, {
    template: 'booking_moved',
    to: booking.contactEmail,
    payload: {
      kode_booking: booking.code,
      nama: booking.contactName,
      paket: trip?.title ?? '',
      tanggal_lama: from.departureDate,
      tanggal_baru: to.departureDate,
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
  };
}

export async function moveBooking(
  db: Db,
  input: { bookingId: string; actorId: string; targetScheduleId: string; reason: string },
  now: Date = new Date(),
) {
  return db.transaction((tx) => moveBookingWithin(tx, input, now));
}
