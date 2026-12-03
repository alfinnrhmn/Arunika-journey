import { and, eq, gt, sql } from 'drizzle-orm';
import { formatRupiah, todayInJakarta } from '../../lib/format';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import type { Executor } from '../../server/db/codes';
import {
  bookingParticipants,
  bookings,
  payments,
  refunds,
  tripSchedules,
  trips,
} from '../../server/db/schema';
import { queueEmail } from '../../server/outbox';
import { holdSeats, releaseSeats } from '../schedules/quota';
import { computeBalanceDueDate, paidAndRest } from './balance';
import {
  allocateRefund,
  cancellationQuote,
  REASON_MAX,
  REASON_MIN,
  refundableRows,
} from './cancel';
import { BookingError } from './errors';
import { ADULT_LABEL, planPartyChange, type PartyPlan } from './party-plan';
import { bookability } from './schedule';
import { fieldIssues, partySchema } from './schemas';
import { getBookingSettings } from './settings';

type Db = ReturnType<typeof getDb>;
type Booking = typeof bookings.$inferSelect;

/**
 * Ubah jumlah peserta (dewasa dan anak) oleh staf (izin `reservasi.kelola`, diperiksa pemanggil). Aturan bisnis:
 *  - Hanya Open Trip berstatus `pending_payment` (masa tahan belum berakhir) atau `confirmed`, sebelum hari berangkat.
 *    Ditolak bila ada bukti bayar menunggu verifikasi atau pengajuan pembatalan pelanggan (putuskan dulu).
 *  - Harga mengikuti `planPartyChange` (party-plan.ts): harga per orang beku; pengurangan pada booking Confirmed yang
 *    membuat uang masuk melebihi total baru diperlakukan sebagai pembatalan sebagian menurut kebijakan batal hari ini.
 *    Refund selalu menunggu Owner, lewat jalur refund yang sama dengan pembatalan.
 *  - Kursi: tambah lewat `holdSeats` (atomik; jadwal harus masih bisa dipesan), kurang lewat `releaseSeats`.
 *  - Peserta: baris di luar jumlah kursi baru dihapus (urutan terakhir dulu); jenis ditentukan ulang dari urutan baris
 *    (dewasa dulu). Staf memeriksa nama lewat Ubah data pemesan dan peserta.
 *  - Satu transaksi: booking dikunci dulu, lalu jadwalnya (urutan yang sama dengan pindah jadwal). Alasan wajib (audit).
 *    Email ke pemesan. Audit `booking.party_changed` tanpa data pribadi.
 */
export const PARTY_CHANGEABLE = ['pending_payment', 'confirmed'] as const;

export interface PartyChangeInput {
  bookingId: string;
  actorId: string;
  adults: number;
  children: number;
  reason: string;
}

/** Teks jumlah peserta untuk tampilan dan email, mis. "2 dewasa, 1 anak". */
export const partyText = (adults: number, children: number) =>
  children > 0 ? `${adults} dewasa, ${children} anak` : `${adults} dewasa`;

/** Apakah booking ini bisa diubah jumlah pesertanya sekarang (tanpa membaca pembayaran); untuk menampilkan tombol. */
export function partyChangeable(
  booking: Pick<Booking, 'type' | 'scheduleId' | 'status' | 'holdExpiresAt' | 'cancelRequestedAt'>,
  now: Date = new Date(),
) {
  if (booking.type !== 'open' || !booking.scheduleId || booking.cancelRequestedAt) return false;
  if (booking.status === 'confirmed') return true;
  return (
    booking.status === 'pending_payment' && !!booking.holdExpiresAt && booking.holdExpiresAt > now
  );
}

/**
 * Pemeriksaan bersama pratinjau dan simpan. `lockSchedule` = dalam transaksi simpan (jadwal dikunci). Mengembalikan
 * rencana beserta jadwal; tidak menulis apa pun.
 */
async function prepare(
  exec: Executor,
  booking: Booking,
  party: { adults: number; children: number },
  now: Date,
  lockSchedule: boolean,
) {
  if (!partyChangeable(booking, now)) {
    if (booking.status === 'pending_payment' && booking.type === 'open') {
      throw new BookingError('hold_expired', 'Masa tahan kursi booking ini sudah berakhir');
    }
    throw new BookingError('invalid_state', 'Jumlah peserta booking ini tidak bisa diubah', {
      status: booking.status,
    });
  }
  const [waiting] = await exec
    .select({ id: payments.id })
    .from(payments)
    .where(and(eq(payments.bookingId, booking.id), eq(payments.status, 'needs_verification')))
    .limit(1);
  if (waiting) {
    throw new BookingError(
      'cancel_blocked',
      'Ada bukti pembayaran yang belum diverifikasi. Putuskan dulu sebelum mengubah peserta.',
    );
  }

  const settings = await getBookingSettings(exec);
  const parsed = partySchema(settings.maxParticipants).safeParse(party);
  if (!parsed.success) {
    throw new BookingError('party_invalid', 'Jumlah peserta tidak valid', {
      issues: fieldIssues(parsed.error),
    });
  }

  const base = exec
    .select({ schedule: tripSchedules, childPrice: trips.childPrice })
    .from(tripSchedules)
    .innerJoin(trips, eq(trips.id, tripSchedules.tripId))
    .where(eq(tripSchedules.id, booking.scheduleId!));
  const [row] = lockSchedule ? await base.for('update', { of: tripSchedules }) : await base;
  if (!row) throw new BookingError('schedule_not_found', 'Jadwal booking tidak ditemukan');
  const schedule = row.schedule;
  if (schedule.departureDate <= todayInJakarta(now)) {
    throw new BookingError(
      'invalid_state',
      'Jumlah peserta tidak bisa diubah pada atau setelah hari berangkat',
    );
  }

  const { paid } = await paidAndRest(exec, booking.id, booking.totalAmount);
  const quote = booking.status === 'confirmed' ? await cancellationQuote(exec, booking, now) : null;
  const adultUnit = booking.priceLines.find((l) => l.label === ADULT_LABEL)?.unitPrice ?? 0;
  const plan = planPartyChange(
    {
      status: booking.status as 'pending_payment' | 'confirmed',
      adults: booking.adults,
      children: booking.children,
      priceLines: booking.priceLines,
      dpPercent: booking.dpPercent,
      dpAmount: booking.dpAmount,
      paid,
      childUnitNow: row.childPrice ?? adultUnit,
      refundPercent: quote?.percent ?? 0,
    },
    parsed.data,
  );

  // Tambah kursi hanya selama jadwal masih bisa dipesan; kuota akhirnya diputuskan atomik oleh holdSeats.
  const seatsLeft = Math.max(0, schedule.capacity - schedule.seatsTaken);
  if (plan.seatDelta > 0) {
    const can = bookability(schedule, now);
    if (can === 'full' || seatsLeft < plan.seatDelta) {
      throw new BookingError('quota_insufficient', 'Kursi di jadwal ini tidak mencukupi', {
        seatsLeft,
        requested: plan.seatDelta,
      });
    }
    if (can !== 'ok') {
      throw new BookingError('schedule_unavailable', 'Jadwal ini sudah tidak menerima pemesanan', {
        reason: can,
      });
    }
  }
  return { plan, schedule, paid, percent: quote?.percent ?? null, settings, seatsLeft };
}

/** Pratinjau tanpa menulis apa pun (untuk layar konfirmasi). Galat sama dengan simpan. */
export async function previewPartyChange(
  db: Executor,
  input: { bookingId: string; adults: number; children: number },
  now: Date = new Date(),
) {
  const [booking] = await db.select().from(bookings).where(eq(bookings.id, input.bookingId));
  if (!booking) throw new BookingError('booking_not_found', 'Booking tidak ditemukan');
  const r = await prepare(db, booking, input, now, false);
  return { booking, plan: r.plan, paid: r.paid, percent: r.percent, seatsLeft: r.seatsLeft };
}

export async function changePartySizeWithin(
  tx: Executor,
  input: PartyChangeInput,
  now: Date = new Date(),
): Promise<{ code: string; changed: boolean; plan: PartyPlan | null }> {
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
  if (booking.adults === input.adults && booking.children === input.children) {
    return { code: booking.code, changed: false, plan: null };
  }
  const { plan, schedule, paid, percent, settings } = await prepare(tx, booking, input, now, true);

  if (plan.seatDelta > 0) {
    const held = await holdSeats(tx, schedule.id, plan.seatDelta);
    if (!held) {
      throw new BookingError('quota_insufficient', 'Kursi di jadwal ini tidak mencukupi', {
        seatsLeft: Math.max(0, schedule.capacity - schedule.seatsTaken),
        requested: plan.seatDelta,
      });
    }
  } else if (plan.seatDelta < 0) {
    await releaseSeats(tx, schedule.id, -plan.seatDelta);
  }

  // Sisa tagihan (Confirmed): ada sisa = due (batas lama dipertahankan, atau dihitung bila baru muncul); lunas = paid.
  let balanceStatus = booking.balanceStatus;
  let balanceDueDate = booking.balanceDueDate;
  let balanceRemindedAt = booking.balanceRemindedAt;
  if (booking.status === 'confirmed') {
    if (plan.rest > 0) {
      if (balanceStatus !== 'due' && balanceStatus !== 'overdue') {
        balanceStatus = 'due';
        balanceDueDate = computeBalanceDueDate({
          departure: schedule.departureDate,
          dueDays: settings.balanceDueDays,
          today: todayInJakarta(now),
        });
        balanceRemindedAt = null;
      }
    } else {
      balanceStatus = balanceStatus ? 'paid' : null;
    }
  }

  await tx
    .update(bookings)
    .set({
      adults: plan.adults,
      children: plan.children,
      seatCount: plan.seatCount,
      priceLines: plan.lines,
      totalAmount: plan.total,
      dpAmount: plan.dpAmount,
      balanceStatus,
      balanceDueDate,
      balanceRemindedAt,
    })
    .where(eq(bookings.id, booking.id));
  if (booking.status === 'pending_payment' && plan.dpAmount > 0) {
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
  // Peserta: buang baris di luar kursi baru, lalu tetapkan ulang jenis dari urutan.
  await tx
    .delete(bookingParticipants)
    .where(
      and(
        eq(bookingParticipants.bookingId, booking.id),
        gt(bookingParticipants.position, plan.seatCount),
      ),
    );
  await tx
    .update(bookingParticipants)
    .set({
      kind: sql`case when ${bookingParticipants.position} <= ${plan.adults} then 'adult' else 'child' end::participant_kind`,
    })
    .where(eq(bookingParticipants.bookingId, booking.id));

  const created: { id: string; amount: number }[] = [];
  if (plan.refund > 0) {
    const split = allocateRefund(await refundableRows(tx, booking.id), plan.refund);
    if (!split) throw new BookingError('refund_invalid', 'Nominal refund melebihi yang dibayar');
    for (const part of split) {
      const [r] = await tx
        .insert(refunds)
        .values({
          paymentId: part.paymentId,
          amount: part.amount,
          reason: `Pengurangan peserta: ${reason}`,
          percent,
          requestedBy: input.actorId,
        })
        .returning({ id: refunds.id });
      created.push({ id: r!.id, amount: part.amount });
      await writeAudit(tx, {
        actorId: input.actorId,
        action: 'refund.requested',
        entity: 'refund',
        entityId: r!.id,
        after: { status: 'pending_approval', code: booking.code, amount: part.amount, percent },
      });
    }
  }

  await writeAudit(tx, {
    actorId: input.actorId,
    action: 'booking.party_changed',
    entity: 'booking',
    entityId: booking.id,
    before: {
      status: booking.status,
      adults: booking.adults,
      children: booking.children,
      total: booking.totalAmount,
    },
    after: {
      status: booking.status,
      code: booking.code,
      adults: plan.adults,
      children: plan.children,
      total: plan.total,
      seatDelta: plan.seatDelta,
      refund: plan.refund,
      fee: plan.fee,
      reason,
    },
  });

  const pending = booking.status === 'pending_payment';
  await queueEmail(tx, {
    template: 'booking_party_changed',
    to: booking.contactEmail,
    payload: {
      kode_booking: booking.code,
      nama: booking.contactName,
      paket:
        (
          await tx.select({ title: trips.title }).from(trips).where(eq(trips.id, schedule.tripId))
        )[0]?.title ?? '',
      tanggal: schedule.departureDate,
      peserta_lama: partyText(booking.adults, booking.children),
      peserta_baru: partyText(plan.adults, plan.children),
      total: formatRupiah(plan.total),
      ...(pending
        ? {
            dp: formatRupiah(plan.dpAmount),
            batas_bayar: booking.holdExpiresAt?.toISOString() ?? '',
          }
        : {
            dibayar: formatRupiah(paid),
            ...(plan.rest > 0
              ? { sisa: formatRupiah(plan.rest), jatuh_tempo: balanceDueDate ?? '' }
              : {}),
            ...(plan.refund > 0 ? { refund: formatRupiah(plan.refund) } : {}),
          }),
    },
  });
  return { code: booking.code, changed: true, plan };
}

export async function changePartySize(db: Db, input: PartyChangeInput, now: Date = new Date()) {
  return db.transaction((tx) => changePartySizeWithin(tx, input, now));
}
