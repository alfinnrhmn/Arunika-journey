import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import {
  auditLogs,
  bookingParticipants,
  cancellationPolicies,
  bookings,
  outbox,
  payments,
  proposals,
  quoteRequests,
  settings,
  users,
} from '../../src/server/db/schema';
import {
  addDaysIso,
  approveProposal,
  convertToBooking,
  findBookingForRequest,
  findProposalByAccess,
  findRequestForLookup,
  isQuoteError,
  issueBookingAccessForRequest,
  jakartaToday,
  parseRequestInput,
  resendPaymentLink,
  saveProposalDraft,
  sendProposal,
  startWork,
  submitQuoteRequest,
} from '../../src/features/quotes';
import {
  approvePayment,
  expireHolds,
  findBookingByAccess,
  findBookingForLookup,
  loadParticipantRows,
  savePrivateParticipants,
  rejectPayment,
  submitProof,
} from '../../src/features/booking';
import { getPaymentReview, listPayments } from '../../src/features/payments';
import {
  PRIVATE_DP_DEADLINE_HOURS,
  PRIVATE_DP_RETRY_HOURS,
} from '../../src/features/booking/private-policy';
import { dpFor } from '../../src/features/pricing/pricing';
import type { ObjectStorage } from '../../src/server/storage';

afterAll(async () => {
  await closeDb();
});

const db = () => getDb();
const uid = () => uuidv7().slice(-12);
const HOUR = 3_600_000;
const later = (days = 90) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

// Pengaturan global yang diubah tes ini harus dikembalikan (tes integrasi berbagi satu database).
const DP_KEY = 'dp_percent';
async function setDp(percent: number | null) {
  if (percent === null) await db().delete(settings).where(eq(settings.key, DP_KEY));
  else {
    await db()
      .insert(settings)
      .values({ key: DP_KEY, value: percent })
      .onConflictDoUpdate({ target: settings.key, set: { value: percent } });
  }
}
const originalDp = (await db().select().from(settings).where(eq(settings.key, DP_KEY)))[0];
afterEach(async () => {
  if (originalDp) {
    await db()
      .insert(settings)
      .values(originalDp)
      .onConflictDoUpdate({ target: settings.key, set: { value: originalDp.value } });
  } else await setDp(null);
});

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
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(64),
]);

async function makeStaff() {
  const [u] = await db()
    .insert(users)
    .values({
      email: `cv-${uid()}@uji.example`,
      name: 'Staf Konversi',
      role: 'admin_ops',
      status: 'active',
    })
    .returning();
  return u!;
}

/** Permintaan dengan proposal yang sudah DISETUJUI pelanggan (siap dikonversi). */
async function approved(over: { start?: string; days?: string } = {}) {
  const staff = await makeStaff();
  const email = `cv-cust-${uid()}@example.com`;
  const saved = await submitQuoteRequest(
    db(),
    parseRequestInput({
      tujuan: ['Yogyakarta'],
      tanggal: over.start ?? later(),
      durasi: over.days ?? '3',
      dewasa: 2,
      anak: 1,
      nama: 'Pelanggan Konversi',
      email,
      email2: email,
      telepon: '812 3456 7890',
    }),
  );
  await startWork(db(), { id: saved.id, actorId: staff.id, role: 'admin_ops' });
  await saveProposalDraft(db(), {
    requestId: saved.id,
    actorId: staff.id,
    raw: {
      title: 'Proposal perjalanan Yogyakarta untuk',
      titleEm: 'keluarga Anda',
      itinerary: [{ title: 'Hari 1', items: [{ time: '08.00', title: 'Jemput', detail: '' }] }],
      included: ['Kendaraan'],
      priceLines: [
        { label: 'Akomodasi', amount: 9_000_000 },
        { label: 'Transportasi', amount: 5_500_000 },
      ],
      priceTotal: 14_500_000,
      validUntil: addDaysIso(jakartaToday(), 14),
    },
  });
  const sent = await sendProposal(db(), { requestId: saved.id, actorId: staff.id });
  await approveProposal(db(), { code: sent.code, token: sent.token, ip: '203.0.113.50' });
  return { ...saved, email, staff, code: sent.code, proposalToken: sent.token };
}

const codeOf = (e: unknown) => (isQuoteError(e) ? e.code : 'bukan-QuoteError');
const fail = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e,
  );
const request = async (id: string) =>
  (await db().select().from(quoteRequests).where(eq(quoteRequests.id, id)))[0]!;
const booking = async (id: string) =>
  (await db().select().from(bookings).where(eq(bookings.id, id)))[0]!;
const paymentsOf = (bookingId: string) =>
  db().select().from(payments).where(eq(payments.bookingId, bookingId));
const actions = async (entityId: string) =>
  (await db().select().from(auditLogs).where(eq(auditLogs.entityId, entityId))).map(
    (a) => a.action,
  );

describe('convertToBooking', () => {
  it('membuat booking Private Trip menunggu DP, snapshot harga dan DP, tanpa jadwal dan kursi', async () => {
    const x = await approved();
    const before = Date.now();
    const res = await convertToBooking(db(), { requestId: x.id, actorId: x.staff.id });
    expect(res.code).toMatch(/^ARJ-\d{4}-\d{4}$/);

    const b = await booking(res.bookingId);
    const dp = dpFor(14_500_000, b.dpPercent);
    expect(b).toMatchObject({
      type: 'private',
      scheduleId: null,
      status: 'pending_payment',
      source: 'manual',
      contactName: 'Pelanggan Konversi',
      contactEmail: x.email,
      contactPhone: '081234567890',
      adults: 2,
      children: 1,
      seatCount: 3,
      totalAmount: 14_500_000,
      dpAmount: dp,
      balanceStatus: null,
    });
    expect(b.proposalId).toBeTruthy();
    expect(b.accessTokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(b.accessTokenHash).not.toContain(res.token);
    expect(b.priceLines).toEqual([
      { label: 'Akomodasi', qty: 1, unitPrice: 9_000_000, amount: 9_000_000 },
      { label: 'Transportasi', qty: 1, unitPrice: 5_500_000, amount: 5_500_000 },
    ]);
    const expected = before + PRIVATE_DP_DEADLINE_HOURS * HOUR;
    expect(Math.abs(b.holdExpiresAt!.getTime() - expected)).toBeLessThan(60_000);

    const pays = await paymentsOf(b.id);
    expect(pays).toHaveLength(1);
    expect(pays[0]).toMatchObject({
      kind: 'dp',
      provider: 'manual',
      status: 'pending',
      amount: dp,
    });
    expect(
      await db().select().from(bookingParticipants).where(eq(bookingParticipants.bookingId, b.id)),
    ).toHaveLength(0);
    expect((await request(x.id)).status).toBe('converted');
  });

  it('legal dan kebijakan batal yang disalin ke booking adalah yang berlaku saat pelanggan MENYETUJUI', async () => {
    const [a] = await db()
      .insert(cancellationPolicies)
      .values({
        name: 'Uji A',
        tiers: [{ fromDays: 0, toDays: null, refundPercent: 50 }],
        version: 900,
      })
      .returning();
    let bookingId: string | null = null;
    let b2Id: string | null = null;
    try {
      const x = await approved();
      // Kebijakan yang lebih baru terbit SESUDAH persetujuan pelanggan: tidak boleh ikut.
      const [b2] = await db()
        .insert(cancellationPolicies)
        .values({
          name: 'Uji B',
          tiers: [{ fromDays: 0, toDays: null, refundPercent: 0 }],
          version: 901,
        })
        .returning();
      b2Id = b2!.id;
      const res = await convertToBooking(db(), { requestId: x.id, actorId: x.staff.id });
      bookingId = res.bookingId;
      const b = await booking(res.bookingId);
      expect(b.cancellationPolicyId).toBe(a!.id);
      expect(b.legalAcceptance).toMatchObject({
        terms: expect.any(Number),
        privacy: expect.any(Number),
        refund: expect.any(Number),
      });
      const [p] = await db().select().from(proposals).where(eq(proposals.quoteRequestId, x.id));
      expect(b.legalAcceptance!.acceptedAt).toBe(p!.approvedAt!.toISOString());
    } finally {
      if (bookingId) {
        await db().delete(payments).where(eq(payments.bookingId, bookingId));
        await db().delete(bookings).where(eq(bookings.id, bookingId));
      }
      await db()
        .delete(cancellationPolicies)
        .where(inArray(cancellationPolicies.id, [a!.id, ...(b2Id ? [b2Id] : [])]));
    }
  });

  it('proposal yang disetujui sebelum snapshot ada: memakai versi legal sekarang, tanpa menggagalkan konversi', async () => {
    const x = await approved();
    const [p] = await db().select().from(proposals).where(eq(proposals.quoteRequestId, x.id));
    const rest = { ...(p!.content as Record<string, unknown>) };
    delete rest.acceptance;
    await db().update(proposals).set({ content: rest }).where(eq(proposals.id, p!.id));
    const res = await convertToBooking(db(), { requestId: x.id, actorId: x.staff.id });
    const b = await booking(res.bookingId);
    expect(b.legalAcceptance).toMatchObject({
      terms: expect.any(Number),
      acceptedAt: p!.approvedAt!.toISOString(),
    });
  });

  it('tanpa rincian harga: satu baris dengan judul dari tujuan', async () => {
    const x = await approved();
    await db().update(proposals).set({ content: {} }).where(eq(proposals.quoteRequestId, x.id));
    const res = await convertToBooking(db(), { requestId: x.id, actorId: x.staff.id });
    expect((await booking(res.bookingId)).priceLines).toEqual([
      { label: 'Private Trip Yogyakarta', qty: 1, unitPrice: 14_500_000, amount: 14_500_000 },
    ]);
  });

  it('audit dan email: tanpa data pribadi, tautan bertoken hanya di payload email', async () => {
    const x = await approved();
    const res = await convertToBooking(db(), { requestId: x.id, actorId: x.staff.id });
    expect(await actions(res.bookingId)).toContain('booking.created_from_proposal');
    expect(await actions(x.id)).toContain('quote_request.converted');
    const audits = await db().select().from(auditLogs).where(eq(auditLogs.entityId, res.bookingId));
    const dump = JSON.stringify(audits.map((a) => a.diff));
    for (const s of [x.email, 'Pelanggan Konversi', '0812345', res.token])
      expect(dump).not.toContain(s);
    const mail = (await db().select().from(outbox).where(eq(outbox.toAddress, x.email))).find(
      (m) => m.template === 'private_booking_created',
    );
    expect((mail!.payload as { link: string }).link).toBe(`/pesanan/${res.code}?t=${res.token}`);
    expect(mail!.payload).toMatchObject({ kode_booking: res.code });
  });

  it('DP DIBEKUKAN saat proposal dikirim: perubahan Pengaturan sesudahnya tidak berpengaruh', async () => {
    await setDp(30);
    const x = await approved();
    await setDp(50);
    const view = await findProposalByAccess(db(), x.code, x.proposalToken);
    expect(view!.dp.amount).toBe(dpFor(14_500_000, 30));
    const res = await convertToBooking(db(), { requestId: x.id, actorId: x.staff.id });
    expect(await booking(res.bookingId)).toMatchObject({
      dpPercent: 30,
      dpAmount: dpFor(14_500_000, 30),
    });
  });

  it('DP bernilai nol ditolak tanpa mengubah apa pun', async () => {
    await setDp(0);
    const x = await approved();
    const e = await fail(convertToBooking(db(), { requestId: x.id, actorId: x.staff.id }));
    expect(codeOf(e)).toBe('invalid_state');
    expect((e as { detail: { reason: string } }).detail.reason).toBe('dp_zero');
    expect((await request(x.id)).status).toBe('approved');
    expect(await findBookingForRequest(db(), x.id)).toBeNull();
  });

  it('hanya dari status Disetujui; id tak dikenal request_not_found', async () => {
    const staff = await makeStaff();
    const email = `cv-x-${uid()}@example.com`;
    const pending = await submitQuoteRequest(
      db(),
      parseRequestInput({
        tanggal: later(),
        durasi: '2',
        dewasa: 1,
        anak: 0,
        nama: 'Uji Dua',
        email,
        email2: email,
      }),
    );
    expect(
      codeOf(await fail(convertToBooking(db(), { requestId: pending.id, actorId: staff.id }))),
    ).toBe('invalid_state');
    expect(
      codeOf(await fail(convertToBooking(db(), { requestId: uuidv7(), actorId: staff.id }))),
    ).toBe('request_not_found');
    expect(
      codeOf(await fail(convertToBooking(db(), { requestId: 'bukan-uuid', actorId: staff.id }))),
    ).toBe('request_not_found');
  });

  it('dua admin menekan serentak: hanya satu booking dibuat', async () => {
    const x = await approved();
    const other = await makeStaff();
    const results = await Promise.allSettled([
      convertToBooking(db(), { requestId: x.id, actorId: x.staff.id }),
      convertToBooking(db(), { requestId: x.id, actorId: other.id }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(codeOf(rejected!.reason)).toBe('invalid_state');
    const all = await db()
      .select({ id: bookings.id })
      .from(bookings)
      .innerJoin(proposals, eq(proposals.id, bookings.proposalId))
      .where(eq(proposals.quoteRequestId, x.id));
    expect(all).toHaveLength(1);
  });

  it('findBookingForRequest mengembalikan booking terbaru', async () => {
    const x = await approved();
    expect(await findBookingForRequest(db(), x.id)).toBeNull();
    const res = await convertToBooking(db(), { requestId: x.id, actorId: x.staff.id });
    expect(await findBookingForRequest(db(), x.id)).toMatchObject({
      code: res.code,
      status: 'pending_payment',
      // Tagihan DP sudah ada sejak booking dibuat (belum ada bukti), jadi staf bisa langsung menautkannya.
      dpPayment: { status: 'pending' },
    });
    expect(await findBookingForRequest(db(), 'bukan-uuid')).toBeNull();
  });
});

describe('Cek Status permintaan (RQ) setelah jadi booking', () => {
  it('memuat booking dan keadaan DP supaya pelanggan tahu langkah berikutnya, tanpa data pribadi', async () => {
    const x = await approved({ start: later(65) });
    const lookup = () => findRequestForLookup(db(), { code: x.code, email: x.email });
    // Sebelum booking dibuat: belum ada.
    expect((await lookup())!.booking ?? null).toBeNull();

    const res = await convertToBooking(db(), { requestId: x.id, actorId: x.staff.id });
    const waiting = (await lookup())!;
    expect(waiting.request.status).toBe('converted');
    expect(waiting.booking).toMatchObject({
      code: res.code,
      status: 'pending_payment',
      dpAmount: res.dpAmount,
      totalAmount: 14_500_000,
      dp: 'none',
    });
    expect(waiting.booking!.holdExpiresAt!.getTime()).toBe(res.holdExpiresAt.getTime());
    expect(JSON.stringify(waiting)).not.toContain(x.email);

    await submitProof(db(), memoryStorage(), {
      code: res.code,
      token: res.token,
      data: PNG,
      mime: 'image/png',
    });
    expect((await lookup())!.booking!.dp).toBe('verifying');

    const [pay] = await paymentsOf(res.bookingId);
    await approvePayment(db(), { paymentId: pay!.id, actorId: x.staff.id });
    expect((await lookup())!.booking).toMatchObject({ status: 'confirmed', dp: 'paid' });
  });
});

describe('tampilan booking Private Trip', () => {
  it('lewat token dan lewat Cek Status (email + empat digit): judul, tanggal dari permintaan, tanpa jadwal', async () => {
    const start = later(60);
    const x = await approved({ start, days: '3' });
    const res = await convertToBooking(db(), { requestId: x.id, actorId: x.staff.id });

    const byToken = await findBookingByAccess(db(), res.code, res.token);
    expect(byToken).toMatchObject({
      type: 'private',
      status: 'pending_payment',
      adults: 2,
      children: 1,
      totalAmount: 14_500_000,
    });
    expect(byToken!.trip).toMatchObject({
      title: 'Private Trip Yogyakarta',
      slug: '',
      meetingPoint: null,
    });
    expect(byToken!.schedule).toEqual({
      id: '',
      departureDate: start,
      returnDate: addDaysIso(start, 2),
    });
    expect(byToken!.payment).toMatchObject({ status: 'pending', hasProof: false });

    const byLookup = await findBookingForLookup(db(), {
      code: res.code,
      email: x.email.toUpperCase(),
      phoneLast4: '7890',
    });
    expect(byLookup!.code).toBe(res.code);
    expect(
      await findBookingForLookup(db(), {
        code: res.code,
        email: 'lain@example.com',
        phoneLast4: '7890',
      }),
    ).toBeNull();
    // Email saja tidak cukup lagi: empat digit WhatsApp juga wajib.
    expect(await findBookingForLookup(db(), { code: res.code, email: x.email })).toBeNull();
    expect(await findBookingByAccess(db(), res.code, 'salah')).toBeNull();
  });
});

describe('issueBookingAccessForRequest', () => {
  it('menerbitkan token booking baru dan mencabut yang lama; null bila belum jadi booking', async () => {
    const x = await approved();
    expect(await issueBookingAccessForRequest(db(), x.code)).toBeNull();
    const res = await convertToBooking(db(), { requestId: x.id, actorId: x.staff.id });
    const access = await issueBookingAccessForRequest(db(), x.code);
    expect(access).toMatchObject({ code: res.code });
    expect(access!.token).not.toBe(res.token);
    expect(await findBookingByAccess(db(), res.code, res.token)).toBeNull();
    expect(await findBookingByAccess(db(), res.code, access!.token)).not.toBeNull();
    expect(await issueBookingAccessForRequest(db(), 'bukan-kode')).toBeNull();
    expect(await issueBookingAccessForRequest(db(), 'RQ-9999-9999')).toBeNull();
  });
});

describe('pembayaran DP booking Private Trip', () => {
  async function awaitingVerification() {
    const x = await approved({ start: later(70) });
    const res = await convertToBooking(db(), { requestId: x.id, actorId: x.staff.id });
    await submitProof(db(), memoryStorage(), {
      code: res.code,
      token: res.token,
      data: PNG,
      mime: 'image/png',
    });
    const [pay] = await paymentsOf(res.bookingId);
    return { ...x, ...res, paymentId: pay!.id };
  }

  it('muncul di antrean Pembayaran (tidak tersembunyi karena tanpa jadwal), dengan judul dan tanggal permintaan', async () => {
    const x = await awaitingVerification();
    const queue = await listPayments(db(), 'verifikasi', 500);
    const row = queue.find((r) => r.id === x.paymentId);
    expect(row).toMatchObject({ code: x.code, tripTitle: 'Private Trip Yogyakarta', seatCount: 3 });
    expect(row!.departureDate).toBe((await request(x.id)).startDate);
    const review = await getPaymentReview(db(), x.paymentId);
    expect(review!.payment).toMatchObject({
      tripTitle: 'Private Trip Yogyakarta',
      departureDate: row!.departureDate,
    });
  });

  it('disetujui: booking Confirmed, sisa tagihan due, email konfirmasi berisi tujuan dan tanggal permintaan', async () => {
    const x = await awaitingVerification();
    const res = await approvePayment(db(), { paymentId: x.paymentId, actorId: x.staff.id });
    expect(res.status).toBe('confirmed');
    expect(await booking(x.bookingId)).toMatchObject({ status: 'confirmed', balanceStatus: 'due' });
    const mail = (await db().select().from(outbox).where(eq(outbox.toAddress, x.email))).find(
      (m) => m.template === 'booking_confirmed',
    );
    expect(mail!.payload).toMatchObject({
      kode_booking: x.code,
      paket: 'Private Trip Yogyakarta',
      tanggal: (await request(x.id)).startDate,
    });
    expect((await request(x.id)).status).toBe('converted');
  });

  it('ditolak: booking TETAP menunggu pembayaran dengan tagihan DP baru dan batas bayar diperpanjang; bisa mengunggah ulang', async () => {
    const x = await awaitingVerification();
    // Batas bayar hampir habis, supaya terlihat diperpanjang.
    await db()
      .update(bookings)
      .set({ holdExpiresAt: new Date(Date.now() + HOUR) })
      .where(eq(bookings.id, x.bookingId));
    const res = await rejectPayment(db(), {
      paymentId: x.paymentId,
      actorId: x.staff.id,
      reason: 'Nominal tidak sesuai tagihan',
    });
    expect(res.bookingStatus).toBe('pending_payment');

    const b = await booking(x.bookingId);
    expect(b.status).toBe('pending_payment');
    expect(b.holdExpiresAt!.getTime()).toBeGreaterThan(
      Date.now() + (PRIVATE_DP_RETRY_HOURS - 1) * HOUR,
    );
    const pays = (await paymentsOf(x.bookingId)).sort(
      (a, c) => a.createdAt.getTime() - c.createdAt.getTime(),
    );
    expect(pays.map((p) => p.status)).toEqual(['rejected', 'pending']);
    expect(pays[1]!.amount).toBe(pays[0]!.amount);
    expect((await request(x.id)).status).toBe('converted');
    // Pelanggan dan staf tetap melihat "ditolak", bukan tagihan baru yang masih kosong.
    const seen = await findRequestForLookup(db(), {
      code: (await request(x.id)).code,
      email: x.email,
    });
    expect(seen!.booking!.dp).toBe('rejected');
    expect((await findBookingForRequest(db(), x.id))!.dpPayment).toEqual({
      id: x.paymentId,
      status: 'rejected',
    });

    // Pelanggan mengunggah ulang, admin menyetujui.
    await submitProof(db(), memoryStorage(), {
      code: x.code,
      token: x.token,
      data: PNG,
      mime: 'image/png',
    });
    const latest = (await paymentsOf(x.bookingId)).find((p) => p.status === 'needs_verification')!;
    await approvePayment(db(), { paymentId: latest.id, actorId: x.staff.id });
    expect((await booking(x.bookingId)).status).toBe('confirmed');
  });

  it('penolakan tidak memperpendek batas bayar yang masih panjang', async () => {
    const x = await awaitingVerification();
    const far = new Date(Date.now() + 200 * HOUR);
    await db().update(bookings).set({ holdExpiresAt: far }).where(eq(bookings.id, x.bookingId));
    await rejectPayment(db(), {
      paymentId: x.paymentId,
      actorId: x.staff.id,
      reason: 'Buram, tidak terbaca',
    });
    expect((await booking(x.bookingId)).holdExpiresAt!.getTime()).toBe(far.getTime());
  });
});

describe('kedaluwarsa booking Private Trip', () => {
  it('batas bayar lewat: booking Expired, tagihan Expired, permintaan kembali Disetujui, bisa dikonversi lagi', async () => {
    const x = await approved();
    const first = await convertToBooking(db(), { requestId: x.id, actorId: x.staff.id });
    await db()
      .update(bookings)
      .set({ holdExpiresAt: new Date(Date.now() - HOUR) })
      .where(eq(bookings.id, first.bookingId));
    const out = await expireHolds(db());
    expect(out.expired).toBeGreaterThanOrEqual(1);

    expect((await booking(first.bookingId)).status).toBe('expired');
    expect((await paymentsOf(first.bookingId)).map((p) => p.status)).toEqual(['expired']);
    expect((await request(x.id)).status).toBe('approved');
    expect(await actions(x.id)).toContain('quote_request.reopened');

    // Admin membuat booking baru dari proposal yang sama: kode baru, yang lama tetap Expired.
    const second = await convertToBooking(db(), { requestId: x.id, actorId: x.staff.id });
    expect(second.code).not.toBe(first.code);
    expect((await request(x.id)).status).toBe('converted');
    expect((await booking(first.bookingId)).status).toBe('expired');
    expect((await findBookingForRequest(db(), x.id))!.code).toBe(second.code);
  });

  it('booking Private Trip yang bukti bayarnya sedang diverifikasi tidak dikedaluwarsakan', async () => {
    const x = await approved();
    const res = await convertToBooking(db(), { requestId: x.id, actorId: x.staff.id });
    await submitProof(db(), memoryStorage(), {
      code: res.code,
      token: res.token,
      data: PNG,
      mime: 'image/png',
    });
    await db()
      .update(bookings)
      .set({ holdExpiresAt: new Date(Date.now() - HOUR) })
      .where(eq(bookings.id, res.bookingId));
    await expireHolds(db());
    expect((await booking(res.bookingId)).status).toBe('pending_payment');
    expect((await request(x.id)).status).toBe('converted');
  });

  it('kedaluwarsa booking Open Trip tidak menyentuh permintaan mana pun', async () => {
    const x = await approved();
    await convertToBooking(db(), { requestId: x.id, actorId: x.staff.id });
    const others = await db()
      .select({ id: bookings.id })
      .from(bookings)
      .where(inArray(bookings.type, ['open']));
    void others;
    await expireHolds(db());
    expect((await request(x.id)).status).toBe('converted');
  });
});

describe('daftar peserta booking Private Trip', () => {
  async function converted() {
    const x = await approved(); // 2 dewasa + 1 anak
    const res = await convertToBooking(db(), { requestId: x.id, actorId: x.staff.id });
    return { ...x, ...res };
  }
  const people = (id: string) =>
    db()
      .select()
      .from(bookingParticipants)
      .where(eq(bookingParticipants.bookingId, id))
      .orderBy(bookingParticipants.position);

  it('menyimpan; jenis ditentukan server dari urutan baris; posisi 1-based; catatan dirapikan', async () => {
    const x = await converted();
    const out = await savePrivateParticipants(db(), {
      code: x.code,
      token: x.token,
      rows: [
        { fullName: '  Sinta Dewi  ', specialNeeds: ' alergi kacang ' },
        { fullName: 'Budi Santoso', specialNeeds: '' },
        { fullName: 'Rara', specialNeeds: null },
      ],
    });
    expect(out).toEqual({ filled: 3, total: 3 });
    const rows = await people(x.bookingId);
    expect(rows.map((r) => [r.position, r.fullName, r.kind, r.specialNeeds])).toEqual([
      [1, 'Sinta Dewi', 'adult', 'alergi kacang'],
      [2, 'Budi Santoso', 'adult', null],
      [3, 'Rara', 'child', null],
    ]);
    const view = await findBookingByAccess(db(), x.code, x.token);
    expect(view!.participants.map((p) => p.fullName)).toEqual([
      'Sinta Dewi',
      'Budi Santoso',
      'Rara',
    ]);
  });

  it('boleh bertahap: baris kosong dilewati tetapi posisi tetap; simpan ulang mengganti seluruh daftar', async () => {
    const x = await converted();
    await savePrivateParticipants(db(), {
      code: x.code,
      token: x.token,
      rows: [{ fullName: 'Sinta' }, { fullName: '' }, { fullName: 'Rara' }],
    });
    let rows = await people(x.bookingId);
    expect(rows.map((r) => [r.position, r.kind])).toEqual([
      [1, 'adult'],
      [3, 'child'],
    ]);
    const map = await loadParticipantRows(db(), x.bookingId);
    expect([...map.keys()]).toEqual([0, 2]);

    await savePrivateParticipants(db(), {
      code: x.code,
      token: x.token,
      rows: [{ fullName: '' }, { fullName: 'Budi' }, { fullName: '' }],
    });
    rows = await people(x.bookingId);
    expect(rows.map((r) => [r.position, r.fullName])).toEqual([[2, 'Budi']]);
  });

  it('data salah ditolak seluruhnya dan daftar lama utuh', async () => {
    const x = await converted();
    await savePrivateParticipants(db(), {
      code: x.code,
      token: x.token,
      rows: [{ fullName: 'Sinta' }, { fullName: 'Budi' }, { fullName: 'Rara' }],
    });
    const bad = await fail(
      savePrivateParticipants(db(), {
        code: x.code,
        token: x.token,
        rows: [
          { fullName: 'Ganti' },
          { fullName: 'B' },
          { fullName: '', specialNeeds: 'catatan tanpa pemilik' },
        ],
      }),
    );
    expect((bad as { code: string }).code).toBe('draft_incomplete');
    expect(Object.keys((bad as { detail: { issues: object } }).detail.issues).sort()).toEqual([
      '1.fullName',
      '2.fullName',
    ]);
    expect((await people(x.bookingId)).map((r) => r.fullName)).toEqual(['Sinta', 'Budi', 'Rara']);
  });

  it('jumlah baris harus sama dengan jumlah peserta', async () => {
    const x = await converted();
    for (const n of [0, 2, 4]) {
      const e = await fail(
        savePrivateParticipants(db(), {
          code: x.code,
          token: x.token,
          rows: Array.from({ length: n }, () => ({ fullName: 'Nama' })),
        }),
      );
      expect((e as { code: string }).code).toBe('draft_incomplete');
    }
    expect(await people(x.bookingId)).toHaveLength(0);
  });

  it('token salah atau kosong: booking_not_found', async () => {
    const x = await converted();
    const rows = [{ fullName: 'A1' }, { fullName: 'B2' }, { fullName: 'C3' }];
    for (const token of ['salah', '']) {
      const e = await fail(savePrivateParticipants(db(), { code: x.code, token, rows }));
      expect((e as { code: string }).code).toBe('booking_not_found');
    }
    expect(await people(x.bookingId)).toHaveLength(0);
  });

  it('hanya selama menunggu pembayaran atau confirmed', async () => {
    const x = await converted();
    const rows = [{ fullName: 'Sinta' }, { fullName: 'Budi' }, { fullName: 'Rara' }];
    await db().update(bookings).set({ status: 'confirmed' }).where(eq(bookings.id, x.bookingId));
    await savePrivateParticipants(db(), { code: x.code, token: x.token, rows });
    for (const status of ['expired', 'cancelled', 'completed', 'refunded'] as const) {
      await db().update(bookings).set({ status }).where(eq(bookings.id, x.bookingId));
      const e = await fail(savePrivateParticipants(db(), { code: x.code, token: x.token, rows }));
      expect((e as { code: string }).code, status).toBe('invalid_state');
    }
  });

  it('audit hanya mencatat jumlah, tanpa nama atau catatan', async () => {
    const x = await converted();
    await savePrivateParticipants(db(), {
      code: x.code,
      token: x.token,
      rows: [
        { fullName: 'Sinta Rahasia', specialNeeds: 'alergi udang' },
        { fullName: 'Budi' },
        { fullName: '' },
      ],
    });
    const audits = await db().select().from(auditLogs).where(eq(auditLogs.entityId, x.bookingId));
    const saved = audits.find((a) => a.action === 'booking.participants_saved')!;
    expect(saved.diff).toEqual({ after: { filled: 2, total: 3 } });
    expect(JSON.stringify(saved)).not.toMatch(/Rahasia|udang|Budi/);
  });
});

describe('resendPaymentLink', () => {
  async function converted() {
    const x = await approved();
    const res = await convertToBooking(db(), { requestId: x.id, actorId: x.staff.id });
    return { ...x, ...res };
  }
  const mails = async (to: string, template: string) =>
    (await db().select().from(outbox).where(eq(outbox.toAddress, to))).filter(
      (m) => m.template === template,
    );

  it('menerbitkan token baru, mencabut yang lama, dan mengantrekan email ke pemesan', async () => {
    const x = await converted();
    const out = await resendPaymentLink(db(), { requestId: x.id, actorId: x.staff.id });
    expect(out.code).toBe(x.code);
    expect(out.token).not.toBe(x.token);
    expect(await findBookingByAccess(db(), x.code, x.token)).toBeNull();
    expect(await findBookingByAccess(db(), x.code, out.token)).not.toBeNull();

    const [mail] = await mails(x.email, 'private_booking_link');
    expect(mail!.payload).toMatchObject({ kode_booking: x.code });
    expect((mail!.payload as { link: string }).link).toBe(`/pesanan/${x.code}?t=${out.token}`);
  });

  it('audit pada permintaan tanpa token, email, atau nama', async () => {
    const x = await converted();
    const out = await resendPaymentLink(db(), { requestId: x.id, actorId: x.staff.id });
    const audit = (await db().select().from(auditLogs).where(eq(auditLogs.entityId, x.id))).find(
      (a) => a.action === 'quote_request.payment_link_resent',
    )!;
    expect(audit.actorId).toBe(x.staff.id);
    expect(audit.diff).toEqual({ after: { bookingCode: x.code } });
    expect(JSON.stringify(audit)).not.toMatch(
      new RegExp(`${out.token}|${x.email}|Pelanggan Konversi`),
    );
  });

  it('hanya untuk booking yang menunggu DP dan belum lewat batas bayar', async () => {
    const x = await converted();
    const call = () => fail(resendPaymentLink(db(), { requestId: x.id, actorId: x.staff.id }));
    await db()
      .update(bookings)
      .set({ holdExpiresAt: new Date(Date.now() - HOUR) })
      .where(eq(bookings.id, x.bookingId));
    expect(codeOf(await call())).toBe('invalid_state');
    await db()
      .update(bookings)
      .set({ holdExpiresAt: new Date(Date.now() + HOUR), status: 'confirmed' })
      .where(eq(bookings.id, x.bookingId));
    expect(codeOf(await call())).toBe('invalid_state');
    expect(await mails(x.email, 'private_booking_link')).toHaveLength(0);
    // Token lama tetap berlaku bila pengiriman ditolak.
    expect(await findBookingByAccess(db(), x.code, x.token)).not.toBeNull();
  });

  it('permintaan tanpa booking atau id tak dikenal: request_not_found', async () => {
    const x = await approved();
    expect(
      codeOf(await fail(resendPaymentLink(db(), { requestId: x.id, actorId: x.staff.id }))),
    ).toBe('request_not_found');
    expect(
      codeOf(await fail(resendPaymentLink(db(), { requestId: 'bukan-uuid', actorId: x.staff.id }))),
    ).toBe('request_not_found');
  });
});
