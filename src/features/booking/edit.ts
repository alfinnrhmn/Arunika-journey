import { asc, eq } from 'drizzle-orm';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import type { Executor } from '../../server/db/codes';
import { bookingParticipants, bookings } from '../../server/db/schema';
import { BookingError } from './errors';
import { contactSchema, fieldIssues, participantSchema } from './schemas';

type Db = ReturnType<typeof getDb>;

/**
 * Ubah data pemesan dan peserta oleh staf (izin `reservasi.kelola`, diperiksa pemanggil): memperbaiki salah ketik nama,
 * email, nomor WhatsApp, dan daftar peserta TANPA membuat booking baru. Aturan bisnis:
 *  - Hanya booking `pending_payment`, `confirmed`, atau `needs_attention` (setelah selesai atau batal, data jadi arsip).
 *  - Jumlah peserta (dewasa dan anak) TIDAK bisa diubah di sini: itu mengubah harga dan kuota. Jumlah baris = jumlah kursi;
 *    jenis peserta (dewasa dulu, lalu anak) ditentukan server dari urutan baris. Baris tanpa nama dilewati.
 *  - Email yang diubah dipakai untuk Cek Status dan email berikutnya; email yang sudah masuk antrean tetap ke alamat lama.
 *  - Menyimpan = satu transaksi dengan booking terkunci. Tidak ada perubahan = tidak ada tulisan dan tidak ada audit.
 *  - Audit hanya mencatat NAMA bidang yang berubah, tidak pernah isinya (data pribadi).
 */
export const STAFF_EDITABLE_STATUSES = ['pending_payment', 'confirmed', 'needs_attention'] as const;

export interface DetailsRow {
  fullName: string;
  specialNeeds?: string | null;
}

export interface UpdateDetailsInput {
  bookingId: string;
  actorId: string;
  contact: { name: string; email: string; phone: string };
  participants: DetailsRow[];
}

export async function updateBookingDetailsWithin(tx: Executor, input: UpdateDetailsInput) {
  const [booking] = await tx
    .select()
    .from(bookings)
    .where(eq(bookings.id, input.bookingId))
    .for('update');
  if (!booking) throw new BookingError('booking_not_found', 'Booking tidak ditemukan');
  if (!(STAFF_EDITABLE_STATUSES as readonly string[]).includes(booking.status)) {
    throw new BookingError('invalid_state', 'Data booking ini tidak lagi dapat diubah', {
      status: booking.status,
    });
  }

  const issues: Record<string, string> = {};
  const contact = contactSchema.safeParse(input.contact);
  if (!contact.success) Object.assign(issues, fieldIssues(contact.error, 'contact'));
  if (input.participants.length !== booking.seatCount) {
    issues.participants = `Harus ${booking.seatCount} baris peserta`;
  }
  const rows: {
    position: number;
    fullName: string;
    kind: 'adult' | 'child';
    specialNeeds: string | null;
  }[] = [];
  input.participants.slice(0, booking.seatCount).forEach((row, i) => {
    if (!row.fullName?.trim()) {
      if (row.specialNeeds?.trim()) issues[`${i}.fullName`] = 'Isi nama peserta untuk catatan ini';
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
    rows.push({
      position: i + 1,
      fullName: parsed.data.fullName,
      kind: parsed.data.kind,
      specialNeeds: parsed.data.specialNeeds,
    });
  });
  if (Object.keys(issues).length > 0 || !contact.success) {
    throw new BookingError('draft_incomplete', 'Data belum benar', { issues });
  }

  const current = await tx
    .select({
      position: bookingParticipants.position,
      fullName: bookingParticipants.fullName,
      kind: bookingParticipants.kind,
      specialNeeds: bookingParticipants.specialNeeds,
    })
    .from(bookingParticipants)
    .where(eq(bookingParticipants.bookingId, booking.id))
    .orderBy(asc(bookingParticipants.position));
  const changed: string[] = [];
  if (contact.data.name !== booking.contactName) changed.push('contact_name');
  if (contact.data.email !== booking.contactEmail) changed.push('contact_email');
  if (contact.data.phone !== booking.contactPhone) changed.push('contact_phone');
  if (JSON.stringify(current) !== JSON.stringify(rows)) changed.push('participants');
  if (changed.length === 0) return { code: booking.code, changed };

  if (changed.some((c) => c.startsWith('contact_'))) {
    await tx
      .update(bookings)
      .set({
        contactName: contact.data.name,
        contactEmail: contact.data.email,
        contactPhone: contact.data.phone,
      })
      .where(eq(bookings.id, booking.id));
  }
  if (changed.includes('participants')) {
    await tx.delete(bookingParticipants).where(eq(bookingParticipants.bookingId, booking.id));
    if (rows.length > 0) {
      await tx
        .insert(bookingParticipants)
        .values(rows.map((r) => ({ ...r, bookingId: booking.id })));
    }
  }
  await writeAudit(tx, {
    actorId: input.actorId,
    action: 'booking.details_updated',
    entity: 'booking',
    entityId: booking.id,
    before: { status: booking.status },
    after: { status: booking.status, code: booking.code, fields: changed, filled: rows.length },
  });
  return { code: booking.code, changed };
}

export async function updateBookingDetails(db: Db, input: UpdateDetailsInput) {
  return db.transaction((tx) => updateBookingDetailsWithin(tx, input));
}
