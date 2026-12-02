import { and, eq, lt, notExists, sql } from 'drizzle-orm';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import { bookings, payments, proposals, quoteRequests } from '../../server/db/schema';
import { releaseSeats } from '../schedules/quota';

type Db = ReturnType<typeof getDb>;

/**
 * Melepas hold yang sudah berakhir (PRD 7.2): booking `pending_payment` yang batasnya lewat menjadi `expired`,
 * pembayaran `pending` menjadi `expired`, dan kursi dikembalikan ke jadwal. Dijalankan job berkala.
 *
 * Booking yang bukti bayarnya sudah masuk antrean verifikasi (`needs_verification`) TIDAK dikedaluwarsakan:
 * pelanggan sudah membayar dan keputusan ada di admin, bukan di jam. Idempotent dan aman dijalankan paralel:
 * baris dikunci (`SKIP LOCKED`) dan hanya diproses bila statusnya masih `pending_payment`, sehingga kursi
 * tidak pernah dilepas dua kali.
 */
export async function expireHolds(db: Db, now: Date = new Date(), batchSize = 100) {
  return db.transaction(async (tx) => {
    const due = await tx
      .select({
        id: bookings.id,
        scheduleId: bookings.scheduleId,
        seats: bookings.seatCount,
        code: bookings.code,
        type: bookings.type,
        proposalId: bookings.proposalId,
      })
      .from(bookings)
      .where(
        and(
          eq(bookings.status, 'pending_payment'),
          lt(bookings.holdExpiresAt, now),
          notExists(
            tx
              .select({ one: sql`1` })
              .from(payments)
              .where(
                and(eq(payments.bookingId, bookings.id), eq(payments.status, 'needs_verification')),
              ),
          ),
        ),
      )
      .limit(batchSize)
      .for('update', { skipLocked: true });

    for (const b of due) {
      await tx.update(bookings).set({ status: 'expired' }).where(eq(bookings.id, b.id));
      await tx
        .update(payments)
        .set({ status: 'expired' })
        .where(and(eq(payments.bookingId, b.id), eq(payments.status, 'pending')));
      if (b.scheduleId) await releaseSeats(tx, b.scheduleId, b.seats);
      // Private Trip: DP tidak masuk sampai batas bayar. Permintaan kembali Disetujui supaya admin bisa membuat
      // booking baru dari proposal yang sama (kode booking baru); tanpa ini permintaan buntu di "Jadi booking".
      if (b.type === 'private' && b.proposalId) {
        const [p] = await tx
          .select({ requestId: proposals.quoteRequestId })
          .from(proposals)
          .where(eq(proposals.id, b.proposalId));
        if (p) {
          const reopened = await tx
            .update(quoteRequests)
            .set({ status: 'approved' })
            .where(and(eq(quoteRequests.id, p.requestId), eq(quoteRequests.status, 'converted')))
            .returning({ id: quoteRequests.id });
          if (reopened.length > 0) {
            await writeAudit(tx, {
              action: 'quote_request.reopened',
              entity: 'quote_request',
              entityId: p.requestId,
              before: { status: 'converted' },
              after: { status: 'approved', cause: 'booking_expired', bookingCode: b.code },
            });
          }
        }
      }
      await writeAudit(tx, {
        action: 'booking.expired',
        entity: 'booking',
        entityId: b.id,
        before: { status: 'pending_payment' },
        after: { status: 'expired', code: b.code, releasedSeats: b.seats },
      });
    }
    return { expired: due.length };
  });
}
