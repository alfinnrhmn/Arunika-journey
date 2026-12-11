import { afterAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import { auditLogs, expenses, payments, refunds, users } from '../../src/server/db/schema';
import type { Staff } from '../../src/server/auth/session';
import { GET as exportGet } from '../../src/pages/dashboard/laporan/ekspor';
import {
  buildReport,
  buildTrend,
  parseReportPeriod,
  trendMonths,
} from '../../src/features/reports';
import { getTaxSettings, saveTaxSettings } from '../../src/features/reports/tax';
import { makeBooking, makeSchedule, makeTrip } from './factories';

afterAll(async () => {
  await closeDb();
});

const db = () => getDb();
// Bulan jauh di masa depan: tidak bersinggungan dengan data tes lain, dan dibandingkan sebagai selisih.
const MONTH = '2031-03';
const at = (day: string) => new Date(`${MONTH}-${day}T05:00:00+07:00`);

const staffOf = async (role: 'owner' | 'admin_ops'): Promise<Staff> => {
  const [u] = await db()
    .insert(users)
    .values({ email: `staf-${uuidv7()}@example.com`, name: 'Uji', role })
    .returning();
  return { id: u!.id, name: 'Uji', email: u!.email, role, twoFactorEnabled: true };
};

describe('laporan bulanan', () => {
  it('menghitung kotor, refund, bersih, dan peringkat trip dari uang yang benar-benar masuk', async () => {
    // Tarif bawaan (PPN 11%, PPh final 0,5%) dipasang eksplisit supaya hitungan tes tidak bergantung pada data lain.
    const owner0 = await staffOf('owner');
    expect(
      await saveTaxSettings(db(), { actorId: owner0.id, ppn: '11', pph: '0,5' }),
    ).toMatchObject({
      ok: true,
    });
    const period = parseReportPeriod(MONTH);
    const before = await buildReport(db(), period);

    const popular = await makeTrip({ title: `Populer ${uuidv7().slice(-6)}` });
    const quiet = await makeTrip({ title: `Sepi ${uuidv7().slice(-6)}` });
    const sPop = await makeSchedule(popular.id, { capacity: 20 });
    const sQuiet = await makeSchedule(quiet.id, { capacity: 20 });
    const inMonth = { createdAt: at('05') };

    const a = await makeBooking(sPop.id, {
      ...inMonth,
      status: 'confirmed',
      seatCount: 2,
      adults: 2,
    });
    const b = await makeBooking(sPop.id, {
      ...inMonth,
      status: 'completed',
      seatCount: 3,
      adults: 3,
    });
    const c = await makeBooking(sQuiet.id, {
      ...inMonth,
      status: 'confirmed',
      seatCount: 1,
      adults: 1,
    });
    const gone = await makeBooking(sQuiet.id, { ...inMonth, status: 'cancelled' });
    // Booking di luar bulan: tidak ikut hitungan booking baru.
    await makeBooking(sPop.id, {
      createdAt: new Date('2031-04-02T05:00:00+07:00'),
      status: 'confirmed',
    });

    const pay = async (bookingId: string, kind: 'dp' | 'balance', amount: number, day: string) =>
      (
        await db()
          .insert(payments)
          .values({
            bookingId,
            kind,
            provider: 'manual',
            amount,
            status: 'paid',
            paidAt: at(day),
            verifiedAt: at(day),
          })
          .returning()
      )[0]!;
    const dpA = await pay(a.id, 'dp', 750_000, '06');
    await pay(a.id, 'balance', 1_750_000, '20');
    await pay(b.id, 'dp', 1_000_000, '07');
    await pay(c.id, 'dp', 400_000, '08');
    // Pembayaran di luar bulan dan yang belum diputuskan tidak masuk.
    await db().insert(payments).values({
      bookingId: gone.id,
      provider: 'manual',
      amount: 999_000,
      status: 'needs_verification',
    });
    await pay(c.id, 'balance', 123_000, '01').then((p) =>
      db()
        .update(payments)
        .set({ verifiedAt: new Date('2031-04-01T05:00:00+07:00') })
        .where(eq(payments.id, p.id)),
    );

    const [owner] = await db()
      .insert(users)
      .values({ email: `owner-${uuidv7()}@example.com`, name: 'Reza', role: 'owner' })
      .returning();
    await db()
      .insert(refunds)
      .values([
        {
          paymentId: dpA.id,
          amount: 200_000,
          reason: 'uji',
          status: 'processed',
          approvedBy: owner!.id,
          processedAt: at('25'),
        },
        {
          paymentId: dpA.id,
          amount: 50_000,
          reason: 'uji',
          status: 'approved',
          approvedBy: owner!.id,
        },
      ]);

    // Biaya: paket populer 300.000, Private 100.000, umum 50.000; satu dibatalkan dan satu di bulan lain tidak ikut.
    const cost = (over: Partial<typeof expenses.$inferInsert>) =>
      db()
        .insert(expenses)
        .values({
          spentOn: `${MONTH}-10`,
          category: 'transport',
          description: 'Biaya uji',
          amount: 1,
          createdBy: owner!.id,
          ...over,
        });
    await cost({ amount: 300_000, tripType: 'open', tripId: popular.id });
    await cost({ amount: 100_000, tripType: 'private', category: 'akomodasi' });
    await cost({ amount: 50_000, category: 'operasional' });
    await cost({ amount: 999_999, voidedAt: new Date(), voidedBy: owner!.id });
    await cost({ amount: 70_000, spentOn: '2031-04-10' });

    // Biaya berPPN: konsumsi 111.000 termasuk PPN 11% -> PPN masukan 11.000, biaya 100.000 (HPP paket populer).
    await cost({
      amount: 111_000,
      category: 'konsumsi',
      includesPpn: true,
      tripType: 'open',
      tripId: popular.id,
    });

    const after = await buildReport(db(), period);
    expect(after.tax).toEqual({ ppnBps: 1100, pphFinalBps: 50 });
    expect(after.gross - before.gross).toBe(3_900_000);
    expect(after.refund - before.refund).toBe(200_000);
    expect(after.hpp - before.hpp).toBe(500_000); // 300.000 + 100.000 (Private) + 100.000 (konsumsi tanpa PPN)
    expect(after.opex - before.opex).toBe(50_000);
    expect(after.ppnIn - before.ppnIn).toBe(11_000);
    expect(after.expenseCount - before.expenseCount).toBe(4);
    expect(after.grossDp - before.grossDp).toBe(2_150_000);
    expect(after.grossBalance - before.grossBalance).toBe(1_750_000);
    expect(after.totals.bookings - before.totals.bookings).toBe(3);
    expect(after.totals.seats - before.totals.seats).toBe(6);
    expect(after.totals.lost - before.totals.lost).toBe(1);
    expect(after.hppByCategory.find((c) => c.key === 'konsumsi')?.amount).toBeGreaterThanOrEqual(
      100_000,
    );

    // Urutan laba rugi harus konsisten, apa pun isi bulan itu.
    expect(after.netSales).toBe(after.gross - after.refund);
    expect(after.revenue).toBe(after.netSales - after.ppnOut);
    expect(after.grossProfit).toBe(after.revenue - after.hpp);
    expect(after.operatingProfit).toBe(after.grossProfit - after.opex);
    expect(after.netProfit).toBe(after.operatingProfit - after.pph);
    expect(after.ppnPayable).toBe(after.ppnOut - after.ppnIn);
    expect(after.pph).toBe(Math.round((after.revenue * 50) / 10000));
    // Jumlah jenis trip + HPP umum = total.
    expect(after.byType.open.revenue + after.byType.private.revenue).toBe(after.revenue);
    expect(after.byType.open.hpp + after.byType.private.hpp + after.hppGeneral).toBe(after.hpp);

    // Tren: bulan terakhir harus sama dengan laporan bulan itu (definisi angka yang sama).
    const trend = await buildTrend(db(), period);
    expect(trend.map((t) => t.month)).toEqual([
      '2030-10',
      '2030-11',
      '2030-12',
      '2031-01',
      '2031-02',
      '2031-03',
    ]);
    expect(trend[5]).toMatchObject({
      gross: after.gross,
      refund: after.refund,
      bookings: after.totals.bookings,
      expenses: after.hpp + after.opex + after.ppnIn,
    });

    const rankOf = (r: typeof after, id: string) => r.trips.find((t) => t.tripId === id);
    // Paket populer: uang masuk 3.500.000 - refund 200.000 = 3.300.000; PPN 327.027; bersih 2.972.973; HPP 400.000.
    expect(rankOf(after, popular.id)).toMatchObject({
      bookings: 2,
      seats: 5,
      gross: 3_500_000,
      refund: 200_000,
      ppn: 327_027,
      revenue: 2_972_973,
      hpp: 400_000,
      grossProfit: 2_572_973,
      type: 'open',
    });
    expect(rankOf(after, quiet.id)).toMatchObject({
      bookings: 1,
      seats: 1,
      gross: 400_000,
      ppn: 39_640,
      revenue: 360_360,
      hpp: 0,
    });
    const order = after.trips.map((t) => t.tripId);
    expect(order.indexOf(popular.id)).toBeLessThan(order.indexOf(quiet.id));
  });

  it('rentang tren melintasi pergantian tahun dan "semua" berakhir di bulan berjalan', async () => {
    expect(trendMonths('2027-02')).toEqual([
      '2026-09',
      '2026-10',
      '2026-11',
      '2026-12',
      '2027-01',
      '2027-02',
    ]);
    const now = new Date('2026-12-10T10:00:00+07:00');
    const all = await buildTrend(db(), parseReportPeriod('semua', now), now);
    expect(all[5]?.month).toBe('2026-12');
  });

  it('periode tak valid jatuh ke bulan berjalan; "semua" tidak menyaring bulan', () => {
    const now = new Date('2026-12-10T10:00:00+07:00');
    expect(parseReportPeriod('ngawur', now)).toMatchObject({ key: '2026-12', month: '2026-12' });
    expect(parseReportPeriod('2026-13', now).key).toBe('2026-12');
    expect(parseReportPeriod(null, now).label).toBe('Desember 2026');
    expect(parseReportPeriod('semua', now)).toMatchObject({ key: 'semua', month: null });
  });
});

describe('endpoint ekspor laporan', () => {
  const call = (staff: Staff | undefined, query: string) =>
    exportGet({
      locals: staff ? { staff } : {},
      url: new URL(`http://localhost:4321/dashboard/laporan/ekspor?${query}`),
      clientAddress: '10.0.0.1',
    } as never);

  it('Owner mengunduh PDF, XLSX, dan CSV; tiap ekspor tercatat di log audit', async () => {
    const owner = await staffOf('owner');
    const pdf = await call(owner, 'bulan=2031-03&format=pdf');
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get('Content-Type')).toBe('application/pdf');
    expect(pdf.headers.get('Content-Disposition')).toContain('Laporan-Arunika-2031-03.pdf');

    const xlsx = await call(owner, 'bulan=2031-03&format=xlsx');
    expect(xlsx.status).toBe(200);
    expect(xlsx.headers.get('Content-Type')).toContain('spreadsheetml.sheet');
    expect(xlsx.headers.get('Cache-Control')).toContain('no-store');
    expect(
      Buffer.from(await xlsx.arrayBuffer())
        .subarray(0, 2)
        .toString(),
    ).toBe('PK');

    const csv = await call(owner, 'bulan=semua&format=csv');
    expect(csv.status).toBe(200);
    expect(csv.headers.get('Content-Type')).toContain('text/csv');
    const csvText = await csv.text();
    expect(csvText).toContain('PENDAPATAN BERSIH');
    expect(csvText).toContain('LABA BERSIH');

    const logs = await db().select().from(auditLogs).where(eq(auditLogs.actorId, owner.id));
    expect(logs.map((l) => l.action)).toEqual([
      'report.exported',
      'report.exported',
      'report.exported',
    ]);
  });

  it('Admin Operasional dan tamu ditolak; format tak dikenal kembali ke halaman laporan', async () => {
    const admin = await staffOf('admin_ops');
    const denied = await call(admin, 'bulan=2031-03&format=pdf');
    expect(denied.status).toBe(303);
    expect(denied.headers.get('Location')).toContain('/dashboard/tidak-ada-akses');
    expect((await call(undefined, 'format=pdf')).headers.get('Location')).toBe('/dashboard/masuk');
    const logs = await db().select().from(auditLogs).where(eq(auditLogs.actorId, admin.id));
    expect(logs).toEqual([]);

    const owner = await staffOf('owner');
    const bad = await call(owner, 'bulan=2031-03&format=docx');
    expect(bad.status).toBe(303);
    expect(bad.headers.get('Location')).toBe('/dashboard/laporan?bulan=2031-03&galat=format');
  });
});

describe('tarif pajak laporan', () => {
  it('menolak tarif tak valid, menyimpan yang valid dengan audit, dan tidak mencatat bila tidak berubah', async () => {
    const owner = await staffOf('owner');
    const save = (ppn: string, pph: string) =>
      saveTaxSettings(db(), { actorId: owner.id, ppn, pph });
    expect(await save('abc', '0,5')).toEqual({ ok: false, error: 'ppn' });
    expect(await save('21', '0,5')).toEqual({ ok: false, error: 'ppn' });
    expect(await save('11', '11')).toEqual({ ok: false, error: 'pph' });
    expect(await save('11', '-1')).toEqual({ ok: false, error: 'pph' });

    try {
      expect(await save('0', '0')).toEqual({ ok: true, changed: expect.any(Boolean) });
      expect(await getTaxSettings(db())).toEqual({ ppnBps: 0, pphFinalBps: 0 });
      // Non-PKP: tanpa PPN, PPh 0 => pendapatan bersih = penjualan bersih, laba bersih = laba usaha.
      const r = await buildReport(db(), parseReportPeriod('2031-03'));
      expect(r.ppnOut).toBe(0);
      expect(r.ppnIn).toBe(0);
      expect(r.pph).toBe(0);
      expect(r.revenue).toBe(r.netSales);
      expect(r.netProfit).toBe(r.operatingProfit);

      expect(await save('12', '1')).toEqual({ ok: true, changed: true });
      expect(await save('12', '1')).toEqual({ ok: true, changed: false });
      expect(await getTaxSettings(db())).toEqual({ ppnBps: 1200, pphFinalBps: 100 });
      const logs = await db().select().from(auditLogs).where(eq(auditLogs.actorId, owner.id));
      expect(logs.filter((l) => l.action === 'settings.updated').length).toBe(2);
    } finally {
      // Kembalikan ke bawaan supaya tes lain tidak terpengaruh.
      await save('11', '0,5');
    }
  });
});
