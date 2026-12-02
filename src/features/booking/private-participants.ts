import { and, asc, eq } from 'drizzle-orm';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import { bookingParticipants, bookings } from '../../server/db/schema';
import { hashToken } from './draft';
import { BookingError } from './errors';
import { fieldIssues, participantSchema } from './schemas';

/**
 * Daftar peserta booking Private Trip, diisi PELANGGAN di halaman pesanan setelah booking dibuat (Open Trip
 * mengumpulkannya di alur pemesanan; Private Trip tidak punya alur itu).
 *
 * Aturan:
 *  - Hanya pemegang token akses booking, hanya booking `private`, dan hanya selama `pending_payment` atau
 *    `confirmed` (setelah itu daftar menjadi catatan operasional, tidak diubah pelanggan).
 *  - Jumlah baris = jumlah peserta di booking (dewasa dulu, lalu anak). JENIS peserta ditentukan server dari
 *    urutan baris, tidak dipercaya dari klien. Baris yang namanya kosong dilewati (boleh diisi bertahap), tetapi
 *    `position` (1-based, sama dengan Open Trip) tetap menunjuk baris form agar isian berikutnya jatuh ke tempat yang sama.
 *  - Menyimpan = mengganti seluruh daftar dalam satu transaksi. Audit hanya mencatat jumlah, tidak ada nama.
 *
 * Galat bertipe: booking_not_found, invalid_state, draft_incomplete (`detail.issues`: peta bidang ke pesan).
 */
type Db = ReturnType<typeof getDb>;

export interface ParticipantRow {
  fullName: string;
  specialNeeds?: string | null;
}

export const EDITABLE_STATUSES = ['pending_payment', 'confirmed'] as const;

export async function savePrivateParticipants(
  db: Db,
  input: { code: string; token: string; rows: ParticipantRow[] },
) {
  return db.transaction(async (tx) => {
    if (!input.token) throw new BookingError('booking_not_found', 'Booking tidak ditemukan');
    const [booking] = await tx
      .select()
      .from(bookings)
      .where(
        and(eq(bookings.code, input.code), eq(bookings.accessTokenHash, hashToken(input.token))),
      )
      .for('update');
    if (!booking) throw new BookingError('booking_not_found', 'Booking tidak ditemukan');
    if (booking.type !== 'private') {
      throw new BookingError('invalid_state', 'Daftar peserta booking ini diisi saat pemesanan');
    }
    if (!(EDITABLE_STATUSES as readonly string[]).includes(booking.status)) {
      throw new BookingError('invalid_state', 'Daftar peserta tidak lagi dapat diubah', {
        status: booking.status,
      });
    }
    if (input.rows.length !== booking.seatCount) {
      throw new BookingError('draft_incomplete', 'Jumlah baris peserta tidak sesuai', {
        issues: { participants: `Harus ${booking.seatCount} baris peserta` },
      });
    }

    const issues: Record<string, string> = {};
    const values: (typeof bookingParticipants.$inferInsert)[] = [];
    input.rows.forEach((row, i) => {
      if (!row.fullName?.trim()) {
        // Baris kosong dilewati, tetapi catatan tanpa nama tidak punya pemilik.
        if (row.specialNeeds?.trim())
          issues[`${i}.fullName`] = 'Isi nama peserta untuk catatan ini';
        return;
      }
      const parsed = participantSchema.safeParse({
        fullName: row.fullName,
        kind: i < booking.adults ? 'adult' : 'child',
        specialNeeds: row.specialNeeds,
      });
      if (!parsed.success) {
        Object.assign(issues, fieldIssues(parsed.error, String(i)));
        return;
      }
      values.push({
        bookingId: booking.id,
        position: i + 1,
        fullName: parsed.data.fullName,
        kind: parsed.data.kind,
        specialNeeds: parsed.data.specialNeeds,
      });
    });
    if (Object.keys(issues).length > 0) {
      throw new BookingError('draft_incomplete', 'Data peserta belum benar', { issues });
    }

    await tx.delete(bookingParticipants).where(eq(bookingParticipants.bookingId, booking.id));
    if (values.length > 0) await tx.insert(bookingParticipants).values(values);
    await writeAudit(tx, {
      action: 'booking.participants_saved',
      entity: 'booking',
      entityId: booking.id,
      after: { filled: values.length, total: booking.seatCount },
    });
    return { filled: values.length, total: booking.seatCount };
  });
}

/** Isian tersimpan menurut baris form (0..seatCount-1); baris yang belum diisi tidak ada. */
export async function loadParticipantRows(db: Db, bookingId: string) {
  const rows = await db
    .select({
      position: bookingParticipants.position,
      fullName: bookingParticipants.fullName,
      specialNeeds: bookingParticipants.specialNeeds,
    })
    .from(bookingParticipants)
    .where(eq(bookingParticipants.bookingId, bookingId))
    .orderBy(asc(bookingParticipants.position));
  return new Map(rows.map((r) => [r.position - 1, r]));
}
