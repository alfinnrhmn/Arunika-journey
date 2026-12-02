import { afterAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import {
  auditLogs,
  bookingParticipants,
  bookings,
  outbox,
  payments,
  tripSchedules,
  users,
} from '../../src/server/db/schema';
import { todayInJakarta } from '../../src/lib/format';
import { addDaysIso } from '../../src/features/quotes/proposal-schemas';
import {
  BookingError,
  createManualBooking,
  findBookingByAccess,
  listBookableSchedules,
  recordPayment,
} from '../../src/features/booking';
import { makeTrip, makeSchedule } from './factories';

afterAll(async () => {
  await closeDb();
});

const db = () => getDb();
const uid = () => uuidv7().slice(-12);
const TODAY = todayInJakarta();

async function staff() {
  const [u] = await db()
    .insert(users)
    .values({
      email: `mb-${uid()}@uji.example`,
      name: 'Staf Uji',
      role: 'admin_ops',
      status: 'active',
    })
    .returning();
  return u!;
}

async function schedule(
  opts: { capacity?: number; departIn?: number; status?: 'open' | 'closed' } = {},
) {
  const trip = await makeTrip({ status: 'published', basePrice: 1_000_000, childPrice: 600_000 });
  const depart = addDaysIso(TODAY, opts.departIn ?? 30);
  return makeSchedule(trip.id, {
    departureDate: depart,
    returnDate: addDaysIso(depart, 1),
    capacity: opts.capacity ?? 10,
    status: opts.status ?? 'open',
    bookingCutoffDays: 0,
  });
}

const contact = () => ({
  name: 'Rina Wulandari',
  email: `mb-${uid()}@uji.example`,
  phone: '0812 3456 7890',
});

const seatsTaken = async (id: string) =>
  (await db().select().from(tripSchedules).where(eq(tripSchedules.id, id)))[0]!.seatsTaken;
const payRows = (bookingId: string) =>
  db().select().from(payments).where(eq(payments.bookingId, bookingId));
const mail = (email: string, template: string) =>
  db()
    .select()
    .from(outbox)
    .where(and(eq(outbox.toAddress, email), eq(outbox.template, template)));
const errCode = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e, 'seharusnya ditolak').toBeInstanceOf(BookingError);
  return e as BookingError;
};

describe('reservasi manual', () => {
  it('tanpa pembayaran: menahan kursi, harga dari server, tautan sekali pakai, email tagihan', async () => {
    const admin = await staff();
    const s = await schedule();
    const c = contact();
    const res = await createManualBooking(db(), {
      actorId: admin.id,
      scheduleId: s.id,
      adults: 2,
      children: 1,
      contact: c,
      participantNames: ['Rina Wulandari', 'Bimo Santoso', 'Sari Kecil'],
      notes: 'Pesan lewat telepon',
    });
    const b = res.booking;
    expect(b).toMatchObject({
      status: 'pending_payment',
      source: 'manual',
      seatCount: 3,
      totalAmount: 2_600_000, // 2 x 1.000.000 + 1 x 600.000
      dpAmount: 780_000, // 30%
      notes: 'Pesan lewat telepon',
      legalAcceptance: null,
    });
    expect(b.contactPhone).toBe('081234567890');
    expect(await seatsTaken(s.id)).toBe(3);
    const pays = await payRows(b.id);
    expect(pays).toHaveLength(1);
    expect(pays[0]).toMatchObject({ kind: 'dp', status: 'pending', amount: 780_000 });
    const people = await db()
      .select()
      .from(bookingParticipants)
      .where(eq(bookingParticipants.bookingId, b.id));
    expect(people.sort((x, y) => x.position - y.position).map((p) => p.kind)).toEqual([
      'adult',
      'adult',
      'child',
    ]);
    // Token mentah hanya ada di hasil; dengan token itu pelanggan bisa membuka halaman pesanannya.
    expect(res.accessToken).toBeTruthy();
    expect(await findBookingByAccess(db(), b.code, res.accessToken!)).not.toBeNull();
    expect(await findBookingByAccess(db(), b.code, 'salah')).toBeNull();
    expect(await mail(c.email, 'booking_pending_payment')).toHaveLength(1);
    const [a] = await db()
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.action, 'booking.created_manual'), eq(auditLogs.entityId, b.id)));
    expect(a!.actorId).toBe(admin.id);
    expect(JSON.stringify(a!.diff)).not.toContain(c.email);
  });

  it('sudah bayar tunai: langsung Confirmed, sisa tagihan dan batas pelunasan, tanpa tautan', async () => {
    const admin = await staff();
    const s = await schedule({ departIn: 40 });
    const c = contact();
    const res = await createManualBooking(db(), {
      actorId: admin.id,
      scheduleId: s.id,
      adults: 2,
      children: 0,
      contact: c,
      payment: { method: 'cash', amount: 600_000, note: 'Diterima di kantor' },
    });
    expect(res.accessToken).toBeNull();
    expect(res.booking).toMatchObject({
      status: 'confirmed',
      balanceStatus: 'due',
      source: 'manual',
    });
    expect(res.booking.balanceDueDate).toBe(addDaysIso(s.departureDate, -7));
    const [dp] = await payRows(res.booking.id);
    expect(dp).toMatchObject({
      kind: 'dp',
      status: 'paid',
      method: 'cash',
      amount: 600_000,
      verifiedBy: admin.id,
    });
    expect(await mail(c.email, 'booking_confirmed')).toHaveLength(1);
    expect(await mail(c.email, 'booking_pending_payment')).toHaveLength(0);
    const rec = await db()
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.action, 'payment.recorded'), eq(auditLogs.entityId, dp!.id)));
    expect(rec).toHaveLength(1);
    expect(rec[0]!.diff).toMatchObject({ after: { method: 'cash', note: 'Diterima di kantor' } });
  });

  it('dibayar penuh sekaligus: tidak ada sisa tagihan', async () => {
    const s = await schedule();
    const res = await createManualBooking(db(), {
      actorId: (await staff()).id,
      scheduleId: s.id,
      adults: 2,
      children: 0,
      contact: contact(),
      payment: { method: 'bank_transfer', amount: 2_000_000 },
    });
    expect(res.booking.status).toBe('confirmed');
    expect(res.booking.balanceStatus).toBeNull();
  });

  it('data tidak valid ditolak tanpa mengubah kuota', async () => {
    const admin = await staff();
    const s = await schedule();
    const base = {
      actorId: admin.id,
      scheduleId: s.id,
      adults: 2,
      children: 0,
      contact: contact(),
    };
    const bad = [
      { ...base, contact: { ...base.contact, email: 'bukan-email' } },
      { ...base, contact: { ...base.contact, phone: '123' } },
      { ...base, adults: 0 },
      { ...base, adults: 9 },
      { ...base, participantNames: ['A', 'B', 'C'] },
      { ...base, participantNames: ['x'] },
    ];
    for (const input of bad) {
      expect((await errCode(createManualBooking(db(), input))).code).toBe('draft_incomplete');
    }
    expect(
      (
        await errCode(
          createManualBooking(db(), { ...base, payment: { method: 'cash', amount: 100 } }),
        )
      ).code,
    ).toBe('payment_invalid');
    expect(
      (
        await errCode(
          createManualBooking(db(), { ...base, payment: { method: 'cash', amount: 2_000_001 } }),
        )
      ).code,
    ).toBe('payment_invalid');
    expect(
      (
        await errCode(
          createManualBooking(db(), {
            ...base,
            payment: { method: 'emas' as 'cash', amount: 600_000 },
          }),
        )
      ).code,
    ).toBe('payment_invalid');
    expect(await seatsTaken(s.id)).toBe(0);
    const rows = await db().select().from(bookings).where(eq(bookings.scheduleId, s.id));
    expect(rows).toHaveLength(0);
  });

  it('jadwal tidak bisa dipesan: penuh, ditutup, lewat, atau tidak ada', async () => {
    const admin = await staff();
    const mk = (scheduleId: string, adults = 2) => ({
      actorId: admin.id,
      scheduleId,
      adults,
      children: 0,
      contact: contact(),
    });
    const closed = await schedule({ status: 'closed' });
    expect((await errCode(createManualBooking(db(), mk(closed.id)))).code).toBe(
      'schedule_unavailable',
    );
    const past = await schedule({ departIn: -3 });
    expect((await errCode(createManualBooking(db(), mk(past.id)))).code).toBe(
      'schedule_unavailable',
    );
    const small = await schedule({ capacity: 1 });
    expect((await errCode(createManualBooking(db(), mk(small.id)))).code).toBe(
      'quota_insufficient',
    );
    expect((await errCode(createManualBooking(db(), mk(uuidv7())))).code).toBe(
      'schedule_not_found',
    );
    expect(await seatsTaken(small.id)).toBe(0);
  });

  it('dua reservasi serentak untuk kursi terakhir: hanya satu yang berhasil', async () => {
    const admin = await staff();
    const s = await schedule({ capacity: 2 });
    const r = await Promise.allSettled(
      [1, 2].map(() =>
        createManualBooking(db(), {
          actorId: admin.id,
          scheduleId: s.id,
          adults: 2,
          children: 0,
          contact: contact(),
        }),
      ),
    );
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(await seatsTaken(s.id)).toBe(2);
  });

  it('daftar jadwal untuk staf hanya yang terbuka, mendatang, dan masih ada kursi', async () => {
    const open = await schedule();
    const full = await schedule({ capacity: 1 });
    await db()
      .update(tripSchedules)
      .set({ seatsTaken: 1, status: 'full' })
      .where(eq(tripSchedules.id, full.id));
    const closed = await schedule({ status: 'closed' });
    const ids = (await listBookableSchedules(db())).map((x) => x.id);
    expect(ids).toContain(open.id);
    expect(ids).not.toContain(full.id);
    expect(ids).not.toContain(closed.id);
  });
});

describe('mencatat pembayaran manual', () => {
  async function held() {
    const admin = await staff();
    const s = await schedule({ departIn: 45 });
    const res = await createManualBooking(db(), {
      actorId: admin.id,
      scheduleId: s.id,
      adults: 2,
      children: 0,
      contact: contact(),
    });
    return { admin, s, booking: res.booking };
  }

  it('DP untuk booking yang menunggu bayar: Confirmed, nominal harus dalam rentang DP sampai total', async () => {
    const { admin, booking } = await held();
    for (const amount of [599_999, 2_000_001, 0, 1.5]) {
      expect(
        (
          await errCode(
            recordPayment(db(), {
              bookingId: booking.id,
              actorId: admin.id,
              method: 'cash',
              amount,
            }),
          )
        ).code,
      ).toBe('payment_invalid');
    }
    const r = await recordPayment(db(), {
      bookingId: booking.id,
      actorId: admin.id,
      method: 'cash',
      amount: 800_000,
    });
    expect(r.kind).toBe('dp');
    const [b] = await db().select().from(bookings).where(eq(bookings.id, booking.id));
    expect(b).toMatchObject({ status: 'confirmed', balanceStatus: 'due' });
    const pays = await payRows(booking.id);
    expect(pays).toHaveLength(1); // DP menunggu dipakai, bukan dibuat ganda
    expect(pays[0]).toMatchObject({ status: 'paid', amount: 800_000, method: 'cash' });
  });

  it('pelunasan: nominal harus persis sisa tagihan; booking menjadi lunas', async () => {
    const { admin, booking } = await held();
    await recordPayment(db(), {
      bookingId: booking.id,
      actorId: admin.id,
      method: 'cash',
      amount: 600_000,
    });
    expect(
      (
        await errCode(
          recordPayment(db(), {
            bookingId: booking.id,
            actorId: admin.id,
            method: 'cash',
            amount: 1_000_000,
          }),
        )
      ).code,
    ).toBe('payment_invalid');
    const r = await recordPayment(db(), {
      bookingId: booking.id,
      actorId: admin.id,
      method: 'bank_transfer',
      amount: 1_400_000,
    });
    expect(r.kind).toBe('balance');
    const [b] = await db().select().from(bookings).where(eq(bookings.id, booking.id));
    expect(b!.balanceStatus).toBe('paid');
    expect((await mail(booking.contactEmail, 'balance_paid')).length).toBe(1);
    // Sudah lunas: tidak ada lagi yang bisa dicatat.
    expect(
      (
        await errCode(
          recordPayment(db(), {
            bookingId: booking.id,
            actorId: admin.id,
            method: 'cash',
            amount: 1,
          }),
        )
      ).code,
    ).toBe('invalid_state');
  });

  it('bukti yang menunggu verifikasi ditangani di antrean, bukan ditimpa', async () => {
    const { admin, booking } = await held();
    await db()
      .update(payments)
      .set({ status: 'needs_verification' })
      .where(eq(payments.bookingId, booking.id));
    expect(
      (
        await errCode(
          recordPayment(db(), {
            bookingId: booking.id,
            actorId: admin.id,
            method: 'cash',
            amount: 600_000,
          }),
        )
      ).code,
    ).toBe('invalid_state');
  });

  it('booking dibatalkan atau tidak ada: ditolak; pencatatan serentak hanya satu yang berhasil', async () => {
    const { admin, booking } = await held();
    expect(
      (
        await errCode(
          recordPayment(db(), {
            bookingId: uuidv7(),
            actorId: admin.id,
            method: 'cash',
            amount: 600_000,
          }),
        )
      ).code,
    ).toBe('booking_not_found');
    const r = await Promise.allSettled(
      [1, 2].map(() =>
        recordPayment(db(), {
          bookingId: booking.id,
          actorId: admin.id,
          method: 'cash',
          amount: 600_000,
        }),
      ),
    );
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const dp = (await payRows(booking.id)).filter((p) => p.kind === 'dp' && p.status === 'paid');
    expect(dp).toHaveLength(1);
    expect((await mail(booking.contactEmail, 'booking_confirmed')).length).toBe(1);
  });
});
