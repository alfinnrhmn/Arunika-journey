import { afterAll, describe, expect, it } from 'vitest';
import { and, asc, eq } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import {
  auditLogs,
  bookingParticipants,
  bookings,
  cancellationPolicies,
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
  changePartySize,
  FEE_LABEL,
  paidAndRest,
  previewPartyChange,
} from '../../src/features/booking';
import { approveRefunds, refundCap } from '../../src/features/refunds';
import { makeBooking, makeSchedule, makeTrip } from './factories';

const db = () => getDb();
const uid = () => uuidv7().slice(-12);
const TODAY = todayInJakarta();
const HOUR = 3_600_000;

afterAll(async () => {
  await closeDb();
});

async function staff() {
  const [u] = await db()
    .insert(users)
    .values({
      email: `ps-${uid()}@uji.example`,
      name: 'Staf Uji',
      role: 'owner',
      status: 'active',
    })
    .returning();
  return u!;
}

/** Kebijakan sendiri (DB uji dipakai bersama berkas lain): 50% di semua rentang hari. */
async function policy50() {
  const [p] = await db()
    .insert(cancellationPolicies)
    .values({
      name: `Uji ${uid()}`,
      tiers: [{ fromDays: 0, toDays: null, refundPercent: 50 }],
      version: 900 + Math.floor(Math.random() * 90_000),
    })
    .returning();
  return p!;
}

const adultLines = (n: number) => [
  { label: 'Dewasa', qty: n, unitPrice: 1_000_000, amount: n * 1_000_000 },
];

/** Booking Open Trip `adults` dewasa x 1.000.000 di jadwal 30 hari lagi; peserta terisi semua. */
async function setup(
  opts: {
    status?: 'pending_payment' | 'confirmed' | 'cancelled';
    adults?: number;
    capacity?: number;
    taken?: number;
    paid?: number[];
    cutoff?: number;
    departInDays?: number;
    holdExpiresAt?: Date;
  } = {},
) {
  const adults = opts.adults ?? 2;
  const trip = await makeTrip({ title: 'Ijen Uji', childPrice: 500_000 });
  const dep = addDaysIso(TODAY, opts.departInDays ?? 30);
  const schedule = await makeSchedule(trip.id, {
    departureDate: dep,
    returnDate: addDaysIso(dep, 1),
    capacity: opts.capacity ?? 10,
    seatsTaken: opts.taken ?? adults,
    bookingCutoffDays: opts.cutoff ?? 0,
  });
  const pol = await policy50();
  const status = opts.status ?? 'confirmed';
  const total = adults * 1_000_000;
  const dp = adults * 300_000;
  const paid = opts.paid ?? (status === 'confirmed' ? [dp] : []);
  const paidSum = paid.reduce((a, b) => a + b, 0);
  const booking = await makeBooking(schedule.id, {
    code: `ARJ-PS-${uid()}`,
    status,
    adults,
    children: 0,
    seatCount: adults,
    priceLines: adultLines(adults),
    totalAmount: total,
    dpPercent: 30,
    dpAmount: dp,
    contactEmail: `ps-${uid()}@uji.example`,
    cancellationPolicyId: pol.id,
    holdExpiresAt: opts.holdExpiresAt ?? new Date(Date.now() + 5 * HOUR),
    balanceStatus: status === 'confirmed' ? (paidSum >= total ? 'paid' : 'due') : null,
    balanceDueDate: status === 'confirmed' ? addDaysIso(dep, -7) : null,
  });
  for (const [i, amount] of paid.entries()) {
    await db()
      .insert(payments)
      .values({
        bookingId: booking.id,
        kind: i === 0 ? 'dp' : 'balance',
        provider: 'manual',
        amount,
        status: 'paid',
      });
  }
  if (status === 'pending_payment') {
    await db()
      .insert(payments)
      .values({ bookingId: booking.id, kind: 'dp', provider: 'manual', amount: dp });
  }
  await db()
    .insert(bookingParticipants)
    .values(
      Array.from({ length: adults }, (_, i) => ({
        bookingId: booking.id,
        position: i + 1,
        fullName: `Peserta ${i + 1}`,
        kind: 'adult' as const,
      })),
    );
  return { trip, schedule, booking };
}

const reload = async (id: string) =>
  (await db().select().from(bookings).where(eq(bookings.id, id)))[0]!;
const seatsOf = async (id: string) =>
  (await db().select().from(tripSchedules).where(eq(tripSchedules.id, id)))[0]!.seatsTaken;
const people = (id: string) =>
  db()
    .select()
    .from(bookingParticipants)
    .where(eq(bookingParticipants.bookingId, id))
    .orderBy(asc(bookingParticipants.position));
const refundsOf = (bookingId: string) =>
  db()
    .select({
      amount: refunds.amount,
      status: refunds.status,
      reason: refunds.reason,
      id: refunds.id,
    })
    .from(refunds)
    .innerJoin(payments, eq(payments.id, refunds.paymentId))
    .where(eq(payments.bookingId, bookingId));
const auditOf = (id: string) =>
  db()
    .select()
    .from(auditLogs)
    .where(and(eq(auditLogs.entityId, id), eq(auditLogs.action, 'booking.party_changed')));

async function rejects(op: Promise<unknown>, code: string) {
  const err = await op.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err, `seharusnya ${code}`).toBeInstanceOf(BookingError);
  expect((err as BookingError).code).toBe(code);
}

describe('ubah jumlah peserta oleh staf', () => {
  it('Confirmed menambah: kursi diambil, harga beku, anak baru memakai harga anak paket, sisa tagihan naik', async () => {
    const s = await staff();
    const { booking, schedule } = await setup({ adults: 2 });
    const r = await changePartySize(db(), {
      bookingId: booking.id,
      actorId: s.id,
      adults: 3,
      children: 1,
      reason: 'Teman ikut',
    });
    expect(r.changed).toBe(true);
    expect(await seatsOf(schedule.id)).toBe(4);

    const b = await reload(booking.id);
    expect(b).toMatchObject({ adults: 3, children: 1, seatCount: 4, totalAmount: 3_500_000 });
    expect(b.dpAmount).toBe(600_000); // DP yang sudah dibayar tidak diubah
    expect(b.priceLines).toEqual([
      { label: 'Dewasa', qty: 3, unitPrice: 1_000_000, amount: 3_000_000 },
      { label: 'Anak', qty: 1, unitPrice: 500_000, amount: 500_000 },
    ]);
    expect(b.balanceStatus).toBe('due');
    expect(b.balanceDueDate).toBe(booking.balanceDueDate);
    expect(await refundsOf(booking.id)).toHaveLength(0);

    const [mail] = await db()
      .select()
      .from(outbox)
      .where(eq(outbox.toAddress, booking.contactEmail));
    expect(mail!.template).toBe('booking_party_changed');
    expect(mail!.payload).toMatchObject({
      peserta_lama: '2 dewasa',
      peserta_baru: '3 dewasa, 1 anak',
      total: 'Rp 3.500.000',
      dibayar: 'Rp 600.000',
      sisa: 'Rp 2.900.000',
    });
    const [log] = await auditOf(booking.id);
    expect(log!.diff).toMatchObject({
      before: { adults: 2, children: 0, total: 2_000_000 },
      after: { adults: 3, children: 1, total: 3_500_000, seatDelta: 2, refund: 0 },
    });
    expect(JSON.stringify(log!.diff)).not.toContain('@');
  });

  it('Confirmed lunas mengurangi: kelebihan dibagi refund (kebijakan 50%, menunggu Owner) dan biaya pembatalan', async () => {
    const s = await staff();
    const { booking, schedule } = await setup({ adults: 4, paid: [1_200_000, 2_800_000] });
    await changePartySize(db(), {
      bookingId: booking.id,
      actorId: s.id,
      adults: 2,
      children: 0,
      reason: 'Dua orang batal ikut',
    });
    expect(await seatsOf(schedule.id)).toBe(2);
    const b = await reload(booking.id);
    // Kelebihan 2.000.000: 1.000.000 refund, 1.000.000 biaya. Total = 2.000.000 + 1.000.000.
    expect(b.totalAmount).toBe(3_000_000);
    expect(b.priceLines.at(-1)).toEqual({
      label: FEE_LABEL,
      qty: 1,
      unitPrice: 1_000_000,
      amount: 1_000_000,
    });
    expect(b.status).toBe('confirmed');
    expect(b.balanceStatus).toBe('paid');

    const rs = await refundsOf(booking.id);
    expect(rs.reduce((a, r) => a + r.amount, 0)).toBe(1_000_000);
    expect(rs.every((r) => r.status === 'pending_approval')).toBe(true);
    expect(rs[0]!.reason).toContain('Pengurangan peserta');

    const list = await people(booking.id);
    expect(list.map((p) => [p.position, p.kind])).toEqual([
      [1, 'adult'],
      [2, 'adult'],
    ]);

    // Setelah refund ditransfer, bersih diterima sama dengan total baru: tidak ada sisa.
    for (const r of rs) {
      await db()
        .update(refunds)
        .set({ status: 'processed', approvedBy: s.id })
        .where(eq(refunds.id, r.id));
    }
    expect(await paidAndRest(db(), booking.id, b.totalAmount)).toMatchObject({
      paid: 3_000_000,
      rest: 0,
    });
  });

  it('Owner tidak bisa menyetujui refund pengurangan peserta melebihi kelebihan bayar', async () => {
    const s = await staff();
    const { booking } = await setup({ adults: 4, paid: [1_200_000, 2_800_000] });
    await changePartySize(db(), {
      bookingId: booking.id,
      actorId: s.id,
      adults: 2,
      children: 0,
      reason: 'Dua orang batal ikut',
    });
    const b = await reload(booking.id);
    // Dibayar 4.000.000, total baru 3.000.000: paling banyak 1.000.000 yang boleh kembali.
    expect(await refundCap(db(), b)).toBe(1_000_000);
    const err = await approveRefunds(db(), {
      bookingId: booking.id,
      actorId: s.id,
      amount: 1_000_001,
    }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(BookingError);
    expect((err as BookingError).code).toBe('refund_invalid');
    expect((await refundsOf(booking.id)).every((r) => r.status === 'pending_approval')).toBe(true);

    // Menurunkan nominal tetap boleh; booking tetap lunas tanpa sisa tagihan.
    const ok = await approveRefunds(db(), {
      bookingId: booking.id,
      actorId: s.id,
      amount: 800_000,
    });
    expect(ok.amount).toBe(800_000);
    const rs = await refundsOf(booking.id);
    for (const r of rs) {
      await db().update(refunds).set({ status: 'processed' }).where(eq(refunds.id, r.id));
    }
    expect(await paidAndRest(db(), booking.id, b.totalAmount)).toMatchObject({
      paid: 3_200_000,
      rest: 0,
    });
    expect((await reload(booking.id)).status).toBe('confirmed');
  });

  it('Confirmed mengurangi tanpa melebihi yang dibayar: tanpa refund dan biaya; anak terakhir dihapus, jenis diatur ulang', async () => {
    const s = await staff();
    const { booking } = await setup({ adults: 3 });
    // 3 dewasa jadi 1 dewasa + 1 anak: baris 2 menjadi anak, baris 3 dihapus.
    await changePartySize(db(), {
      bookingId: booking.id,
      actorId: s.id,
      adults: 1,
      children: 1,
      reason: 'Ubah komposisi',
    });
    const b = await reload(booking.id);
    expect(b.totalAmount).toBe(1_500_000);
    expect(b.priceLines.some((l) => l.label === FEE_LABEL)).toBe(false);
    expect(await refundsOf(booking.id)).toHaveLength(0);
    expect((await people(booking.id)).map((p) => [p.position, p.kind])).toEqual([
      [1, 'adult'],
      [2, 'child'],
    ]);
  });

  it('menunggu bayar: total dan DP dihitung ulang, tagihan DP pending ikut, masa tahan tetap', async () => {
    const s = await staff();
    const { booking, schedule } = await setup({ status: 'pending_payment', adults: 3 });
    await changePartySize(db(), {
      bookingId: booking.id,
      actorId: s.id,
      adults: 1,
      children: 0,
      reason: 'Salah input jumlah',
    });
    const b = await reload(booking.id);
    expect(b).toMatchObject({
      totalAmount: 1_000_000,
      dpAmount: 300_000,
      status: 'pending_payment',
    });
    expect(b.holdExpiresAt!.getTime()).toBe(booking.holdExpiresAt!.getTime());
    expect(await seatsOf(schedule.id)).toBe(1);
    const [dp] = await db().select().from(payments).where(eq(payments.bookingId, booking.id));
    expect(dp).toMatchObject({ amount: 300_000, status: 'pending' });
  });

  it('pratinjau sama dengan hasil simpan dan tidak menulis apa pun', async () => {
    const { booking, schedule } = await setup({ adults: 4, paid: [1_200_000, 2_800_000] });
    const p = await previewPartyChange(db(), { bookingId: booking.id, adults: 1, children: 1 });
    expect(p.plan).toMatchObject({
      seatDelta: -2,
      refund: 1_250_000,
      fee: 1_250_000,
      total: 2_750_000,
    });
    expect(await seatsOf(schedule.id)).toBe(4);
    expect((await reload(booking.id)).totalAmount).toBe(4_000_000);
    expect(await refundsOf(booking.id)).toHaveLength(0);

    const s = await staff();
    const r = await changePartySize(db(), {
      bookingId: booking.id,
      actorId: s.id,
      adults: 1,
      children: 1,
      reason: 'Sesuai pratinjau',
    });
    expect(r.plan).toEqual(p.plan);
  });

  it('tanpa perubahan: tidak menulis dan tidak ada audit', async () => {
    const s = await staff();
    const { booking } = await setup();
    const r = await changePartySize(db(), {
      bookingId: booking.id,
      actorId: s.id,
      adults: 2,
      children: 0,
      reason: 'Tidak ada',
    });
    expect(r.changed).toBe(false);
    expect(await auditOf(booking.id)).toHaveLength(0);
  });

  it('menolak: kuota kurang, lewat batas pesan, bukti menunggu, hold berakhir, status, alasan, jumlah tidak valid, hari berangkat', async () => {
    const s = await staff();
    const go = (bookingId: string, adults: number, children = 0, reason = 'Alasan uji') =>
      changePartySize(db(), { bookingId, actorId: s.id, adults, children, reason });

    const full = await setup({ capacity: 3, taken: 3 });
    await rejects(go(full.booking.id, 4), 'quota_insufficient');
    expect(await seatsOf(full.schedule.id)).toBe(3);

    const cut = await setup({ cutoff: 40 });
    await rejects(go(cut.booking.id, 3), 'schedule_unavailable');
    // Mengurangi tetap boleh walau pemesanan sudah ditutup.
    await go(cut.booking.id, 1);

    const waiting = await setup();
    await db().insert(payments).values({
      bookingId: waiting.booking.id,
      kind: 'balance',
      provider: 'manual',
      amount: 1_400_000,
      status: 'needs_verification',
    });
    await rejects(go(waiting.booking.id, 3), 'cancel_blocked');

    const expired = await setup({
      status: 'pending_payment',
      holdExpiresAt: new Date(Date.now() - HOUR),
    });
    await rejects(go(expired.booking.id, 1), 'hold_expired');

    const cancelled = await setup({ status: 'cancelled' });
    await rejects(go(cancelled.booking.id, 1), 'invalid_state');

    const priv = await makeBooking(null, { type: 'private', status: 'confirmed' });
    await rejects(go(priv.id, 3), 'invalid_state');

    const ok = await setup();
    await rejects(go(ok.booking.id, 3, 0, 'x'), 'reason_required');
    await rejects(go(ok.booking.id, 0, 2), 'party_invalid');
    await rejects(go(ok.booking.id, 60), 'party_invalid');

    const today = await setup({ departInDays: 0 });
    await rejects(go(today.booking.id, 1), 'invalid_state');

    await rejects(go(uuidv7(), 1), 'booking_not_found');
    expect(await auditOf(ok.booking.id)).toHaveLength(0);
  });
});
