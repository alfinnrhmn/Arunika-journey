import { and, eq, gt, sql } from 'drizzle-orm';
import { formatRupiah } from '../../lib/format';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import type { Executor } from '../../server/db/codes';
import { bookings, outbox } from '../../server/db/schema';
import { queueEmail } from '../../server/outbox';
import { paidAndRest, tripLabelOf } from './balance';
import { BookingError } from './errors';
import { issueAccessToken } from './status';

type Db = ReturnType<typeof getDb>;

/**
 * Kirim ulang email konfirmasi atau tagihan oleh staf (izin `reservasi.kelola`, diperiksa pemanggil). Gunanya menutup
 * celah setelah email pemesan diperbaiki: email yang sudah diantrekan tetap ke alamat lama, jadi staf mengirim ulang ke
 * alamat yang tersimpan SEKARANG. Aturan bisnis:
 *  - Jenis email ditentukan server dari status booking, bukan dipilih staf:
 *    - `pending_payment` (batas bayar belum lewat): tagihan DP. Open Trip memakai `booking_pending_payment` (pelanggan
 *      membuka halaman pesanan lewat Cek Status). Private Trip memakai `private_booking_link` dengan tautan bertoken BARU;
 *      token lama dicabut, karena token mentah tidak pernah disimpan.
 *    - `confirmed`: `booking_confirmed` dengan angka SAAT INI (sudah dibayar dan sisa dari pembayaran lunas, batas
 *      pelunasan tersimpan), bukan salinan email lama.
 *    - Status lain (hold berakhir, perlu perhatian, batal, selesai): ditolak `invalid_state`.
 *  - Jeda: email yang sama untuk booking yang sama tidak diantrekan lagi dalam `RESEND_COOLDOWN_MINUTES` menit
 *    (`resend_too_soon`), supaya klik berulang tidak membanjiri pelanggan.
 *  - Satu transaksi dengan booking terkunci. Audit `booking.email_resent` mencatat jenis email saja, tanpa alamat atau token.
 */
export const RESEND_COOLDOWN_MINUTES = 5;

export type ResendKind = 'tagihan' | 'konfirmasi';

/** Jenis email yang bisa dikirim ulang untuk booking ini sekarang, atau null. Dipakai halaman untuk menampilkan tombol. */
export function resendKindOf(
  booking: { status: string; holdExpiresAt: Date | null },
  now: Date = new Date(),
): ResendKind | null {
  if (booking.status === 'pending_payment') {
    return booking.holdExpiresAt && booking.holdExpiresAt > now ? 'tagihan' : null;
  }
  return booking.status === 'confirmed' ? 'konfirmasi' : null;
}

export async function resendBookingEmail(
  db: Db,
  input: { bookingId: string; actorId: string },
  now: Date = new Date(),
) {
  return db.transaction(async (tx) => {
    const [b] = await tx
      .select()
      .from(bookings)
      .where(eq(bookings.id, input.bookingId))
      .for('update');
    if (!b) throw new BookingError('booking_not_found', 'Booking tidak ditemukan');
    const kind = resendKindOf(b, now);
    if (!kind) {
      throw new BookingError('invalid_state', 'Tidak ada email yang bisa dikirim ulang', {
        status: b.status,
      });
    }
    const template =
      kind === 'konfirmasi'
        ? 'booking_confirmed'
        : b.type === 'private'
          ? 'private_booking_link'
          : 'booking_pending_payment';
    await assertCooldown(tx, b.code, template, now);

    let payload: Record<string, unknown>;
    if (template === 'private_booking_link') {
      const token = await issueAccessToken(tx, b.id);
      payload = {
        kode_booking: b.code,
        nama: b.contactName,
        total: formatRupiah(b.totalAmount),
        dp: formatRupiah(b.dpAmount),
        batas: b.holdExpiresAt!.toISOString(),
        link: `/pesanan/${b.code}?t=${token}`,
      };
    } else {
      const { paket, tanggal } = await tripLabelOf(tx, b);
      if (template === 'booking_pending_payment') {
        payload = {
          kode_booking: b.code,
          nama: b.contactName,
          paket,
          tanggal,
          total: formatRupiah(b.totalAmount),
          dp: formatRupiah(b.dpAmount),
          batas_bayar: b.holdExpiresAt!.toISOString(),
        };
      } else {
        const { paid, rest } = await paidAndRest(tx, b.id, b.totalAmount);
        payload = {
          kode_booking: b.code,
          nama: b.contactName,
          paket,
          tanggal,
          total: formatRupiah(b.totalAmount),
          dp: formatRupiah(paid),
          ...(rest > 0 ? { sisa: formatRupiah(rest), jatuh_tempo: b.balanceDueDate ?? '' } : {}),
        };
      }
    }

    await queueEmail(tx, { template, to: b.contactEmail, payload });
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'booking.email_resent',
      entity: 'booking',
      entityId: b.id,
      before: { status: b.status },
      after: { status: b.status, code: b.code, template },
    });
    return { code: b.code, kind, template };
  });
}

/** Tolak bila email yang sama untuk kode booking ini sudah diantrekan dalam jeda terakhir (terkirim atau belum). */
async function assertCooldown(tx: Executor, code: string, template: string, now: Date) {
  const since = new Date(now.getTime() - RESEND_COOLDOWN_MINUTES * 60_000);
  const [recent] = await tx
    .select({ id: outbox.id })
    .from(outbox)
    .where(
      and(
        eq(outbox.template, template),
        sql`${outbox.payload} ->> 'kode_booking' = ${code}`,
        gt(outbox.createdAt, since),
      ),
    )
    .limit(1);
  if (recent) {
    throw new BookingError('resend_too_soon', 'Email ini baru saja diantrekan', {
      minutes: RESEND_COOLDOWN_MINUTES,
    });
  }
}
