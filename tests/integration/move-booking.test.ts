import { afterAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import {
  auditLogs,
  bookings,
  outbox,
  payments,
  refunds,
  tripSchedules,
  users,
} from '../../src/server/db/schema';
import { todayInJakarta } from '../../src/lib/format';
import { addDaysIso } from '../../src/features/quotes/proposal-schemas';
import {
  BookingError,
  getBookingSettings,
  listMovableSchedules,
  moveBooking,
} from '../../src/features/booking';
import { makeBooking, makeSchedule, makeTrip } from './factories';

const db = () => getDb();
const uid = () => uuidv7().slice(-12);
const TODAY = todayInJakarta();

afterAll(async () => {
  await closeDb();
});

async function staff() {
  const [u] = await db()
    .insert(users)
    .values({
      email: `mv-${uid()}@uji.example`,
      name: 'Staf Uji',
      role: 'admin_ops',
      status: 'active',
    })
    .returning();
  return u!;
}

/** Satu paket dengan dua jadwal (asal dan tujuan), booking di jadwal asal. */
async function setup(
  opts: {
    status?: 'pending_payment' | 'confirmed' | 'needs_attention';
    fromSeats?: number;
    toCapacity?: number;
    toSeats?: number;
    paid?: number;
    /** Harga khusus jadwal tujuan; kosong = harga paket (sama dengan harga booking). */
    toPrice?: number;
    children?: number;
    childPrice?: number | null;
  } = {},
) {
  const trip = await makeTrip({ basePrice: 1_000_000, childPrice: opts.childPrice ?? null });
  const status = opts.status ?? 'confirmed';
  const holds = status !== 'needs_attention';
  const fromDep = addDaysIso(TODAY, 40);
  const toDep = addDaysIso(TODAY, 70);
  const from = await makeSchedule(trip.id, {
    departureDate: fromDep,
    returnDate: addDaysIso(fromDep, 1),
    capacity: 10,
    seatsTaken: opts.fromSeats ?? (holds ? 2 : 0),
  });
  const to = await makeSchedule(trip.id, {
    departureDate: toDep,
    returnDate: addDaysIso(toDep, 1),
    capacity: opts.toCapacity ?? 10,
    seatsTaken: opts.toSeats ?? 0,
    priceOverride: opts.toPrice ?? null,
  });
  const email = `mv-${uid()}@uji.example`;
  const children = opts.children ?? 0;
  const childUnit = opts.childPrice ?? 1_000_000;
  const priceLines = [
    {
      label: 'Dewasa',
      qty: 2 - children,
      unitPrice: 1_000_000,
      amount: (2 - children) * 1_000_000,
    },
    ...(children > 0
      ? [{ label: 'Anak', qty: children, unitPrice: childUnit, amount: children * childUnit }]
      : []),
  ];
  const booking = await makeBooking(from.id, {
    status,
    adults: 2 - children,
    children,
    priceLines,
    totalAmount: priceLines.reduce((n, l) => n + l.amount, 0),
    dpAmount: 600_000,
    contactEmail: email,
    holdExpiresAt: new Date(Date.now() + 3_600_000),
    balanceStatus: status === 'confirmed' ? 'due' : null,
    balanceDueDate: status === 'confirmed' ? addDaysIso(fromDep, -7) : null,
    balanceRemindedAt: status === 'confirmed' ? new Date() : null,
  });
  const paid = opts.paid ?? (status === 'pending_payment' ? 0 : 600_000);
  if (paid > 0) {
    await db().insert(payments).values({
      bookingId: booking.id,
      kind: 'dp',
      provider: 'manual',
      amount: paid,
      status: 'paid',
    });
  }
  return { trip, from, to, booking, email };
}

const reload = async (id: string) =>
  (await db().select().from(bookings).where(eq(bookings.id, id)))[0]!;
const sched = async (id: string) =>
  (await db().select().from(tripSchedules).where(eq(tripSchedules.id, id)))[0]!;
const fails = async (p: Promise<unknown>, code: string) => {
  const e = await p.then(
    () => null,
    (x) => x,
  );
  expect(e).toBeInstanceOf(BookingError);
  expect((e as BookingError).code).toBe(code);
};

describe('pindah jadwal', () => {
  it('Confirmed berutang: kursi berpindah, batas pelunasan dihitung ulang, harga dan pembayaran tetap, audit dan email tercatat', async () => {
    const s = await staff();
    const c = await setup();
    const r = await moveBooking(db(), {
      bookingId: c.booking.id,
      actorId: s.id,
      targetScheduleId: c.to.id,
      reason: 'Pelanggan minta tanggal lain',
    });
    expect(r.status).toBe('confirmed');
    expect((await sched(c.from.id)).seatsTaken).toBe(0);
    expect((await sched(c.to.id)).seatsTaken).toBe(2);

    const b = await reload(c.booking.id);
    expect(b.scheduleId).toBe(c.to.id);
    expect(b.status).toBe('confirmed');
    expect(b.balanceStatus).toBe('due');
    const days = (await getBookingSettings(db())).balanceDueDays;
    expect(b.balanceDueDate).toBe(addDaysIso(c.to.departureDate, -days));
    expect(b.balanceRemindedAt).toBeNull();
    expect(b.totalAmount).toBe(2_000_000);
    expect(b.dpAmount).toBe(600_000);
    const pays = await db().select().from(payments).where(eq(payments.bookingId, c.booking.id));
    expect(pays.map((p) => [p.amount, p.status])).toEqual([[600_000, 'paid']]);

    const [log] = await db()
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, c.booking.id), eq(auditLogs.action, 'booking.moved')));
    expect(log?.actorId).toBe(s.id);
    const diff = log!.diff as {
      before: { scheduleId: string };
      after: { scheduleId: string; reason: string };
    };
    expect(diff.before.scheduleId).toBe(c.from.id);
    expect(diff.after.scheduleId).toBe(c.to.id);
    expect(diff.after.reason).toBe('Pelanggan minta tanggal lain');
    // Audit tidak memuat data pribadi pemesan.
    expect(JSON.stringify(log!.diff)).not.toContain(c.email);

    const mails = await db()
      .select()
      .from(outbox)
      .where(and(eq(outbox.toAddress, c.email), eq(outbox.template, 'booking_moved')));
    expect(mails).toHaveLength(1);
  });

  it('menunggu bayar: status dan masa tahan tetap, kursi berpindah', async () => {
    const s = await staff();
    const c = await setup({ status: 'pending_payment' });
    await moveBooking(db(), {
      bookingId: c.booking.id,
      actorId: s.id,
      targetScheduleId: c.to.id,
      reason: 'Tanggal lama bentrok',
    });
    const b = await reload(c.booking.id);
    expect(b.status).toBe('pending_payment');
    expect(b.holdExpiresAt?.getTime()).toBe(c.booking.holdExpiresAt?.getTime());
    expect(b.balanceStatus).toBeNull();
    expect((await sched(c.from.id)).seatsTaken).toBe(0);
    expect((await sched(c.to.id)).seatsTaken).toBe(2);
  });

  it('needs_attention (DP masuk, kursi habis) menjadi Confirmed di jadwal tujuan tanpa melepas kursi lama', async () => {
    const s = await staff();
    const c = await setup({ status: 'needs_attention' });
    const fromBefore = (await sched(c.from.id)).seatsTaken;
    const r = await moveBooking(db(), {
      bookingId: c.booking.id,
      actorId: s.id,
      targetScheduleId: c.to.id,
      reason: 'Jadwal asal penuh, pindah',
    });
    expect(r.recovered).toBe(true);
    const b = await reload(c.booking.id);
    expect(b.status).toBe('confirmed');
    expect(b.balanceStatus).toBe('due');
    expect(b.balanceDueDate).not.toBeNull();
    expect((await sched(c.from.id)).seatsTaken).toBe(fromBefore);
    expect((await sched(c.to.id)).seatsTaken).toBe(2);
  });

  it('needs_attention yang sudah lunas menjadi Confirmed tanpa sisa tagihan', async () => {
    const s = await staff();
    const c = await setup({ status: 'needs_attention', paid: 2_000_000 });
    await moveBooking(db(), {
      bookingId: c.booking.id,
      actorId: s.id,
      targetScheduleId: c.to.id,
      reason: 'Jadwal asal penuh, pindah',
    });
    const b = await reload(c.booking.id);
    expect(b.status).toBe('confirmed');
    expect(b.balanceStatus).toBeNull();
    expect(b.balanceDueDate).toBeNull();
  });

  it('Confirmed yang sudah lunas tidak mendapat tagihan baru', async () => {
    const s = await staff();
    const c = await setup();
    await db().insert(payments).values({
      bookingId: c.booking.id,
      kind: 'balance',
      provider: 'manual',
      amount: 1_400_000,
      status: 'paid',
    });
    await db()
      .update(bookings)
      .set({ balanceStatus: 'paid', balanceDueDate: null })
      .where(eq(bookings.id, c.booking.id));
    await moveBooking(db(), {
      bookingId: c.booking.id,
      actorId: s.id,
      targetScheduleId: c.to.id,
      reason: 'Pindah atas permintaan',
    });
    const b = await reload(c.booking.id);
    expect(b.balanceStatus).toBe('paid');
    expect(b.balanceDueDate).toBeNull();
  });

  it('menolak tanpa mengubah apa pun: kursi tujuan kurang, jadwal sama, paket lain, jadwal tertutup, lewat batas, alasan pendek', async () => {
    const s = await staff();
    const base = { actorId: s.id, reason: 'Alasan yang cukup' };

    const full = await setup({ toCapacity: 3, toSeats: 2 });
    await fails(
      moveBooking(db(), { ...base, bookingId: full.booking.id, targetScheduleId: full.to.id }),
      'quota_insufficient',
    );
    expect((await sched(full.from.id)).seatsTaken).toBe(2);
    expect((await sched(full.to.id)).seatsTaken).toBe(2);
    expect((await reload(full.booking.id)).scheduleId).toBe(full.from.id);

    const same = await setup();
    await fails(
      moveBooking(db(), { ...base, bookingId: same.booking.id, targetScheduleId: same.from.id }),
      'move_invalid',
    );

    const other = await setup();
    const otherTrip = await makeTrip();
    const foreign = await makeSchedule(otherTrip.id, {
      departureDate: addDaysIso(TODAY, 80),
      returnDate: addDaysIso(TODAY, 81),
      capacity: 10,
    });
    await fails(
      moveBooking(db(), { ...base, bookingId: other.booking.id, targetScheduleId: foreign.id }),
      'move_invalid',
    );

    const closed = await setup();
    await db()
      .update(tripSchedules)
      .set({ status: 'closed' })
      .where(eq(tripSchedules.id, closed.to.id));
    await fails(
      moveBooking(db(), { ...base, bookingId: closed.booking.id, targetScheduleId: closed.to.id }),
      'schedule_unavailable',
    );

    const cutoff = await setup();
    await db()
      .update(tripSchedules)
      .set({ bookingCutoffDays: 90 })
      .where(eq(tripSchedules.id, cutoff.to.id));
    await fails(
      moveBooking(db(), { ...base, bookingId: cutoff.booking.id, targetScheduleId: cutoff.to.id }),
      'schedule_unavailable',
    );

    const short = await setup();
    await fails(
      moveBooking(db(), {
        bookingId: short.booking.id,
        actorId: s.id,
        targetScheduleId: short.to.id,
        reason: 'ab',
      }),
      'reason_required',
    );
    await fails(
      moveBooking(db(), { ...base, bookingId: uuidv7(), targetScheduleId: short.to.id }),
      'booking_not_found',
    );
  });

  it('menolak pada status atau keadaan yang tidak sah', async () => {
    const s = await staff();
    const base = { actorId: s.id, reason: 'Alasan yang cukup' };

    const cancelled = await setup();
    await db()
      .update(bookings)
      .set({ status: 'cancelled' })
      .where(eq(bookings.id, cancelled.booking.id));
    await fails(
      moveBooking(db(), {
        ...base,
        bookingId: cancelled.booking.id,
        targetScheduleId: cancelled.to.id,
      }),
      'invalid_state',
    );

    const waiting = await setup();
    await db().insert(payments).values({
      bookingId: waiting.booking.id,
      kind: 'balance',
      provider: 'manual',
      amount: 1_400_000,
      status: 'needs_verification',
    });
    await fails(
      moveBooking(db(), {
        ...base,
        bookingId: waiting.booking.id,
        targetScheduleId: waiting.to.id,
      }),
      'cancel_blocked',
    );

    const requested = await setup();
    await db()
      .update(bookings)
      .set({ cancelRequestedAt: new Date() })
      .where(eq(bookings.id, requested.booking.id));
    await fails(
      moveBooking(db(), {
        ...base,
        bookingId: requested.booking.id,
        targetScheduleId: requested.to.id,
      }),
      'invalid_state',
    );

    const expired = await setup({ status: 'pending_payment' });
    await db()
      .update(bookings)
      .set({ holdExpiresAt: new Date(Date.now() - 60_000) })
      .where(eq(bookings.id, expired.booking.id));
    await fails(
      moveBooking(db(), {
        ...base,
        bookingId: expired.booking.id,
        targetScheduleId: expired.to.id,
      }),
      'hold_expired',
    );

    const priv = await makeBooking(null, { type: 'private', status: 'confirmed' });
    const t = await setup();
    await fails(
      moveBooking(db(), { ...base, bookingId: priv.id, targetScheduleId: t.to.id }),
      'move_invalid',
    );
  });

  it('dua booking berebut kursi terakhir di tujuan: hanya satu yang berhasil', async () => {
    const s = await staff();
    const c1 = await setup({ toCapacity: 2 });
    const from2 = await makeSchedule(c1.trip.id, {
      departureDate: addDaysIso(TODAY, 50),
      returnDate: addDaysIso(TODAY, 51),
      capacity: 10,
      seatsTaken: 2,
    });
    const b2 = await makeBooking(from2.id, {
      status: 'confirmed',
      totalAmount: 2_000_000,
      dpAmount: 600_000,
      contactEmail: `mv-${uid()}@uji.example`,
      balanceStatus: 'due',
      balanceDueDate: addDaysIso(TODAY, 30),
    });
    const results = await Promise.allSettled([
      moveBooking(db(), {
        bookingId: c1.booking.id,
        actorId: s.id,
        targetScheduleId: c1.to.id,
        reason: 'Pindah a',
      }),
      moveBooking(db(), {
        bookingId: b2.id,
        actorId: s.id,
        targetScheduleId: c1.to.id,
        reason: 'Pindah b',
      }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect((rejected.reason as BookingError).code).toBe('quota_insufficient');
    const to = await sched(c1.to.id);
    expect(to.seatsTaken).toBe(2);
    expect(to.status).toBe('full');
  });

  it('dua pemindahan berlawanan arah serentak tidak saling kunci mati dan kuota tetap benar', async () => {
    const s = await staff();
    const c = await setup({ toSeats: 2 });
    // Booking kedua memegang 2 kursi di jadwal tujuan dan pindah ke jadwal asal.
    const other = await makeBooking(c.to.id, {
      status: 'confirmed',
      totalAmount: 2_000_000,
      dpAmount: 600_000,
      contactEmail: `mv-${uid()}@uji.example`,
      balanceStatus: 'due',
      balanceDueDate: addDaysIso(TODAY, 30),
    });
    const results = await Promise.all([
      moveBooking(db(), {
        bookingId: c.booking.id,
        actorId: s.id,
        targetScheduleId: c.to.id,
        reason: 'Tukar a',
      }),
      moveBooking(db(), {
        bookingId: other.id,
        actorId: s.id,
        targetScheduleId: c.from.id,
        reason: 'Tukar b',
      }),
    ]);
    expect(results.map((r) => r.status)).toEqual(['confirmed', 'confirmed']);
    expect((await reload(c.booking.id)).scheduleId).toBe(c.to.id);
    expect((await reload(other.id)).scheduleId).toBe(c.from.id);
    expect((await sched(c.from.id)).seatsTaken).toBe(2);
    expect((await sched(c.to.id)).seatsTaken).toBe(2);
  });

  it('daftar tujuan: hanya jadwal lain dari paket yang sama yang terbuka, mendatang, dan cukup kursi', async () => {
    const c = await setup();
    const ok = await makeSchedule(c.trip.id, {
      departureDate: addDaysIso(TODAY, 100),
      returnDate: addDaysIso(TODAY, 101),
      capacity: 10,
    });
    await makeSchedule(c.trip.id, {
      departureDate: addDaysIso(TODAY, 110),
      returnDate: addDaysIso(TODAY, 111),
      capacity: 10,
      seatsTaken: 9, // sisa 1 < 2 peserta
    });
    await makeSchedule(c.trip.id, {
      departureDate: addDaysIso(TODAY, 120),
      returnDate: addDaysIso(TODAY, 121),
      capacity: 10,
      status: 'closed',
    });
    await makeSchedule(c.trip.id, {
      departureDate: addDaysIso(TODAY, -5),
      returnDate: addDaysIso(TODAY, -4),
      capacity: 10,
    });
    const foreign = await makeTrip();
    await makeSchedule(foreign.id, {
      departureDate: addDaysIso(TODAY, 130),
      returnDate: addDaysIso(TODAY, 131),
      capacity: 10,
    });
    const list = await listMovableSchedules(db(), c.booking);
    expect(list.map((x) => x.id).sort()).toEqual([c.to.id, ok.id].sort());
    expect(list.every((x) => x.id !== c.from.id)).toBe(true);
  });
});

describe('pindah jadwal: selisih harga', () => {
  const move = async (bookingId: string, actorId: string, to: string) =>
    moveBooking(db(), { bookingId, actorId, targetScheduleId: to, reason: 'Minta tanggal lain' });
  const mailOf = async (email: string) =>
    (
      await db()
        .select()
        .from(outbox)
        .where(and(eq(outbox.toAddress, email), eq(outbox.template, 'booking_moved')))
    )[0]!;

  it('jadwal lebih mahal: total naik, selisih masuk sisa pelunasan, email menyebut kenaikan', async () => {
    const s = await staff();
    const c = await setup({ toPrice: 1_200_000 });
    const r = await move(c.booking.id, s.id, c.to.id);
    expect(r).toMatchObject({ total: 2_400_000, difference: 400_000, refund: 0 });
    const b = await reload(c.booking.id);
    expect(b.totalAmount).toBe(2_400_000);
    expect(b.dpAmount).toBe(600_000);
    expect(b.priceLines).toEqual([
      { label: 'Dewasa', qty: 2, unitPrice: 1_200_000, amount: 2_400_000 },
    ]);
    expect(b.balanceStatus).toBe('due');
    expect((await mailOf(c.email)).payload).toMatchObject({
      arah: 'naik',
      total_baru: 'Rp 2.400.000',
    });
  });

  it('jadwal lebih murah pada booking lunas: kelebihan jadi refund penuh menunggu Owner, pelunasan tetap lunas', async () => {
    const s = await staff();
    const c = await setup({ toPrice: 800_000, paid: 2_000_000 });
    await db()
      .update(bookings)
      .set({ balanceStatus: 'paid', balanceDueDate: null })
      .where(eq(bookings.id, c.booking.id));
    const r = await move(c.booking.id, s.id, c.to.id);
    expect(r).toMatchObject({ total: 1_600_000, difference: -400_000, refund: 400_000 });
    const b = await reload(c.booking.id);
    expect(b.totalAmount).toBe(1_600_000);
    expect(b.balanceStatus).toBe('paid');
    const rf = await db()
      .select({
        amount: refunds.amount,
        status: refunds.status,
        percent: refunds.percent,
        reason: refunds.reason,
      })
      .from(refunds)
      .innerJoin(payments, eq(payments.id, refunds.paymentId))
      .where(eq(payments.bookingId, c.booking.id));
    expect(rf).toEqual([
      {
        amount: 400_000,
        status: 'pending_approval',
        percent: 100,
        reason: 'Selisih harga pindah jadwal: Minta tanggal lain',
      },
    ]);
    expect((await mailOf(c.email)).payload).toMatchObject({ arah: 'turun', refund: 'Rp 400.000' });
  });

  it('menunggu bayar: DP dan tagihan DP yang belum dibayar mengikuti total baru', async () => {
    const s = await staff();
    const c = await setup({ status: 'pending_payment', toPrice: 1_200_000 });
    await db().insert(payments).values({
      bookingId: c.booking.id,
      kind: 'dp',
      provider: 'manual',
      amount: 600_000,
      status: 'pending',
    });
    await move(c.booking.id, s.id, c.to.id);
    const b = await reload(c.booking.id);
    expect(b).toMatchObject({
      totalAmount: 2_400_000,
      dpAmount: 720_000,
      status: 'pending_payment',
    });
    const pays = await db().select().from(payments).where(eq(payments.bookingId, c.booking.id));
    expect(pays.map((p) => [p.amount, p.status])).toEqual([[720_000, 'pending']]);
  });

  it('daftar jadwal tujuan memuat harga per orang dan pratinjau selisih', async () => {
    const c = await setup({ toPrice: 1_200_000 });
    const list = await listMovableSchedules(db(), c.booking);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: c.to.id,
      price: 1_200_000,
      plan: { total: 2_400_000, difference: 400_000, refund: 0 },
    });
  });
});
