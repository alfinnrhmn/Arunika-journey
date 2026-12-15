import { afterAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import {
  auditLogs,
  bookings,
  media,
  outbox,
  payments,
  refunds,
  settings,
  tripSchedules,
  users,
} from '../../src/server/db/schema';
import type { ObjectStorage } from '../../src/server/storage';
import { todayInJakarta } from '../../src/lib/format';
import { addDaysIso } from '../../src/features/quotes/proposal-schemas';
import {
  BookingError,
  approvePayment,
  cancellationQuoteById,
  computeBalanceDueDate,
  extendBalanceDue,
  OVERDUE_CANCEL_GRACE_DAYS,
  findBookingByAccess,
  hashToken,
  rejectPayment,
  submitBalanceProof,
  submitProof,
  sweepBalances,
  sweepOverdueCancellations,
} from '../../src/features/booking';
import { makeBooking, makeSchedule, makeTrip } from './factories';

afterAll(async () => {
  await closeDb();
});

const db = () => getDb();
const uid = () => uuidv7().slice(-12);
const TODAY = todayInJakarta();
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(64),
]);
const memoryStorage = (): ObjectStorage => {
  const files = new Map<string, Buffer>();
  return {
    async put(key, data) {
      files.set(key, data);
    },
    async get(key) {
      const f = files.get(key);
      if (!f) throw new Error('tidak ada');
      return f;
    },
    async delete(key) {
      files.delete(key);
    },
  };
};
const errCode = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e, 'seharusnya ditolak').toBeInstanceOf(BookingError);
  return (e as BookingError).code;
};

async function admin() {
  const [u] = await db()
    .insert(users)
    .values({
      email: `bal-${uid()}@uji.example`,
      name: 'Admin Uji',
      role: 'admin_ops',
      status: 'active',
    })
    .returning();
  return u!;
}

/** Booking Open Trip: tanggal berangkat relatif terhadap hari ini; status dan tagihan diatur per kasus. */
async function openBooking(opts: {
  departIn: number;
  nights?: number;
  status?: 'pending_payment' | 'confirmed';
  total?: number;
  dp?: number;
  balance?: 'due' | 'overdue' | 'paid' | null;
  due?: string | null;
  dpPayment?: 'needs_verification' | 'paid' | 'none';
}) {
  const trip = await makeTrip();
  const depart = addDaysIso(TODAY, opts.departIn);
  const schedule = await makeSchedule(trip.id, {
    departureDate: depart,
    returnDate: addDaysIso(depart, opts.nights ?? 1),
    capacity: 10,
  });
  const token = `tok-${uid()}-${uid()}`;
  const total = opts.total ?? 2_000_000;
  const dp = opts.dp ?? 600_000;
  const booking = await makeBooking(schedule.id, {
    status: opts.status ?? 'confirmed',
    totalAmount: total,
    dpAmount: dp,
    accessTokenHash: hashToken(token),
    contactEmail: `bal-${uid()}@uji.example`,
    holdExpiresAt: new Date(Date.now() + 3_600_000),
    balanceStatus: opts.balance === undefined ? 'due' : opts.balance,
    balanceDueDate: opts.due === undefined ? null : opts.due,
    adults: 2,
    seatCount: 2,
  });
  const dpState =
    opts.dpPayment ??
    ((opts.status ?? 'confirmed') === 'confirmed' ? 'paid' : 'needs_verification');
  let dpPay: typeof payments.$inferSelect | undefined;
  if (dpState !== 'none') {
    [dpPay] = await db()
      .insert(payments)
      .values({
        bookingId: booking.id,
        kind: 'dp',
        provider: 'manual',
        amount: dp,
        status: dpState,
      })
      .returning();
  }
  return { booking, token, schedule, dpPay };
}

const mailFor = (email: string, template: string) =>
  db()
    .select()
    .from(outbox)
    .where(and(eq(outbox.toAddress, email), eq(outbox.template, template)));
const reload = async (id: string) =>
  (await db().select().from(bookings).where(eq(bookings.id, id)))[0]!;

describe('computeBalanceDueDate', () => {
  it('tanggal berangkat dikurangi hari, minimal besok, maksimal hari berangkat', () => {
    expect(
      computeBalanceDueDate({ departure: '2027-01-20', dueDays: 7, today: '2026-12-01' }),
    ).toBe('2027-01-13');
    // Batas sudah lewat saat DP disetujui: pelanggan diberi paling sedikit satu hari.
    expect(
      computeBalanceDueDate({ departure: '2026-12-05', dueDays: 7, today: '2026-12-01' }),
    ).toBe('2026-12-02');
    // Berangkat besok: tidak melewati hari berangkat.
    expect(
      computeBalanceDueDate({ departure: '2026-12-02', dueDays: 7, today: '2026-12-02' }),
    ).toBe('2026-12-02');
    expect(
      computeBalanceDueDate({ departure: '2026-12-10', dueDays: 0, today: '2026-12-01' }),
    ).toBe('2026-12-10');
    expect(computeBalanceDueDate({ departure: null, dueDays: 7, today: '2026-12-01' })).toBeNull();
  });
});

describe('DP disetujui: batas pelunasan', () => {
  it('Open Trip: status due, batas dari jadwal dan Pengaturan, email memuat sisa dan batas', async () => {
    const a = await admin();
    const { booking, dpPay } = await openBooking({
      departIn: 40,
      status: 'pending_payment',
      balance: null,
    });
    const r = await approvePayment(db(), { paymentId: dpPay!.id, actorId: a.id });
    expect(r.status).toBe('confirmed');
    const b = await reload(booking.id);
    expect(b.balanceStatus).toBe('due');
    expect(b.balanceDueDate).toBe(addDaysIso(addDaysIso(TODAY, 40), -7)); // bawaan 7 hari
    const [mail] = await mailFor(booking.contactEmail, 'booking_confirmed');
    expect(mail!.payload).toMatchObject({
      sisa: expect.stringContaining('1.400.000'),
      jatuh_tempo: b.balanceDueDate,
    });
  });

  it('mengikuti Pengaturan (balance_due_days) dan tidak melewati hari berangkat', async () => {
    const a = await admin();
    await db()
      .insert(settings)
      .values({ key: 'balance_due_days', value: 14 })
      .onConflictDoUpdate({ target: settings.key, set: { value: 14 } });
    try {
      const x = await openBooking({ departIn: 40, status: 'pending_payment', balance: null });
      await approvePayment(db(), { paymentId: x.dpPay!.id, actorId: a.id });
      expect((await reload(x.booking.id)).balanceDueDate).toBe(
        addDaysIso(addDaysIso(TODAY, 40), -14),
      );
      const soon = await openBooking({ departIn: 1, status: 'pending_payment', balance: null });
      await approvePayment(db(), { paymentId: soon.dpPay!.id, actorId: a.id });
      expect((await reload(soon.booking.id)).balanceDueDate).toBe(addDaysIso(TODAY, 1));
    } finally {
      await db().delete(settings).where(eq(settings.key, 'balance_due_days'));
    }
  });

  it('DP yang melunasi seluruhnya: tanpa sisa tagihan dan tanpa batas; Private Trip tanpa tanggal: due tanpa batas', async () => {
    const a = await admin();
    const full = await openBooking({
      departIn: 30,
      status: 'pending_payment',
      balance: null,
      total: 1_000_000,
      dp: 1_000_000,
    });
    await approvePayment(db(), { paymentId: full.dpPay!.id, actorId: a.id });
    const f = await reload(full.booking.id);
    expect([f.balanceStatus, f.balanceDueDate]).toEqual([null, null]);

    const priv = await makeBooking(null, {
      type: 'private',
      status: 'pending_payment',
      totalAmount: 5_000_000,
      dpAmount: 1_500_000,
      holdExpiresAt: new Date(Date.now() + 3_600_000),
    });
    const [pay] = await db()
      .insert(payments)
      .values({
        bookingId: priv.id,
        kind: 'dp',
        provider: 'manual',
        amount: 1_500_000,
        status: 'needs_verification',
      })
      .returning();
    await approvePayment(db(), { paymentId: pay!.id, actorId: a.id });
    const p = await reload(priv.id);
    expect([p.balanceStatus, p.balanceDueDate]).toEqual(['due', null]);
  });
});

describe('unggah bukti pelunasan', () => {
  const upload = (
    x: { booking: { code: string }; token: string },
    over: Partial<{ token: string; data: Buffer; mime: string }> = {},
  ) =>
    submitBalanceProof(db(), memoryStorage(), {
      code: x.booking.code,
      token: over.token ?? x.token,
      data: over.data ?? PNG,
      mime: over.mime ?? 'image/png',
    });

  it('membuat tagihan pelunasan senilai sisa (dihitung server) dan masuk antrean verifikasi', async () => {
    const x = await openBooking({ departIn: 20, due: addDaysIso(TODAY, 13) });
    const r = await upload(x);
    expect(r.payment).toMatchObject({
      kind: 'balance',
      status: 'needs_verification',
      amount: 1_400_000,
      method: 'bank_transfer',
    });
    const [file] = await db().select().from(media).where(eq(media.id, r.mediaId));
    expect(file!.storageKey).toMatch(new RegExp(`^proofs/${x.booking.code}/`));
    const view = await findBookingByAccess(db(), x.booking.code, x.token);
    expect(view).toMatchObject({
      paidAmount: 600_000,
      restAmount: 1_400_000,
      balanceDueDate: addDaysIso(TODAY, 13),
    });
    expect(view!.balancePayment).toMatchObject({
      status: 'needs_verification',
      amount: 1_400_000,
      hasProof: true,
    });
    const [a] = await db()
      .select()
      .from(auditLogs)
      .where(
        and(eq(auditLogs.entityId, r.payment.id), eq(auditLogs.action, 'payment.proof_submitted')),
      );
    expect(a).toBeTruthy();
  });

  it('unggah ulang mengganti bukti pada tagihan yang sama (tidak membuat tagihan kedua)', async () => {
    const x = await openBooking({ departIn: 20 });
    const first = await upload(x);
    const second = await upload(x);
    expect(second.payment.id).toBe(first.payment.id);
    const rows = await db()
      .select()
      .from(payments)
      .where(and(eq(payments.bookingId, x.booking.id), eq(payments.kind, 'balance')));
    expect(rows).toHaveLength(1);
    expect(second.mediaId).not.toBe(first.mediaId);
  });

  it('dua unggahan serentak: tetap satu tagihan pelunasan', async () => {
    const x = await openBooking({ departIn: 20 });
    await Promise.all([upload(x), upload(x)]);
    const rows = await db()
      .select()
      .from(payments)
      .where(and(eq(payments.bookingId, x.booking.id), eq(payments.kind, 'balance')));
    expect(rows).toHaveLength(1);
  });

  it('ditolak: token salah, booking belum Confirmed, tanpa sisa tagihan, berkas tidak sah', async () => {
    const x = await openBooking({ departIn: 20 });
    expect(await errCode(upload(x, { token: 'salah' }))).toBe('booking_not_found');
    expect(await errCode(upload(x, { mime: 'text/html' }))).toBe('proof_invalid');
    expect(await errCode(upload(x, { data: Buffer.from('bukan gambar'), mime: 'image/png' }))).toBe(
      'proof_invalid',
    );

    const pending = await openBooking({ departIn: 20, status: 'pending_payment', balance: null });
    expect(await errCode(upload(pending))).toBe('invalid_state');
    const paid = await openBooking({ departIn: 20, balance: 'paid' });
    expect(await errCode(upload(paid))).toBe('invalid_state');
    const none = await openBooking({ departIn: 20, balance: null });
    expect(await errCode(upload(none))).toBe('invalid_state');
  });

  it('bukti DP tidak bisa dipakai untuk pelunasan: submitProof tetap hanya untuk booking Pending Payment', async () => {
    const x = await openBooking({ departIn: 20 });
    expect(
      await errCode(
        submitProof(db(), memoryStorage(), {
          code: x.booking.code,
          token: x.token,
          data: PNG,
          mime: 'image/png',
        }),
      ),
    ).toBe('invalid_state');
  });
});

describe('verifikasi pelunasan oleh admin', () => {
  async function awaitingBalance() {
    const x = await openBooking({ departIn: 20, due: addDaysIso(TODAY, 13) });
    const r = await submitBalanceProof(db(), memoryStorage(), {
      code: x.booking.code,
      token: x.token,
      data: PNG,
      mime: 'image/png',
    });
    return { ...x, payment: r.payment };
  }

  it('setuju: pembayaran paid, balance paid, booking tetap Confirmed, email lunas; tidak bisa disetujui dua kali', async () => {
    const a = await admin();
    const x = await awaitingBalance();
    const r = await approvePayment(db(), { paymentId: x.payment.id, actorId: a.id });
    expect(r.status).toBe('confirmed');
    const b = await reload(x.booking.id);
    expect([b.status, b.balanceStatus]).toEqual(['confirmed', 'paid']);
    const [p] = await db().select().from(payments).where(eq(payments.id, x.payment.id));
    expect(p).toMatchObject({ status: 'paid', verifiedBy: a.id });
    const [mail] = await mailFor(x.booking.contactEmail, 'balance_paid');
    expect(mail!.payload).toMatchObject({
      kode_booking: x.booking.code,
      jumlah: expect.stringContaining('1.400.000'),
    });
    expect(await errCode(approvePayment(db(), { paymentId: x.payment.id, actorId: a.id }))).toBe(
      'invalid_state',
    );
    const view = await findBookingByAccess(db(), x.booking.code, x.token);
    expect(view).toMatchObject({ restAmount: 0, paidAmount: 2_000_000, balanceStatus: 'paid' });
  });

  it('tolak: booking tetap Confirmed dan masih punya sisa; pelanggan bisa mengunggah bukti baru (tagihan baru)', async () => {
    const a = await admin();
    const x = await awaitingBalance();
    await rejectPayment(db(), {
      paymentId: x.payment.id,
      actorId: a.id,
      reason: 'Nominal tidak sesuai',
    });
    const b = await reload(x.booking.id);
    expect([b.status, b.balanceStatus]).toEqual(['confirmed', 'due']);
    const [mail] = await mailFor(x.booking.contactEmail, 'payment_rejected');
    expect(mail!.payload).toMatchObject({ tahap: 'pelunasan', alasan: 'Nominal tidak sesuai' });

    const again = await submitBalanceProof(db(), memoryStorage(), {
      code: x.booking.code,
      token: x.token,
      data: PNG,
      mime: 'image/png',
    });
    expect(again.payment.id).not.toBe(x.payment.id);
    const all = await db()
      .select()
      .from(payments)
      .where(and(eq(payments.bookingId, x.booking.id), eq(payments.kind, 'balance')));
    expect(all.map((p) => p.status).sort()).toEqual(['needs_verification', 'rejected']);
  });

  it('menyetujui bukti pelunasan untuk booking yang sudah tidak punya sisa tagihan ditolak', async () => {
    const a = await admin();
    const x = await awaitingBalance();
    await db().update(bookings).set({ balanceStatus: 'paid' }).where(eq(bookings.id, x.booking.id));
    expect(await errCode(approvePayment(db(), { paymentId: x.payment.id, actorId: a.id }))).toBe(
      'invalid_state',
    );
  });
});

describe('penyapu pelunasan', () => {
  const NOW = new Date();

  it('menandai lewat jatuh tempo sekali (audit dan email), tidak menyentuh yang belum lewat atau tanpa batas', async () => {
    const late = await openBooking({ departIn: 5, due: addDaysIso(TODAY, -1) });
    const today = await openBooking({ departIn: 5, due: TODAY });
    const noDate = await openBooking({ departIn: 5, due: null });
    const r1 = await sweepBalances(db(), NOW);
    expect(r1.overdue).toBeGreaterThanOrEqual(1);
    expect((await reload(late.booking.id)).balanceStatus).toBe('overdue');
    expect((await reload(today.booking.id)).balanceStatus).toBe('due'); // jatuh tempo hari ini belum lewat
    expect((await reload(noDate.booking.id)).balanceStatus).toBe('due');
    const [mail] = await mailFor(late.booking.contactEmail, 'balance_overdue');
    expect(mail!.payload).toMatchObject({ kode_booking: late.booking.code });
    const [a] = await db()
      .select()
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.entityId, late.booking.id),
          eq(auditLogs.action, 'booking.balance_overdue'),
        ),
      );
    expect(a!.actorId).toBeNull();
    await sweepBalances(db(), NOW);
    expect(await mailFor(late.booking.contactEmail, 'balance_overdue')).toHaveLength(1);
  });

  it('bukti pelunasan yang menunggu verifikasi: tidak ditandai lewat tempo dan tidak diingatkan', async () => {
    const late = await openBooking({ departIn: 5, due: addDaysIso(TODAY, -1) });
    const near = await openBooking({ departIn: 12, due: addDaysIso(TODAY, 2) });
    for (const b of [late, near]) {
      await db().insert(payments).values({
        bookingId: b.booking.id,
        kind: 'balance',
        provider: 'manual',
        amount: 1_400_000,
        status: 'needs_verification',
      });
    }
    await sweepBalances(db(), NOW);
    expect((await reload(late.booking.id)).balanceStatus).toBe('due');
    expect(await mailFor(late.booking.contactEmail, 'balance_overdue')).toHaveLength(0);
    expect(await mailFor(near.booking.contactEmail, 'balance_reminder')).toHaveLength(0);
  });

  it('pengingat dikirim sekali saat batas tinggal 3 hari; tidak untuk yang jauh atau yang sudah lewat', async () => {
    const near = await openBooking({ departIn: 12, due: addDaysIso(TODAY, 2) });
    const edge = await openBooking({ departIn: 12, due: addDaysIso(TODAY, 3) });
    const far = await openBooking({ departIn: 30, due: addDaysIso(TODAY, 10) });
    await sweepBalances(db(), NOW);
    expect(await mailFor(near.booking.contactEmail, 'balance_reminder')).toHaveLength(1);
    expect(await mailFor(edge.booking.contactEmail, 'balance_reminder')).toHaveLength(1);
    expect(await mailFor(far.booking.contactEmail, 'balance_reminder')).toHaveLength(0);
    expect((await reload(near.booking.id)).balanceRemindedAt).not.toBeNull();
    await sweepBalances(db(), NOW);
    expect(await mailFor(near.booking.contactEmail, 'balance_reminder')).toHaveLength(1);
    const [mail] = await mailFor(near.booking.contactEmail, 'balance_reminder');
    expect(mail!.payload).toMatchObject({
      sisa: expect.stringContaining('1.400.000'),
      jatuh_tempo: addDaysIso(TODAY, 2),
    });
  });

  it('Selesai hanya setelah perjalanan berakhir dan tanpa sisa tagihan', async () => {
    const paidDone = await openBooking({ departIn: -10, nights: 1, balance: 'paid' });
    const noBalance = await openBooking({ departIn: -10, nights: 1, balance: null, dp: 2_000_000 });
    const owing = await openBooking({
      departIn: -10,
      nights: 1,
      balance: 'overdue',
      due: addDaysIso(TODAY, -12),
    });
    const ongoing = await openBooking({ departIn: -1, nights: 3, balance: 'paid' });
    const future = await openBooking({ departIn: 10, balance: 'paid' });
    const r = await sweepBalances(db(), NOW);
    expect(r.completed).toBeGreaterThanOrEqual(2);
    expect((await reload(paidDone.booking.id)).status).toBe('completed');
    expect((await reload(noBalance.booking.id)).status).toBe('completed');
    expect((await reload(owing.booking.id)).status).toBe('confirmed');
    expect((await reload(ongoing.booking.id)).status).toBe('confirmed');
    expect((await reload(future.booking.id)).status).toBe('confirmed');
    const [a] = await db()
      .select()
      .from(auditLogs)
      .where(
        and(eq(auditLogs.entityId, paidDone.booking.id), eq(auditLogs.action, 'booking.completed')),
      );
    expect(a!.diff).toMatchObject({ after: { status: 'completed' } });
  });

  it('dua penyapu serentak tidak menggandakan email', async () => {
    const x = await openBooking({ departIn: 8, due: addDaysIso(TODAY, 1) });
    await Promise.all([sweepBalances(db(), NOW), sweepBalances(db(), NOW)]);
    expect(await mailFor(x.booking.contactEmail, 'balance_reminder')).toHaveLength(1);
  });

  it('pembayaran yang sedang menunggu tidak membuat booking lewat tempo menjadi lunas; setelah disetujui menjadi Selesai bila perjalanan sudah berakhir', async () => {
    const a = await admin();
    const x = await openBooking({
      departIn: -4,
      nights: 1,
      balance: 'overdue',
      due: addDaysIso(TODAY, -6),
    });
    const up = await submitBalanceProof(db(), memoryStorage(), {
      code: x.booking.code,
      token: x.token,
      data: PNG,
      mime: 'image/png',
    });
    await sweepBalances(db(), NOW);
    expect((await reload(x.booking.id)).status).toBe('confirmed');
    await approvePayment(db(), { paymentId: up.payment.id, actorId: a.id });
    expect((await reload(x.booking.id)).balanceStatus).toBe('paid');
    await sweepBalances(db(), NOW);
    expect((await reload(x.booking.id)).status).toBe('completed');
  });
});

describe('pembatalan otomatis lewat tempo dan perpanjangan batas', () => {
  const NOW = new Date();
  const holdSeats = (scheduleId: string) =>
    db().update(tripSchedules).set({ seatsTaken: 2 }).where(eq(tripSchedules.id, scheduleId));

  it('dibatalkan setelah masa tenggang dengan refund menurut kebijakan; yang masih dalam tenggang, punya bukti menunggu, atau sudah diperpanjang tidak', async () => {
    const grace = OVERDUE_CANCEL_GRACE_DAYS;
    const late = await openBooking({
      departIn: 4,
      balance: 'overdue',
      due: addDaysIso(TODAY, -(grace + 1)),
    });
    await holdSeats(late.schedule.id);
    const inGrace = await openBooking({
      departIn: 4,
      balance: 'overdue',
      due: addDaysIso(TODAY, -grace),
    });
    const waiting = await openBooking({
      departIn: 4,
      balance: 'overdue',
      due: addDaysIso(TODAY, -(grace + 1)),
    });
    await db().insert(payments).values({
      bookingId: waiting.booking.id,
      kind: 'balance',
      provider: 'manual',
      amount: 1_400_000,
      status: 'needs_verification',
    });
    const quote = (await cancellationQuoteById(db(), late.booking.id, NOW))!;

    expect(await sweepOverdueCancellations(db(), NOW)).toBeGreaterThanOrEqual(1);
    const b = await reload(late.booking.id);
    expect(b).toMatchObject({ status: 'cancelled', balanceStatus: null, balanceDueDate: null });
    expect(
      (await db().select().from(tripSchedules).where(eq(tripSchedules.id, late.schedule.id)))[0]!
        .seatsTaken,
    ).toBe(0);
    const rf = await db()
      .select({ amount: refunds.amount, status: refunds.status })
      .from(refunds)
      .innerJoin(payments, eq(payments.id, refunds.paymentId))
      .where(eq(payments.bookingId, late.booking.id));
    expect(rf.reduce((s, r) => s + r.amount, 0)).toBe(quote.suggested);
    expect(rf.every((r) => r.status === 'pending_approval')).toBe(true);
    const [log] = await db()
      .select()
      .from(auditLogs)
      .where(
        and(eq(auditLogs.entityId, late.booking.id), eq(auditLogs.action, 'booking.cancelled')),
      );
    expect(log!.actorId).toBeNull();
    expect((log!.diff as { after: { mode: string } }).after.mode).toBe('overdue');
    const [mail] = await mailFor(late.booking.contactEmail, 'booking_cancelled');
    expect(String((mail!.payload as { alasan?: string }).alasan)).toContain(
      'Pelunasan belum diterima',
    );

    expect((await reload(inGrace.booking.id)).status).toBe('confirmed');
    expect((await reload(waiting.booking.id)).status).toBe('confirmed');
  });

  it('email lewat tempo menyebut tanggal pembatalan otomatis', async () => {
    const x = await openBooking({ departIn: 6, due: addDaysIso(TODAY, -1) });
    await sweepBalances(db(), NOW);
    const [mail] = await mailFor(x.booking.contactEmail, 'balance_overdue');
    expect(mail!.payload).toMatchObject({
      batal_otomatis: addDaysIso(TODAY, OVERDUE_CANCEL_GRACE_DAYS),
    });
  });

  it('staf memperpanjang batas: status kembali due, pengingat diulang, audit dan email; lalu tidak dibatalkan otomatis', async () => {
    const a = await admin();
    const x = await openBooking({
      departIn: 10,
      balance: 'overdue',
      due: addDaysIso(TODAY, -(OVERDUE_CANCEL_GRACE_DAYS + 1)),
    });
    await db()
      .update(bookings)
      .set({ balanceRemindedAt: new Date() })
      .where(eq(bookings.id, x.booking.id));
    const newDue = addDaysIso(TODAY, 3);
    await extendBalanceDue(db(), {
      bookingId: x.booking.id,
      actorId: a.id,
      dueDate: newDue,
      reason: 'Pelanggan minta waktu',
    });
    const b = await reload(x.booking.id);
    expect(b).toMatchObject({
      balanceStatus: 'due',
      balanceDueDate: newDue,
      balanceRemindedAt: null,
    });
    const [mail] = await mailFor(x.booking.contactEmail, 'balance_extended');
    expect(mail!.payload).toMatchObject({ jatuh_tempo: newDue, sisa: 'Rp 1.400.000' });
    const [log] = await db()
      .select()
      .from(auditLogs)
      .where(
        and(eq(auditLogs.entityId, x.booking.id), eq(auditLogs.action, 'booking.balance_extended')),
      );
    expect(log!.actorId).toBe(a.id);
    await sweepOverdueCancellations(db(), NOW);
    expect((await reload(x.booking.id)).status).toBe('confirmed');
  });

  it('perpanjangan ditolak: tanggal tidak sah, tidak sesudah hari ini, melewati hari berangkat, alasan pendek, booking lunas', async () => {
    const a = await admin();
    const x = await openBooking({ departIn: 10, due: addDaysIso(TODAY, 2) });
    const ext = (dueDate: string, reason = 'Alasan cukup', bookingId = x.booking.id) =>
      extendBalanceDue(db(), { bookingId, actorId: a.id, dueDate, reason });
    expect(await errCode(ext('besok'))).toBe('due_invalid');
    expect(await errCode(ext(TODAY))).toBe('due_invalid');
    expect(await errCode(ext(addDaysIso(TODAY, 2)))).toBe('due_invalid'); // sama dengan batas lama
    expect(await errCode(ext(addDaysIso(TODAY, 11)))).toBe('due_invalid');
    expect(await errCode(ext(addDaysIso(TODAY, 5), 'ok'))).toBe('reason_required');
    const paid = await openBooking({ departIn: 10, balance: 'paid' });
    expect(await errCode(ext(addDaysIso(TODAY, 5), 'Alasan cukup', paid.booking.id))).toBe(
      'invalid_state',
    );
    expect((await reload(x.booking.id)).balanceDueDate).toBe(addDaysIso(TODAY, 2));
  });
});
