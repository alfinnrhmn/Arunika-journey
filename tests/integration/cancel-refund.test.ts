import { afterAll, describe, expect, it } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import {
  auditLogs,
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
  approvePayment,
  cancelBooking,
  cancellationQuote,
  declineCancelRequest,
  hashToken,
  requestCancellation,
} from '../../src/features/booking';
import {
  approveRefunds,
  countCancelRequests,
  listRefundCases,
  processRefunds,
  refundCounts,
  refundsOfBooking,
  rejectRefunds,
} from '../../src/features/refunds';
import { ScheduleError, cancelSchedule } from '../../src/features/schedules/admin';
import { makeBooking, makeSchedule, makeTrip } from './factories';

afterAll(async () => {
  await closeDb();
});

const db = () => getDb();
const uid = () => uuidv7().slice(-12);
const TODAY = todayInJakarta();

const TIERS = [
  { fromDays: 30, toDays: null, refundPercent: 90 },
  { fromDays: 14, toDays: 29, refundPercent: 50 },
  { fromDays: 0, toDays: 13, refundPercent: 0 },
];

async function policy(tiers = TIERS) {
  const [p] = await db()
    .insert(cancellationPolicies)
    .values({ name: `Uji ${uid()}`, tiers, version: 900 + Math.floor(Math.random() * 90_000) })
    .returning();
  return p!;
}

async function staff(role: 'owner' | 'admin_ops' = 'admin_ops') {
  const [u] = await db()
    .insert(users)
    .values({ email: `cr-${uid()}@uji.example`, name: 'Staf Uji', role, status: 'active' })
    .returning();
  return u!;
}

type Pay = { kind: 'dp' | 'balance'; amount: number; status?: 'paid' | 'needs_verification' };

/** Booking Open Trip dengan jadwal `departIn` hari lagi, kursi sudah ditahan, dan pembayaran sesuai kasus. */
async function setup(opts: {
  departIn: number;
  status?: 'pending_payment' | 'confirmed' | 'needs_attention';
  pays?: Pay[];
  tiers?: typeof TIERS;
  total?: number;
}) {
  const trip = await makeTrip();
  const depart = addDaysIso(TODAY, opts.departIn);
  const holds = (opts.status ?? 'confirmed') !== 'needs_attention';
  const schedule = await makeSchedule(trip.id, {
    departureDate: depart,
    returnDate: addDaysIso(depart, 1),
    capacity: 10,
    seatsTaken: holds ? 2 : 0,
  });
  const pol = await policy(opts.tiers);
  const token = `tok-${uid()}-${uid()}`;
  const booking = await makeBooking(schedule.id, {
    status: opts.status ?? 'confirmed',
    totalAmount: opts.total ?? 2_000_000,
    dpAmount: 600_000,
    accessTokenHash: hashToken(token),
    contactEmail: `cr-${uid()}@uji.example`,
    holdExpiresAt: new Date(Date.now() + 3_600_000),
    cancellationPolicyId: pol.id,
    balanceStatus: (opts.status ?? 'confirmed') === 'confirmed' ? 'due' : null,
    balanceDueDate: addDaysIso(TODAY, Math.max(1, opts.departIn - 7)),
  });
  const pays: (typeof payments.$inferSelect)[] = [];
  for (const p of opts.pays ?? [{ kind: 'dp', amount: 600_000 }]) {
    const [row] = await db()
      .insert(payments)
      .values({
        bookingId: booking.id,
        kind: p.kind,
        provider: 'manual',
        amount: p.amount,
        status: p.status ?? 'paid',
        // Urutan pembuatan menentukan "terbaru"; beri jeda kecil agar stabil.
        createdAt: new Date(Date.now() - 10_000 + pays.length * 1000),
      })
      .returning();
    pays.push(row!);
  }
  return { booking, schedule, token, pays, policy: pol };
}

const reload = async (id: string) =>
  (await db().select().from(bookings).where(eq(bookings.id, id)))[0]!;
const seats = async (id: string) =>
  (await db().select().from(tripSchedules).where(eq(tripSchedules.id, id)))[0]!;
const refundsFor = (bookingId: string) =>
  db()
    .select({ r: refunds })
    .from(refunds)
    .innerJoin(payments, eq(payments.id, refunds.paymentId))
    .where(eq(payments.bookingId, bookingId))
    .then((rows) => rows.map((x) => x.r));
const mail = (email: string, template: string) =>
  db()
    .select()
    .from(outbox)
    .where(and(eq(outbox.toAddress, email), eq(outbox.template, template)));
const audits = (action: string, entityId: string) =>
  db()
    .select()
    .from(auditLogs)
    .where(and(eq(auditLogs.action, action), eq(auditLogs.entityId, entityId)));
const errCode = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e, 'seharusnya ditolak').toBeInstanceOf(BookingError);
  return (e as BookingError).code;
};

describe('pembatalan oleh staf', () => {
  it('Confirmed 20 hari sebelum berangkat: refund 50% dari yang dibayar menunggu Owner, kursi dilepas', async () => {
    const admin = await staff();
    const s = await setup({ departIn: 20 });
    const res = await cancelBooking(db(), {
      bookingId: s.booking.id,
      actorId: admin.id,
      reason: 'Pelanggan sakit',
    });
    expect(res.refund).toBe(300_000);
    const b = await reload(s.booking.id);
    expect(b.status).toBe('cancelled');
    expect(b.balanceStatus).toBeNull();
    expect(b.balanceDueDate).toBeNull();
    expect((await seats(s.schedule.id)).seatsTaken).toBe(0);

    const rows = await refundsFor(b.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      amount: 300_000,
      status: 'pending_approval',
      percent: 50,
      requestedBy: admin.id,
      paymentId: s.pays[0]!.id,
    });
    expect(await audits('booking.cancelled', b.id)).toHaveLength(1);
    expect(await audits('refund.requested', rows[0]!.id)).toHaveLength(1);
    const mails = await mail(b.contactEmail, 'booking_cancelled');
    expect(mails).toHaveLength(1);
    expect(mails[0]!.payload).toMatchObject({
      oleh: 'tim',
      refund: expect.stringContaining('300.000'),
    });
    // Alasan internal staf tidak diteruskan ke pelanggan.
    expect(JSON.stringify(mails[0]!.payload)).not.toContain('sakit');
  });

  it('tingkat 0%: dibatalkan tanpa baris refund dan tanpa janji refund di email', async () => {
    const s = await setup({ departIn: 5 });
    const res = await cancelBooking(db(), {
      bookingId: s.booking.id,
      actorId: (await staff()).id,
      reason: 'Mendadak batal',
    });
    expect(res.refund).toBe(0);
    expect(await refundsFor(s.booking.id)).toHaveLength(0);
    const [m] = await mail(s.booking.contactEmail, 'booking_cancelled');
    expect(m!.payload).not.toHaveProperty('refund');
  });

  it('admin boleh menetapkan nominal lain, tetapi tidak melebihi yang dibayar dan harus bulat', async () => {
    const admin = await staff();
    const s = await setup({ departIn: 5 });
    expect(
      await errCode(
        cancelBooking(db(), {
          bookingId: s.booking.id,
          actorId: admin.id,
          reason: 'Kebijakan khusus',
          refundAmount: 600_001,
        }),
      ),
    ).toBe('refund_invalid');
    expect(
      await errCode(
        cancelBooking(db(), {
          bookingId: s.booking.id,
          actorId: admin.id,
          reason: 'Kebijakan khusus',
          refundAmount: 100.5,
        }),
      ),
    ).toBe('refund_invalid');
    // Gagal tidak mengubah apa pun.
    expect((await reload(s.booking.id)).status).toBe('confirmed');
    expect((await seats(s.schedule.id)).seatsTaken).toBe(2);

    const res = await cancelBooking(db(), {
      bookingId: s.booking.id,
      actorId: admin.id,
      reason: 'Kebijakan khusus',
      refundAmount: 450_000,
    });
    expect(res.refund).toBe(450_000);
    expect((await refundsFor(s.booking.id))[0]!.percent).toBeNull();
  });

  it('bukti bayar yang belum diverifikasi menahan pembatalan', async () => {
    const s = await setup({
      departIn: 20,
      pays: [
        { kind: 'dp', amount: 600_000 },
        { kind: 'balance', amount: 1_400_000, status: 'needs_verification' },
      ],
    });
    expect(
      await errCode(
        cancelBooking(db(), {
          bookingId: s.booking.id,
          actorId: (await staff()).id,
          reason: 'Uji tahan',
        }),
      ),
    ).toBe('cancel_blocked');
    expect((await reload(s.booking.id)).status).toBe('confirmed');
    expect((await seats(s.schedule.id)).seatsTaken).toBe(2);
    expect(await refundsFor(s.booking.id)).toHaveLength(0);
  });

  it('DP dan pelunasan: nominal dibagi ke pembayaran terbaru dulu', async () => {
    const s = await setup({
      departIn: 40,
      pays: [
        { kind: 'dp', amount: 600_000 },
        { kind: 'balance', amount: 1_400_000 },
      ],
    });
    // 90% dari 2.000.000 = 1.800.000: pelunasan (terbaru) 1.400.000 + DP 400.000.
    const res = await cancelBooking(db(), {
      bookingId: s.booking.id,
      actorId: (await staff()).id,
      reason: 'Batal jauh hari',
    });
    expect(res.refund).toBe(1_800_000);
    const rows = await refundsFor(s.booking.id);
    const byPay = new Map(rows.map((r) => [r.paymentId, r.amount]));
    expect(byPay.get(s.pays[1]!.id)).toBe(1_400_000);
    expect(byPay.get(s.pays[0]!.id)).toBe(400_000);
    expect(rows.reduce((a, r) => a + r.amount, 0)).toBe(1_800_000);
  });

  it('tanpa tanggal berangkat (Private Trip): nominal wajib ditentukan, lalu diterima', async () => {
    const admin = await staff();
    const pol = await policy();
    const booking = await makeBooking(null, {
      type: 'private',
      status: 'confirmed',
      totalAmount: 5_000_000,
      dpAmount: 1_500_000,
      adults: 2,
      seatCount: 2,
      cancellationPolicyId: pol.id,
      contactEmail: `cr-${uid()}@uji.example`,
      balanceStatus: 'due',
    });
    await db().insert(payments).values({
      bookingId: booking.id,
      kind: 'dp',
      provider: 'manual',
      amount: 1_500_000,
      status: 'paid',
    });
    const quote = await cancellationQuote(db(), booking);
    expect(quote).toMatchObject({
      departure: null,
      percent: null,
      suggested: null,
      refundable: 1_500_000,
    });
    expect(
      await errCode(
        cancelBooking(db(), { bookingId: booking.id, actorId: admin.id, reason: 'Batal' }),
      ),
    ).toBe('refund_invalid');
    const res = await cancelBooking(db(), {
      bookingId: booking.id,
      actorId: admin.id,
      reason: 'Batal',
      refundAmount: 750_000,
    });
    expect(res.refund).toBe(750_000);
    expect(res.releasedSeats).toBe(false);
  });

  it('needs_attention (kursi habis setelah bayar): refund penuh bawaan, tidak ada kursi yang dilepas', async () => {
    const s = await setup({ departIn: 3, status: 'needs_attention' });
    const res = await cancelBooking(db(), {
      bookingId: s.booking.id,
      actorId: (await staff()).id,
      reason: 'Kursi habis, pelanggan menolak jadwal lain',
    });
    expect(res.refund).toBe(600_000);
    expect(res.releasedSeats).toBe(false);
    expect((await seats(s.schedule.id)).seatsTaken).toBe(0);
    expect((await refundsFor(s.booking.id))[0]).toMatchObject({ amount: 600_000, percent: 100 });
  });

  it('pending_payment tanpa pembayaran lunas: dibatalkan tanpa refund, pembayaran menunggu kedaluwarsa', async () => {
    const s = await setup({
      departIn: 20,
      status: 'pending_payment',
      pays: [{ kind: 'dp', amount: 600_000, status: 'paid' }],
    });
    // Ganti pembayaran jadi 'pending' (belum bayar).
    await db()
      .update(payments)
      .set({ status: 'expired' })
      .where(eq(payments.bookingId, s.booking.id));
    const [pend] = await db()
      .insert(payments)
      .values({ bookingId: s.booking.id, kind: 'dp', provider: 'manual', amount: 600_000 })
      .returning();
    const res = await cancelBooking(db(), {
      bookingId: s.booking.id,
      actorId: (await staff()).id,
      reason: 'Pelanggan minta batal',
    });
    expect(res.refund).toBe(0);
    expect(res.releasedSeats).toBe(true);
    const [p] = await db().select().from(payments).where(eq(payments.id, pend!.id));
    expect(p!.status).toBe('expired');
    expect((await seats(s.schedule.id)).seatsTaken).toBe(0);
  });

  it('status yang tidak bisa dibatalkan ditolak; alasan wajib; dua pembatalan serentak hanya satu berhasil', async () => {
    const admin = await staff();
    const s = await setup({ departIn: 20 });
    expect(
      await errCode(
        cancelBooking(db(), { bookingId: s.booking.id, actorId: admin.id, reason: 'x' }),
      ),
    ).toBe('reason_required');
    const results = await Promise.allSettled([
      cancelBooking(db(), { bookingId: s.booking.id, actorId: admin.id, reason: 'Serentak satu' }),
      cancelBooking(db(), { bookingId: s.booking.id, actorId: admin.id, reason: 'Serentak dua' }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect((lost.reason as BookingError).code).toBe('invalid_state');
    expect((await seats(s.schedule.id)).seatsTaken).toBe(0);
    expect(await refundsFor(s.booking.id)).toHaveLength(1);
    expect(await audits('booking.cancelled', s.booking.id)).toHaveLength(1);
  });
});

describe('pelanggan: batal dan ajukan pembatalan', () => {
  it('pending_payment: dibatalkan sendiri, kursi dilepas, tanpa pelaku staf', async () => {
    const s = await setup({
      departIn: 20,
      status: 'pending_payment',
      pays: [{ kind: 'dp', amount: 600_000, status: 'paid' }],
    });
    await db()
      .update(payments)
      .set({ status: 'pending' })
      .where(eq(payments.bookingId, s.booking.id));
    const r = await requestCancellation(db(), {
      code: s.booking.code,
      token: s.token,
      reason: '',
    });
    expect(r.result).toBe('cancelled');
    expect((await reload(s.booking.id)).status).toBe('cancelled');
    expect((await seats(s.schedule.id)).seatsTaken).toBe(0);
    const [a] = await audits('booking.cancelled', s.booking.id);
    expect(a!.actorId).toBeNull();
    const [m] = await mail(s.booking.contactEmail, 'booking_cancelled');
    expect(m!.payload).toMatchObject({ oleh: 'anda' });
  });

  it('pending_payment dengan bukti sedang diperiksa: ditahan', async () => {
    const s = await setup({
      departIn: 20,
      status: 'pending_payment',
      pays: [{ kind: 'dp', amount: 600_000, status: 'needs_verification' }],
    });
    expect(
      await errCode(
        requestCancellation(db(), { code: s.booking.code, token: s.token, reason: '' }),
      ),
    ).toBe('cancel_blocked');
    expect((await reload(s.booking.id)).status).toBe('pending_payment');
  });

  it('Confirmed: hanya diajukan (idempotent), tidak membatalkan dan tidak melepas kursi', async () => {
    const s = await setup({ departIn: 20 });
    const first = await requestCancellation(db(), {
      code: s.booking.code,
      token: s.token,
      reason: 'Ada keperluan keluarga',
    });
    const again = await requestCancellation(db(), {
      code: s.booking.code,
      token: s.token,
      reason: 'Ada keperluan keluarga',
    });
    expect([first.result, again.result]).toEqual(['requested', 'requested']);
    const b = await reload(s.booking.id);
    expect(b.status).toBe('confirmed');
    expect(b.cancelRequestedAt).not.toBeNull();
    expect(b.cancelRequestReason).toBe('Ada keperluan keluarga');
    expect((await seats(s.schedule.id)).seatsTaken).toBe(2);
    expect(await audits('booking.cancel_requested', b.id)).toHaveLength(1);
    expect(await countCancelRequests(db())).toBeGreaterThanOrEqual(1);
  });

  it('token salah atau kode salah: tidak ditemukan; status lain ditolak', async () => {
    const s = await setup({ departIn: 20 });
    expect(
      await errCode(
        requestCancellation(db(), { code: s.booking.code, token: 'salah', reason: '' }),
      ),
    ).toBe('booking_not_found');
    const done = await setup({ departIn: 20 });
    await cancelBooking(db(), {
      bookingId: done.booking.id,
      actorId: (await staff()).id,
      reason: 'Sudah',
    });
    expect(
      await errCode(
        requestCancellation(db(), { code: done.booking.code, token: done.token, reason: '' }),
      ),
    ).toBe('invalid_state');
  });

  it('admin menolak pengajuan: alasan wajib, booking tetap Confirmed, pelanggan dikabari', async () => {
    const admin = await staff();
    const s = await setup({ departIn: 20 });
    await requestCancellation(db(), {
      code: s.booking.code,
      token: s.token,
      reason: 'Ingin batal',
    });
    expect(
      await errCode(
        declineCancelRequest(db(), { bookingId: s.booking.id, actorId: admin.id, reason: '' }),
      ),
    ).toBe('reason_required');
    await declineCancelRequest(db(), {
      bookingId: s.booking.id,
      actorId: admin.id,
      reason: 'Sudah melewati batas pembatalan',
    });
    const b = await reload(s.booking.id);
    expect(b.status).toBe('confirmed');
    expect(b.cancelRequestedAt).toBeNull();
    const [m] = await mail(b.contactEmail, 'cancel_request_declined');
    expect(m!.payload).toMatchObject({ alasan: 'Sudah melewati batas pembatalan' });
    expect(
      await errCode(
        declineCancelRequest(db(), { bookingId: s.booking.id, actorId: admin.id, reason: 'Lagi' }),
      ),
    ).toBe('invalid_state');
  });

  it('pembatalan staf membersihkan pengajuan pelanggan', async () => {
    const s = await setup({ departIn: 20 });
    await requestCancellation(db(), { code: s.booking.code, token: s.token, reason: 'Batal ya' });
    await cancelBooking(db(), {
      bookingId: s.booking.id,
      actorId: (await staff()).id,
      reason: 'Disetujui',
    });
    const b = await reload(s.booking.id);
    expect(b.cancelRequestedAt).toBeNull();
    expect(b.cancelRequestReason).toBeNull();
  });
});

describe('keputusan refund', () => {
  async function cancelled(opts: Parameters<typeof setup>[0] = { departIn: 40 }) {
    const admin = await staff();
    const owner = await staff('owner');
    const s = await setup(opts);
    await cancelBooking(db(), {
      bookingId: s.booking.id,
      actorId: admin.id,
      reason: 'Untuk uji refund',
    });
    return { ...s, admin, owner };
  }

  it('Owner menyetujui, staf menandai ditransfer: pembayaran refunded, booking refunded, email terkirim', async () => {
    const s = await cancelled({
      departIn: 40,
      pays: [
        { kind: 'dp', amount: 600_000 },
        { kind: 'balance', amount: 1_400_000 },
      ],
    });
    const before = await refundCounts(db());
    expect(before.menunggu).toBeGreaterThanOrEqual(1);
    const queue = await listRefundCases(db(), 'menunggu');
    const kasus = queue.find((c) => c.bookingId === s.booking.id)!;
    expect(kasus).toMatchObject({ amount: 1_800_000, paid: 2_000_000, status: 'pending_approval' });
    expect(kasus.refundIds).toHaveLength(2);

    const ok = await approveRefunds(db(), {
      bookingId: s.booking.id,
      actorId: s.owner.id,
      note: 'Sesuai kebijakan',
    });
    expect(ok.amount).toBe(1_800_000);
    let rows = await refundsFor(s.booking.id);
    expect(rows.every((r) => r.status === 'approved' && r.approvedBy === s.owner.id)).toBe(true);
    expect(
      (await listRefundCases(db(), 'transfer')).some((c) => c.bookingId === s.booking.id),
    ).toBe(true);
    expect((await mail(s.booking.contactEmail, 'refund_approved'))[0]!.payload).toMatchObject({
      jumlah: expect.stringContaining('1.800.000'),
    });
    // Keputusan kedua pada booking yang sama tidak ada lagi.
    expect(
      await errCode(approveRefunds(db(), { bookingId: s.booking.id, actorId: s.owner.id })),
    ).toBe('refund_state');

    const done = await processRefunds(db(), {
      bookingId: s.booking.id,
      actorId: s.admin.id,
      note: 'Transfer 3 Des, ke rekening pengirim',
    });
    expect(done.amount).toBe(1_800_000);
    rows = await refundsFor(s.booking.id);
    expect(rows.every((r) => r.status === 'processed' && r.processedBy === s.admin.id)).toBe(true);
    const pays = await db().select().from(payments).where(eq(payments.bookingId, s.booking.id));
    const st = new Map(pays.map((p) => [p.id, p.status]));
    expect(st.get(s.pays[1]!.id)).toBe('refunded'); // 1.400.000 dari 1.400.000
    expect(st.get(s.pays[0]!.id)).toBe('partially_refunded'); // 400.000 dari 600.000
    expect((await reload(s.booking.id)).status).toBe('refunded');
    expect((await mail(s.booking.contactEmail, 'refund_processed')).length).toBe(1);
    const summary = await refundsOfBooking(db(), s.booking.id);
    expect(summary).toMatchObject({ processed: 1_800_000, pending: 0, approved: 0 });
    for (const r of rows) {
      expect(await audits('refund.approved', r.id)).toHaveLength(1);
      expect(await audits('refund.processed', r.id)).toHaveLength(1);
    }
  });

  it('Owner mengubah nominal: dibagi ulang; di luar yang dibayar ditolak', async () => {
    const s = await cancelled({
      departIn: 40,
      pays: [
        { kind: 'dp', amount: 600_000 },
        { kind: 'balance', amount: 1_400_000 },
      ],
    });
    for (const bad of [0, -5, 2_000_001, 10.5]) {
      expect(
        await errCode(
          approveRefunds(db(), { bookingId: s.booking.id, actorId: s.owner.id, amount: bad }),
        ),
      ).toBe('refund_invalid');
    }
    expect((await refundsFor(s.booking.id)).every((r) => r.status === 'pending_approval')).toBe(
      true,
    );

    const ok = await approveRefunds(db(), {
      bookingId: s.booking.id,
      actorId: s.owner.id,
      amount: 1_000_000,
    });
    expect(ok.amount).toBe(1_000_000);
    const rows = await refundsFor(s.booking.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      amount: 1_000_000,
      status: 'approved',
      paymentId: s.pays[1]!.id,
    });
    // Boleh naik sampai total yang dibayar.
    const s2 = await cancelled({ departIn: 40 });
    const up = await approveRefunds(db(), {
      bookingId: s2.booking.id,
      actorId: s2.owner.id,
      amount: 600_000,
    });
    expect(up.amount).toBe(600_000);
  });

  it('Owner menolak: alasan wajib, booking tetap Dibatalkan, tidak ada dana yang kembali', async () => {
    const s = await cancelled();
    expect(
      await errCode(
        rejectRefunds(db(), { bookingId: s.booking.id, actorId: s.owner.id, note: '' }),
      ),
    ).toBe('reason_required');
    await rejectRefunds(db(), {
      bookingId: s.booking.id,
      actorId: s.owner.id,
      note: 'Bukan kebijakan kami',
    });
    const rows = await refundsFor(s.booking.id);
    expect(rows.every((r) => r.status === 'rejected')).toBe(true);
    expect((await reload(s.booking.id)).status).toBe('cancelled');
    const pays = await db().select().from(payments).where(eq(payments.bookingId, s.booking.id));
    expect(pays.every((p) => p.status === 'paid')).toBe(true);
    expect((await mail(s.booking.contactEmail, 'refund_rejected'))[0]!.payload).toMatchObject({
      alasan: 'Bukan kebijakan kami',
    });
    // Tidak bisa ditandai ditransfer setelah ditolak.
    expect(
      await errCode(
        processRefunds(db(), { bookingId: s.booking.id, actorId: s.admin.id, note: 'Transfer' }),
      ),
    ).toBe('refund_state');
  });

  it('ditransfer hanya setelah disetujui; refund penuh pada satu pembayaran = refunded', async () => {
    const s = await cancelled();
    expect(
      await errCode(
        processRefunds(db(), { bookingId: s.booking.id, actorId: s.admin.id, note: 'Transfer' }),
      ),
    ).toBe('refund_state');
    await approveRefunds(db(), { bookingId: s.booking.id, actorId: s.owner.id, amount: 600_000 });
    await processRefunds(db(), {
      bookingId: s.booking.id,
      actorId: s.admin.id,
      note: 'Transfer lunas',
    });
    const [p] = await db().select().from(payments).where(eq(payments.id, s.pays[0]!.id));
    expect(p!.status).toBe('refunded');
  });

  it('persetujuan serentak: hanya satu yang menang, email satu kali', async () => {
    const s = await cancelled();
    const r = await Promise.allSettled([
      approveRefunds(db(), { bookingId: s.booking.id, actorId: s.owner.id }),
      approveRefunds(db(), { bookingId: s.booking.id, actorId: s.owner.id }),
    ]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect((await mail(s.booking.contactEmail, 'refund_approved')).length).toBe(1);
  });

  it('refund yang sudah diajukan mengurangi sisa yang bisa direfund (tidak pernah melebihi dibayar)', async () => {
    const s = await cancelled();
    const [b] = await db().select().from(bookings).where(eq(bookings.id, s.booking.id));
    const q = await cancellationQuote(db(), b!);
    expect(q.refundable).toBe(60_000); // 600.000 dibayar, 540.000 (90%, 40 hari sebelum berangkat) sudah diajukan
  });
});

describe('pembatalan jadwal beserta bookingnya', () => {
  it('tanpa cascade tetap ditolak; dengan cascade semua booking aktif dibatalkan dengan refund penuh', async () => {
    const admin = await staff();
    const trip = await makeTrip();
    const depart = addDaysIso(TODAY, 20);
    const schedule = await makeSchedule(trip.id, {
      departureDate: depart,
      returnDate: addDaysIso(depart, 1),
      capacity: 10,
      seatsTaken: 4,
    });
    const pol = await policy();
    const mk = async (status: 'confirmed' | 'pending_payment', paid: boolean) => {
      const b = await makeBooking(schedule.id, {
        status,
        totalAmount: 2_000_000,
        dpAmount: 600_000,
        contactEmail: `cr-${uid()}@uji.example`,
        cancellationPolicyId: pol.id,
        holdExpiresAt: new Date(Date.now() + 3_600_000),
      });
      await db()
        .insert(payments)
        .values({
          bookingId: b.id,
          kind: 'dp',
          provider: 'manual',
          amount: 600_000,
          status: paid ? 'paid' : 'pending',
        });
      return b;
    };
    const paid = await mk('confirmed', true);
    const unpaid = await mk('pending_payment', false);

    const e = await cancelSchedule(db(), {
      id: schedule.id,
      actorId: admin.id,
      reason: 'Cuaca buruk',
    }).then(
      () => null,
      (x: unknown) => x,
    );
    expect((e as ScheduleError).code).toBe('has_active_bookings');
    expect((await seats(schedule.id)).status).not.toBe('cancelled');

    const res = await cancelSchedule(db(), {
      id: schedule.id,
      actorId: admin.id,
      reason: 'Cuaca buruk',
      cascade: true,
    });
    expect(res).toMatchObject({ cancelledBookings: 2, refundTotal: 600_000 });
    const s = await seats(schedule.id);
    expect(s.status).toBe('cancelled');
    expect(s.seatsTaken).toBe(0);
    expect((await reload(paid.id)).status).toBe('cancelled');
    expect((await reload(unpaid.id)).status).toBe('cancelled');
    // Refund penuh (bukan 50% kebijakan) karena jadwal dibatalkan operator; tetap menunggu Owner.
    const rows = await refundsFor(paid.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ amount: 600_000, status: 'pending_approval', percent: 100 });
    expect(await refundsFor(unpaid.id)).toHaveLength(0);
    // Alasan jadwal diteruskan ke peserta.
    const [m] = await mail(paid.contactEmail, 'booking_cancelled');
    expect(m!.payload).toMatchObject({ alasan: 'Cuaca buruk', oleh: 'tim' });
  });

  it('satu booking dengan bukti belum diverifikasi menggagalkan semuanya (tanpa pembatalan setengah jalan)', async () => {
    const admin = await staff();
    const trip = await makeTrip();
    const depart = addDaysIso(TODAY, 20);
    const schedule = await makeSchedule(trip.id, {
      departureDate: depart,
      returnDate: addDaysIso(depart, 1),
      capacity: 10,
      seatsTaken: 4,
    });
    const ids: string[] = [];
    for (const ps of ['paid', 'needs_verification'] as const) {
      const b = await makeBooking(schedule.id, {
        status: 'confirmed',
        totalAmount: 2_000_000,
        dpAmount: 600_000,
        contactEmail: `cr-${uid()}@uji.example`,
      });
      await db()
        .insert(payments)
        .values({ bookingId: b.id, kind: 'dp', provider: 'manual', amount: 600_000, status: ps });
      ids.push(b.id);
    }
    const e = await cancelSchedule(db(), {
      id: schedule.id,
      actorId: admin.id,
      reason: 'Cuaca buruk',
      cascade: true,
    }).then(
      () => null,
      (x: unknown) => x,
    );
    expect((e as ScheduleError).code).toBe('payments_pending');
    expect((await seats(schedule.id)).seatsTaken).toBe(4);
    const rows = await db().select().from(bookings).where(inArray(bookings.id, ids));
    expect(rows.every((r) => r.status === 'confirmed')).toBe(true);
    expect(await refundsFor(ids[0]!)).toHaveLength(0);
  });
});

describe('persetujuan DP setelah pembatalan', () => {
  it('booking yang sudah dibatalkan tidak bisa lagi disetujui pembayarannya', async () => {
    const s = await setup({
      departIn: 20,
      status: 'pending_payment',
      pays: [{ kind: 'dp', amount: 600_000, status: 'paid' }],
    });
    const [pay] = await db()
      .insert(payments)
      .values({
        bookingId: s.booking.id,
        kind: 'balance',
        provider: 'manual',
        amount: 100,
        status: 'needs_verification',
      })
      .returning();
    // Ada bukti menunggu: pembatalan ditahan, jadi booking tidak pernah sampai ke status batal dengan bukti menggantung.
    expect(
      await errCode(
        cancelBooking(db(), {
          bookingId: s.booking.id,
          actorId: (await staff()).id,
          reason: 'Batal',
        }),
      ),
    ).toBe('cancel_blocked');
    await db().update(payments).set({ status: 'rejected' }).where(eq(payments.id, pay!.id));
    await db()
      .update(payments)
      .set({ status: 'expired' })
      .where(and(eq(payments.bookingId, s.booking.id), eq(payments.kind, 'dp')));
    await cancelBooking(db(), {
      bookingId: s.booking.id,
      actorId: (await staff()).id,
      reason: 'Batal',
    });
    const [dp2] = await db()
      .insert(payments)
      .values({
        bookingId: s.booking.id,
        kind: 'dp',
        provider: 'manual',
        amount: 600_000,
        status: 'needs_verification',
      })
      .returning();
    expect(
      await errCode(approvePayment(db(), { paymentId: dp2!.id, actorId: (await staff()).id })),
    ).toBe('invalid_state');
  });
});

describe('hari acuan dan kebijakan tercatat', () => {
  it('persen refund memakai tanggal pengajuan pelanggan, bukan tanggal admin memutuskan', async () => {
    // Berangkat 20 hari lagi (kebijakan uji: 14-29 hari = 50%). Pengajuan 10 hari lalu = H-30 (90%).
    const s = await setup({ departIn: 20 });
    const requestedAt = new Date(Date.now() - 10 * 24 * 3_600_000);
    await db()
      .update(bookings)
      .set({ cancelRequestedAt: requestedAt })
      .where(eq(bookings.id, s.booking.id));
    const q = await cancellationQuote(db(), await reload(s.booking.id));
    expect(q.daysBefore).toBe(30);
    expect(q.percent).toBe(90);
    // Tanpa pengajuan: hari ini (H-20 = 50%).
    const none = await cancellationQuote(db(), {
      ...(await reload(s.booking.id)),
      cancelRequestedAt: null,
    });
    expect(none.percent).toBe(50);
  });

  it('booking tanpa kebijakan tercatat memakai angka bawaan, bukan versi terbaru yang terbit sesudahnya', async () => {
    const s = await setup({ departIn: 20 });
    await policy([{ fromDays: 0, toDays: null, refundPercent: 0 }]);
    await db()
      .update(bookings)
      .set({ cancellationPolicyId: null })
      .where(eq(bookings.id, s.booking.id));
    const q = await cancellationQuote(db(), await reload(s.booking.id));
    expect(q.source).toBe('bawaan');
  });
});
