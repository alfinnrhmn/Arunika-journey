/** Pagar uang: refund tidak diajukan dua kali, keputusan pembayaran tidak tertimpa, dan penolakan tidak membatalkan. */
import { afterAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import {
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
  approvePayment,
  BookingError,
  cancelBooking,
  changePartySize,
  hashToken,
  listMovableSchedules,
  moveBookingWithin,
  OVERDUE_CANCEL_GRACE_DAYS,
  rejectPayment,
  submitProof,
  sweepOverdueCancellations,
} from '../../src/features/booking';
import { approveRefunds, processRefunds, rejectRefunds } from '../../src/features/refunds';
import { makeBooking, makeSchedule, makeTrip } from './factories';

const db = () => getDb();
const uid = () => uuidv7().slice(-12);
const TODAY = todayInJakarta();
const HOUR = 3_600_000;

afterAll(async () => closeDb());

async function owner() {
  const [u] = await db()
    .insert(users)
    .values({ email: `mg-${uid()}@uji.example`, name: 'Owner', role: 'owner', status: 'active' })
    .returning();
  return u!;
}

/** Booking Confirmed lunas, 3 dewasa x 1.000.000, kebijakan refund 100%, plus satu jadwal lain di paket yang sama. */
async function paidBooking() {
  const trip = await makeTrip({ title: 'Pagar Uang', childPrice: 500_000 });
  const dep = addDaysIso(TODAY, 30);
  const schedule = await makeSchedule(trip.id, {
    departureDate: dep,
    returnDate: addDaysIso(dep, 1),
    capacity: 10,
    seatsTaken: 3,
    bookingCutoffDays: 0,
  });
  const other = await makeSchedule(trip.id, {
    departureDate: addDaysIso(TODAY, 45),
    returnDate: addDaysIso(TODAY, 46),
    capacity: 10,
    seatsTaken: 0,
    bookingCutoffDays: 0,
    priceOverride: 500_000,
  });
  const [policy] = await db()
    .insert(cancellationPolicies)
    .values({
      name: `Pagar ${uid()}`,
      tiers: [{ fromDays: 0, toDays: null, refundPercent: 100 }],
      version: 900 + Math.floor(Math.random() * 90_000),
    })
    .returning();
  const booking = await makeBooking(schedule.id, {
    code: `ARJ-MG-${uid()}`,
    status: 'confirmed',
    adults: 3,
    children: 0,
    seatCount: 3,
    priceLines: [{ label: 'Dewasa', qty: 3, unitPrice: 1_000_000, amount: 3_000_000 }],
    totalAmount: 3_000_000,
    dpPercent: 30,
    dpAmount: 900_000,
    contactEmail: `mg-${uid()}@uji.example`,
    cancellationPolicyId: policy!.id,
    balanceStatus: 'paid',
  });
  await db().insert(payments).values({
    bookingId: booking.id,
    kind: 'dp',
    provider: 'manual',
    amount: 3_000_000,
    status: 'paid',
  });
  await db()
    .insert(bookingParticipants)
    .values(
      [1, 2, 3].map((i) => ({
        bookingId: booking.id,
        position: i,
        fullName: `Peserta ${i}`,
        kind: 'adult' as const,
      })),
    );
  return { booking, other };
}

const reload = async (id: string) =>
  (await db().select().from(bookings).where(eq(bookings.id, id)))[0]!;
const refundSum = async (bookingId: string) =>
  (
    await db()
      .select({ amount: refunds.amount })
      .from(refunds)
      .innerJoin(payments, eq(payments.id, refunds.paymentId))
      .where(eq(payments.bookingId, bookingId))
  ).reduce((s, r) => s + r.amount, 0);
const code = async (op: Promise<unknown>) => {
  const e = await op.then(
    () => null,
    (err: unknown) => err,
  );
  return e instanceof BookingError ? e.code : e;
};
const change = (bookingId: string, actorId: string, adults: number) =>
  changePartySize(db(), { bookingId, actorId, adults, children: 0, reason: 'Ubah uji' });

describe('refund yang belum selesai', () => {
  it('menahan ubah peserta dan pindah jadwal, sehingga uang yang sama tidak diajukan dua kali', async () => {
    const staff = await owner();
    const { booking, other } = await paidBooking();
    await change(booking.id, staff.id, 2);
    expect(await refundSum(booking.id)).toBe(1_000_000);

    expect(await code(change(booking.id, staff.id, 1))).toBe('refund_open');
    expect(await code(change(booking.id, staff.id, 3))).toBe('refund_open');
    const current = await reload(booking.id);
    expect(await listMovableSchedules(db(), current)).toEqual([]);
    const move = db().transaction((tx) =>
      moveBookingWithin(tx, {
        bookingId: booking.id,
        actorId: staff.id,
        targetScheduleId: other.id,
        reason: 'Pindah uji',
      }),
    );
    expect(await code(move)).toBe('refund_open');

    // Disetujui tetapi belum ditransfer masih menahan; setelah ditransfer boleh lagi dan hanya selisih baru diajukan.
    await approveRefunds(db(), { bookingId: booking.id, actorId: staff.id });
    expect(await code(change(booking.id, staff.id, 1))).toBe('refund_open');
    await processRefunds(db(), { bookingId: booking.id, actorId: staff.id, note: 'Transfer uji' });
    await change(booking.id, staff.id, 1);
    expect(await refundSum(booking.id)).toBe(2_000_000);
  });

  it('refund yang ditolak tidak menahan apa pun', async () => {
    const staff = await owner();
    const { booking } = await paidBooking();
    await change(booking.id, staff.id, 2);
    await rejectRefunds(db(), { bookingId: booking.id, actorId: staff.id, note: 'Ditolak uji' });
    await change(booking.id, staff.id, 3);
    expect((await reload(booking.id)).adults).toBe(3);
  });

  it('refund yang ditolak tidak ikut diajukan lagi oleh perubahan berikutnya', async () => {
    const staff = await owner();
    const { booking } = await paidBooking();
    await change(booking.id, staff.id, 2);
    await rejectRefunds(db(), { bookingId: booking.id, actorId: staff.id, note: 'Ditolak uji' });
    await change(booking.id, staff.id, 1);
    // 1 juta yang ditolak tidak dihitung lagi; hanya 1 juta dari pengurangan kedua.
    expect(await refundSum(booking.id)).toBe(2_000_000);
    const last = await db()
      .select({ amount: refunds.amount, status: refunds.status })
      .from(refunds)
      .innerJoin(payments, eq(payments.id, refunds.paymentId))
      .where(eq(payments.bookingId, booking.id));
    expect(last.filter((r) => r.status === 'pending_approval').map((r) => r.amount)).toEqual([
      1_000_000,
    ]);
  });

  it('persetujuan tanpa ubah nominal tetap tidak boleh melebihi kelebihan bayar', async () => {
    const staff = await owner();
    const { booking } = await paidBooking();
    await change(booking.id, staff.id, 2);
    // Pengajuan lama yang sudah tidak cocok (total kembali sama dengan uang masuk).
    await db().update(bookings).set({ totalAmount: 3_000_000 }).where(eq(bookings.id, booking.id));
    expect(await code(approveRefunds(db(), { bookingId: booking.id, actorId: staff.id }))).toBe(
      'refund_invalid',
    );
  });
});

describe('unggah bukti DP', () => {
  it('tidak menimpa keputusan admin yang terjadi selagi berkas diunggah', async () => {
    const staff = await owner();
    const trip = await makeTrip();
    const schedule = await makeSchedule(trip.id, { capacity: 10, seatsTaken: 1 });
    const token = `tok-${uid()}`;
    const booking = await makeBooking(schedule.id, {
      code: `ARJ-MG-${uid()}`,
      status: 'pending_payment',
      adults: 1,
      children: 0,
      seatCount: 1,
      totalAmount: 1_000_000,
      dpAmount: 300_000,
      accessTokenHash: hashToken(token),
      holdExpiresAt: new Date(Date.now() + HOUR),
    });
    const [payment] = await db()
      .insert(payments)
      .values({
        bookingId: booking.id,
        kind: 'dp',
        provider: 'manual',
        amount: 300_000,
        status: 'needs_verification',
      })
      .returning();
    const storage = {
      put: async () => {
        await approvePayment(db(), { paymentId: payment!.id, actorId: staff.id });
      },
    };
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(64),
    ]);
    const upload = submitProof(db(), storage as never, {
      code: booking.code,
      token,
      data: png,
      mime: 'image/png',
    });
    expect(await code(upload)).toBe('invalid_state');
    const [after] = await db().select().from(payments).where(eq(payments.id, payment!.id));
    expect(after!.status).toBe('paid');
  });
});

describe('penolakan bukti pelunasan', () => {
  it('memberi waktu unggah ulang walau batas lama sudah lewat', async () => {
    const staff = await owner();
    const { booking } = await paidBooking();
    await db()
      .update(bookings)
      .set({
        totalAmount: 4_000_000,
        balanceStatus: 'overdue',
        balanceDueDate: addDaysIso(TODAY, -10),
      })
      .where(eq(bookings.id, booking.id));
    const [proof] = await db()
      .insert(payments)
      .values({
        bookingId: booking.id,
        kind: 'balance',
        provider: 'manual',
        amount: 1_000_000,
        status: 'needs_verification',
      })
      .returning();
    await rejectPayment(db(), { paymentId: proof!.id, actorId: staff.id, reason: 'Gambar buram' });

    const due = addDaysIso(TODAY, OVERDUE_CANCEL_GRACE_DAYS);
    await sweepOverdueCancellations(db());
    expect(await reload(booking.id)).toMatchObject({
      status: 'confirmed',
      balanceStatus: 'due',
      balanceDueDate: due,
    });
    const mails = await db()
      .select()
      .from(outbox)
      .where(eq(outbox.toAddress, booking.contactEmail));
    const rejected = mails.find((m) => m.template === 'payment_rejected');
    expect(rejected!.payload).toMatchObject({ jatuh_tempo: due });
  });
});

describe('batas pelunasan setelah penolakan', () => {
  async function rejected(departureInDays: number, dueInDays: number) {
    const staff = await owner();
    const { booking } = await paidBooking();
    const departure = addDaysIso(TODAY, departureInDays);
    await db()
      .update(tripSchedules)
      .set({ departureDate: departure, returnDate: addDaysIso(departure, 1) })
      .where(eq(tripSchedules.id, booking.scheduleId!));
    await db()
      .update(bookings)
      .set({ balanceStatus: 'overdue', balanceDueDate: addDaysIso(TODAY, dueInDays) })
      .where(eq(bookings.id, booking.id));
    const [proof] = await db()
      .insert(payments)
      .values({
        bookingId: booking.id,
        kind: 'balance',
        provider: 'manual',
        amount: 1_000_000,
        status: 'needs_verification',
      })
      .returning();
    await rejectPayment(db(), { paymentId: proof!.id, actorId: staff.id, reason: 'Gambar buram' });
    return (await reload(booking.id)).balanceDueDate;
  }

  it('tidak melewati hari berangkat', async () => {
    expect(await rejected(1, -3)).toBe(addDaysIso(TODAY, 1));
  });

  it('dibiarkan bila perjalanannya sudah lewat', async () => {
    expect(await rejected(-1, -5)).toBe(addDaysIso(TODAY, -5));
  });
});

describe('unggah bukti bersamaan dengan pembatalan', () => {
  it('salah satu ditolak dengan rapi, tidak pernah saling mengunci', async () => {
    const staff = await owner();
    const trip = await makeTrip({ title: 'Kunci Ganda' });
    const schedule = await makeSchedule(trip.id, {
      departureDate: addDaysIso(TODAY, 30),
      returnDate: addDaysIso(TODAY, 31),
      capacity: 40,
      seatsTaken: 30,
    });
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(64),
    ]);
    const failures: unknown[] = [];
    for (let i = 0; i < 25; i++) {
      const token = `tok-${uid()}`;
      const booking = await makeBooking(schedule.id, {
        code: `ARJ-MG-${uid()}`,
        status: 'pending_payment',
        adults: 1,
        children: 0,
        seatCount: 1,
        totalAmount: 1_000_000,
        dpAmount: 300_000,
        accessTokenHash: hashToken(token),
        holdExpiresAt: new Date(Date.now() + HOUR),
      });
      await db()
        .insert(payments)
        .values({ bookingId: booking.id, kind: 'dp', provider: 'manual', amount: 300_000 });
      const results = await Promise.allSettled([
        submitProof(db(), { put: async () => {} } as never, {
          code: booking.code,
          token,
          data: png,
          mime: 'image/png',
        }),
        // Jeda bergeser tiap putaran agar kedua transaksi sempat berpotongan.
        new Promise((r) => setTimeout(r, i % 8)).then(() =>
          cancelBooking(db(), { bookingId: booking.id, actorId: staff.id, reason: 'Uji kunci' }),
        ),
      ]);
      for (const r of results) if (r.status === 'rejected') failures.push(r.reason);
    }
    expect(failures.filter((e) => !(e instanceof BookingError))).toEqual([]);
  });
});
