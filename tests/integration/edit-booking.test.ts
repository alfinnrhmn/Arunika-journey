import { afterAll, describe, expect, it } from 'vitest';
import { and, asc, eq } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import { auditLogs, bookingParticipants, bookings, users } from '../../src/server/db/schema';
import { BookingError, updateBookingDetails } from '../../src/features/booking';
import { makeBooking, makeSchedule, makeTrip } from './factories';

const db = () => getDb();
const uid = () => uuidv7().slice(-12);

afterAll(async () => {
  await closeDb();
});

async function staff() {
  const [u] = await db()
    .insert(users)
    .values({
      email: `ed-${uid()}@uji.example`,
      name: 'Staf Uji',
      role: 'admin_ops',
      status: 'active',
    })
    .returning();
  return u!;
}

/** Booking 3 kursi (2 dewasa, 1 anak) dengan dua peserta tersimpan. */
async function setup(
  status: 'pending_payment' | 'confirmed' | 'needs_attention' | 'cancelled' = 'confirmed',
) {
  const trip = await makeTrip();
  const schedule = await makeSchedule(trip.id, { capacity: 10, seatsTaken: 3 });
  const booking = await makeBooking(schedule.id, {
    status,
    adults: 2,
    children: 1,
    seatCount: 3,
    contactName: 'Nadia Putri',
    contactEmail: `ed-${uid()}@uji.example`,
    contactPhone: '081200000000',
    totalAmount: 3_000_000,
    dpAmount: 900_000,
  });
  await db()
    .insert(bookingParticipants)
    .values([
      { bookingId: booking.id, position: 1, fullName: 'Nadia Putri', kind: 'adult' },
      {
        bookingId: booking.id,
        position: 2,
        fullName: 'Bimo',
        kind: 'adult',
        specialNeeds: 'Vegetarian',
      },
    ]);
  return booking;
}

const contactOf = (b: typeof bookings.$inferSelect) => ({
  name: b.contactName,
  email: b.contactEmail,
  phone: b.contactPhone,
});
const people = (id: string) =>
  db()
    .select()
    .from(bookingParticipants)
    .where(eq(bookingParticipants.bookingId, id))
    .orderBy(asc(bookingParticipants.position));
const reload = async (id: string) =>
  (await db().select().from(bookings).where(eq(bookings.id, id)))[0]!;
const auditOf = (id: string) =>
  db()
    .select()
    .from(auditLogs)
    .where(and(eq(auditLogs.entityId, id), eq(auditLogs.action, 'booking.details_updated')));

describe('ubah data pemesan dan peserta oleh staf', () => {
  it('memperbaiki kontak dan peserta; jenis ditentukan server, harga dan kuota tidak berubah, audit tanpa isi', async () => {
    const s = await staff();
    const b = await setup();
    const newEmail = `ed-baru-${uid()}@uji.example`;
    const r = await updateBookingDetails(db(), {
      bookingId: b.id,
      actorId: s.id,
      contact: {
        name: '  Nadia P. Sari ',
        email: newEmail.toUpperCase(),
        phone: '+62 812 3456 7890',
      },
      participants: [
        { fullName: 'Nadia P. Sari' },
        { fullName: 'Bimo Santoso', specialNeeds: 'Tanpa kacang' },
        { fullName: 'Sari Kecil' },
      ],
    });
    expect(r.changed.sort()).toEqual([
      'contact_email',
      'contact_name',
      'contact_phone',
      'participants',
    ]);

    const after = await reload(b.id);
    expect(after.contactName).toBe('Nadia P. Sari');
    expect(after.contactEmail).toBe(newEmail);
    expect(after.contactPhone).toBe('081234567890');
    expect(after.totalAmount).toBe(3_000_000);
    expect(after.dpAmount).toBe(900_000);
    expect(after.seatCount).toBe(3);
    expect(after.status).toBe('confirmed');

    const list = await people(b.id);
    expect(list.map((p) => [p.position, p.fullName, p.kind, p.specialNeeds])).toEqual([
      [1, 'Nadia P. Sari', 'adult', null],
      [2, 'Bimo Santoso', 'adult', 'Tanpa kacang'],
      [3, 'Sari Kecil', 'child', null],
    ]);

    const logs = await auditOf(b.id);
    expect(logs).toHaveLength(1);
    expect(logs[0]!.actorId).toBe(s.id);
    const text = JSON.stringify(logs[0]!.diff);
    for (const secret of ['Nadia', 'Bimo', 'Santoso', newEmail, '081234567890', 'Tanpa kacang']) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain('contact_email');
  });

  it('tanpa perubahan: tidak menulis dan tidak ada audit', async () => {
    const s = await staff();
    const b = await setup();
    const r = await updateBookingDetails(db(), {
      bookingId: b.id,
      actorId: s.id,
      contact: contactOf(b),
      participants: [
        { fullName: 'Nadia Putri' },
        { fullName: 'Bimo', specialNeeds: 'Vegetarian' },
        { fullName: '' },
      ],
    });
    expect(r.changed).toEqual([]);
    expect(await auditOf(b.id)).toHaveLength(0);
  });

  it('mengosongkan nama menghapus baris itu; hanya yang berubah yang tercatat', async () => {
    const s = await staff();
    const b = await setup();
    const r = await updateBookingDetails(db(), {
      bookingId: b.id,
      actorId: s.id,
      contact: contactOf(b),
      participants: [{ fullName: 'Nadia Putri' }, { fullName: '' }, { fullName: '' }],
    });
    expect(r.changed).toEqual(['participants']);
    expect((await people(b.id)).map((p) => p.fullName)).toEqual(['Nadia Putri']);
    const after = await reload(b.id);
    expect(after.contactEmail).toBe(b.contactEmail);
  });

  it('data tidak valid ditolak seluruhnya dengan pesan per bidang, tanpa mengubah apa pun', async () => {
    const s = await staff();
    const b = await setup();
    const e = await updateBookingDetails(db(), {
      bookingId: b.id,
      actorId: s.id,
      contact: { name: 'N', email: 'bukan-email', phone: '123' },
      participants: [
        { fullName: 'X' },
        { fullName: '', specialNeeds: 'catatan tanpa nama' },
        { fullName: 'Sari', specialNeeds: 'x'.repeat(301) },
      ],
    }).then(
      () => null,
      (x) => x,
    );
    expect(e).toBeInstanceOf(BookingError);
    expect((e as BookingError).code).toBe('draft_incomplete');
    const issues = (e as BookingError).detail.issues as Record<string, string>;
    expect(Object.keys(issues).sort()).toEqual(
      [
        '0.fullName',
        '1.fullName',
        '2.specialNeeds',
        'contact.email',
        'contact.name',
        'contact.phone',
      ].sort(),
    );
    const after = await reload(b.id);
    expect(after.contactName).toBe('Nadia Putri');
    expect((await people(b.id)).length).toBe(2);
    expect(await auditOf(b.id)).toHaveLength(0);
  });

  it('jumlah baris harus sama dengan jumlah kursi', async () => {
    const s = await staff();
    const b = await setup();
    const e = await updateBookingDetails(db(), {
      bookingId: b.id,
      actorId: s.id,
      contact: contactOf(b),
      participants: [{ fullName: 'A Satu' }, { fullName: 'B Dua' }],
    }).then(
      () => null,
      (x) => x,
    );
    expect((e as BookingError).code).toBe('draft_incomplete');
    expect(((e as BookingError).detail.issues as Record<string, string>).participants).toMatch(
      /3 baris/,
    );
  });

  it('hanya status aktif yang bisa diubah; booking tak dikenal ditolak', async () => {
    const s = await staff();
    for (const status of ['pending_payment', 'needs_attention'] as const) {
      const ok = await setup(status);
      const r = await updateBookingDetails(db(), {
        bookingId: ok.id,
        actorId: s.id,
        contact: { ...contactOf(ok), name: 'Nama Baru' },
        participants: [{ fullName: 'Nadia Putri' }, { fullName: 'Bimo' }, { fullName: '' }],
      });
      expect(r.changed).toContain('contact_name');
    }
    const cancelled = await setup('cancelled');
    const e = await updateBookingDetails(db(), {
      bookingId: cancelled.id,
      actorId: s.id,
      contact: contactOf(cancelled),
      participants: [{ fullName: 'A Satu' }, { fullName: '' }, { fullName: '' }],
    }).then(
      () => null,
      (x) => x,
    );
    expect((e as BookingError).code).toBe('invalid_state');
    const missing = await updateBookingDetails(db(), {
      bookingId: uuidv7(),
      actorId: s.id,
      contact: contactOf(cancelled),
      participants: [],
    }).then(
      () => null,
      (x) => x,
    );
    expect((missing as BookingError).code).toBe('booking_not_found');
  });
});
