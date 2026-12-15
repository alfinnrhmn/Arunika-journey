import { eq } from 'drizzle-orm';
import { formatRupiah, todayInJakarta } from '../../lib/format';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import type { Executor } from '../../server/db/codes';
import { bookings, payments } from '../../server/db/schema';
import { queueEmail } from '../../server/outbox';
import { addDaysIso } from '../quotes/proposal-schemas';
import { holdSeats, releaseSeats } from '../schedules/quota';
import {
  computeBalanceDueDate,
  departureOf,
  OVERDUE_CANCEL_GRACE_DAYS,
  tripLabelOf,
} from './balance';
import { BookingError } from './errors';
import { PRIVATE_DP_RETRY_HOURS } from './private-policy';
import { getBookingSettings } from './settings';

type Db = ReturnType<typeof getDb>;

/**
 * Keputusan admin atas bukti transfer (DB-04). Izin (Owner dan Admin Operasional) diperiksa oleh pemanggil
 * (rute/Action) sebelum fungsi ini; `actorId` wajib agar setiap keputusan tercatat di log audit.
 */

/**
 * Menyetujui pembayaran: `needs_verification` menjadi `paid`, booking menjadi `confirmed`, dan sisa tagihan
 * ditandai `balance_status = due` (kosong bila DP sudah melunasi seluruhnya). Booking hanya bisa Confirmed lewat
 * jalan ini (PRD 7.3: pembayaran berhasil dan terverifikasi).
 *
 * Kasus tepi (PRD 7.2): bila hold sempat berakhir dan kursi sudah dilepas, kursi diambil lagi. Bila sudah tidak
 * ada, booking menjadi `needs_attention` (admin memutuskan refund atau pindah jadwal); tidak ada oversell diam-diam.
 */
export async function approvePayment(
  db: Db,
  input: { paymentId: string; actorId: string },
  now: Date = new Date(),
) {
  return db.transaction((tx) => approvePaymentWithin(tx, input, now));
}

/**
 * Mengunci booking lalu pembayarannya. SEMUA alur uang memakai urutan ini (juga unggah bukti, pembatalan, penyapu,
 * dan refund); urutan yang terbalik di satu tempat membuat dua transaksi saling menunggu (deadlock).
 */
async function lockPaymentCase(tx: Executor, paymentId: string) {
  const [ref] = await tx
    .select({ bookingId: payments.bookingId })
    .from(payments)
    .where(eq(payments.id, paymentId));
  if (!ref) throw new BookingError('payment_not_found', 'Pembayaran tidak ditemukan');
  const [booking] = await tx
    .select()
    .from(bookings)
    .where(eq(bookings.id, ref.bookingId))
    .for('update');
  if (!booking) throw new BookingError('booking_not_found', 'Booking tidak ditemukan');
  // Dibaca setelah booking terkunci, supaya statusnya tidak basi.
  const [payment] = await tx
    .select()
    .from(payments)
    .where(eq(payments.id, paymentId))
    .for('update');
  if (!payment) throw new BookingError('payment_not_found', 'Pembayaran tidak ditemukan');
  return { booking, payment };
}

/** Isi `approvePayment` di dalam transaksi pemanggil (dipakai juga oleh pencatatan pembayaran manual oleh staf). */
export async function approvePaymentWithin(
  tx: Executor,
  input: { paymentId: string; actorId: string },
  now: Date = new Date(),
) {
  {
    const { booking, payment } = await lockPaymentCase(tx, input.paymentId);
    if (payment.status !== 'needs_verification') {
      throw new BookingError('invalid_state', 'Pembayaran ini tidak sedang menunggu verifikasi', {
        status: payment.status,
      });
    }

    if (payment.kind === 'balance') {
      return approveBalance(tx, payment, booking, input.actorId, now);
    }

    let next: 'confirmed' | 'needs_attention';
    if (booking.status === 'pending_payment') {
      next = 'confirmed';
    } else if (booking.status === 'expired' || booking.status === 'needs_attention') {
      // Kursi sudah dilepas: coba ambil lagi secara atomik.
      const held = booking.scheduleId
        ? await holdSeats(tx, booking.scheduleId, booking.seatCount)
        : null;
      next = held ? 'confirmed' : 'needs_attention';
    } else {
      throw new BookingError('invalid_state', 'Status booking tidak memungkinkan persetujuan', {
        status: booking.status,
      });
    }

    await tx
      .update(payments)
      .set({ status: 'paid', paidAt: now, verifiedBy: input.actorId, verifiedAt: now })
      .where(eq(payments.id, payment.id));
    // Sisa tagihan: status `due` dan batas pelunasan dari tanggal berangkat (lihat balance.ts).
    const owes = next === 'confirmed' && booking.totalAmount > payment.amount;
    const balanceDueDate = owes
      ? computeBalanceDueDate({
          departure: await departureOf(tx, booking),
          dueDays: (await getBookingSettings(tx)).balanceDueDays,
          today: todayInJakarta(now),
        })
      : null;
    const [updated] = await tx
      .update(bookings)
      .set({
        status: next,
        balanceStatus: owes ? 'due' : null,
        balanceDueDate,
      })
      .where(eq(bookings.id, booking.id))
      .returning();

    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'payment.approved',
      entity: 'payment',
      entityId: payment.id,
      before: { status: 'needs_verification', bookingStatus: booking.status },
      after: { status: 'paid', bookingStatus: next, code: booking.code, amount: payment.amount },
    });

    if (next === 'confirmed') {
      // Open Trip: judul dan tanggal dari jadwal. Private Trip: tidak ada jadwal; tujuan dan tanggal dari permintaan.
      const { paket, tanggal } = await tripLabelOf(tx, booking);
      await queueEmail(tx, {
        template: 'booking_confirmed',
        to: booking.contactEmail,
        payload: {
          kode_booking: booking.code,
          nama: booking.contactName,
          paket,
          tanggal,
          total: formatRupiah(booking.totalAmount),
          dp: formatRupiah(payment.amount),
          ...(owes
            ? {
                sisa: formatRupiah(booking.totalAmount - payment.amount),
                jatuh_tempo: balanceDueDate ?? '',
              }
            : {}),
        },
      });
    }
    return { booking: updated!, status: next };
  }
}

/**
 * Menolak bukti transfer dengan alasan (wajib). Sesuai PRD 7.2, penolakan melepas hold: booking menjadi
 * `expired` dan kursi kembali ke jadwal; pelanggan memulai ulang dari langkah 1 (BK-10). Pengecualian Private
 * Trip: booking tetap `pending_payment` dengan tagihan DP baru (tidak ada kursi yang dilepas). Booking yang bukan
 * `pending_payment` (mis. `needs_attention`) hanya ditandai pembayarannya ditolak dan tidak diubah statusnya.
 */
export async function rejectPayment(
  db: Db,
  input: { paymentId: string; actorId: string; reason: string },
  now: Date = new Date(),
) {
  const reason = input.reason.trim();
  if (reason.length < 3) throw new BookingError('invalid_state', 'Alasan penolakan wajib diisi');

  return db.transaction(async (tx) => {
    const { booking, payment } = await lockPaymentCase(tx, input.paymentId);
    if (payment.status !== 'needs_verification') {
      throw new BookingError('invalid_state', 'Pembayaran ini tidak sedang menunggu verifikasi', {
        status: payment.status,
      });
    }

    await tx
      .update(payments)
      .set({ status: 'rejected', verifiedBy: input.actorId, verifiedAt: now })
      .where(eq(payments.id, payment.id));

    if (payment.kind === 'balance') {
      // Pelunasan ditolak: booking tetap Confirmed dan sisa tagihan tetap; pelanggan bisa mengunggah bukti baru
      // (tagihan pelunasan baru dibuat saat unggahan berikutnya). Tidak ada kursi yang dilepas.
      // Penolakan tidak boleh membuat booking langsung dibatalkan otomatis: batas yang sudah lewat atau hampir lewat
      // dimajukan agar pelanggan punya waktu mengunggah ulang. Email penolakan menyebut batasnya, jadi pengingat
      // otomatis tidak dikirim lagi.
      let dueDate = booking.balanceDueDate;
      // Tidak melewati hari berangkat; bila perjalanannya sudah lewat, batas lama dibiarkan.
      const today = todayInJakarta(now);
      const departure = await departureOf(tx, booking);
      const grace = addDaysIso(today, OVERDUE_CANCEL_GRACE_DAYS);
      const minDue = departure !== null && departure < grace ? departure : grace;
      if (booking.status === 'confirmed' && dueDate && minDue >= today && dueDate < minDue) {
        dueDate = minDue;
        await tx
          .update(bookings)
          .set({ balanceStatus: 'due', balanceDueDate: minDue, balanceRemindedAt: now })
          .where(eq(bookings.id, booking.id));
      }
      await writeAudit(tx, {
        actorId: input.actorId,
        action: 'payment.rejected',
        entity: 'payment',
        entityId: payment.id,
        before: {
          status: 'needs_verification',
          bookingStatus: booking.status,
          dueDate: booking.balanceDueDate,
        },
        after: { status: 'rejected', kind: 'balance', code: booking.code, reason, dueDate },
      });
      await queueEmail(tx, {
        template: 'payment_rejected',
        to: booking.contactEmail,
        payload: {
          kode_booking: booking.code,
          nama: booking.contactName,
          alasan: reason,
          tahap: 'pelunasan',
          jatuh_tempo: dueDate ?? '',
        },
      });
      return { bookingStatus: booking.status };
    }

    let bookingStatus = booking.status;
    if (booking.status === 'pending_payment' && booking.type === 'private') {
      // Private Trip: tidak ada kursi yang dilepas, dan permintaannya sudah "jadi booking". Booking tetap menunggu
      // pembayaran: dibuat tagihan DP baru dan batas bayar diperpanjang (tidak pernah dipersingkat) agar pelanggan
      // sempat mengunggah ulang. Tanpa ini penolakan satu bukti mematikan booking dan membuntukan permintaan.
      await tx.insert(payments).values({
        bookingId: booking.id,
        kind: 'dp',
        provider: 'manual',
        amount: payment.amount,
      });
      const retryUntil = new Date(now.getTime() + PRIVATE_DP_RETRY_HOURS * 3_600_000);
      const holdExpiresAt =
        booking.holdExpiresAt && booking.holdExpiresAt > retryUntil
          ? booking.holdExpiresAt
          : retryUntil;
      await tx.update(bookings).set({ holdExpiresAt }).where(eq(bookings.id, booking.id));
    } else if (booking.status === 'pending_payment') {
      await tx.update(bookings).set({ status: 'expired' }).where(eq(bookings.id, booking.id));
      if (booking.scheduleId) await releaseSeats(tx, booking.scheduleId, booking.seatCount);
      bookingStatus = 'expired';
    }

    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'payment.rejected',
      entity: 'payment',
      entityId: payment.id,
      before: { status: 'needs_verification', bookingStatus: booking.status },
      after: { status: 'rejected', bookingStatus, code: booking.code, reason },
    });
    await queueEmail(tx, {
      template: 'payment_rejected',
      to: booking.contactEmail,
      payload: { kode_booking: booking.code, nama: booking.contactName, alasan: reason },
    });
    return { bookingStatus };
  });
}

/**
 * Menyetujui bukti pelunasan: pembayaran `paid` dan `balance_status = paid`. Booking tetap `confirmed` (menjadi
 * `completed` oleh penyapu setelah perjalanan berakhir). Hanya booking yang memang punya sisa tagihan.
 */
async function approveBalance(
  tx: Executor,
  payment: typeof payments.$inferSelect,
  booking: typeof bookings.$inferSelect,
  actorId: string,
  now: Date,
) {
  if (
    booking.status !== 'confirmed' ||
    (booking.balanceStatus !== 'due' && booking.balanceStatus !== 'overdue')
  ) {
    throw new BookingError(
      'invalid_state',
      'Booking ini tidak punya sisa tagihan yang menunggu pelunasan',
      {
        status: booking.status,
      },
    );
  }
  await tx
    .update(payments)
    .set({ status: 'paid', paidAt: now, verifiedBy: actorId, verifiedAt: now })
    .where(eq(payments.id, payment.id));
  const [updated] = await tx
    .update(bookings)
    .set({ balanceStatus: 'paid' })
    .where(eq(bookings.id, booking.id))
    .returning();
  await writeAudit(tx, {
    actorId,
    action: 'payment.approved',
    entity: 'payment',
    entityId: payment.id,
    before: { status: 'needs_verification', balanceStatus: booking.balanceStatus },
    after: {
      status: 'paid',
      kind: 'balance',
      balanceStatus: 'paid',
      code: booking.code,
      amount: payment.amount,
    },
  });
  await queueEmail(tx, {
    template: 'balance_paid',
    to: booking.contactEmail,
    payload: {
      kode_booking: booking.code,
      nama: booking.contactName,
      jumlah: formatRupiah(payment.amount),
      total: formatRupiah(booking.totalAmount),
    },
  });
  return { booking: updated!, status: 'confirmed' as const };
}
