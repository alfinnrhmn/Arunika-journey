import { afterAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { quoteRequests } from '../../src/server/db/schema';
import { makeBooking, makeSchedule, makeTrip } from './factories';
import {
  countAlmostFullSchedules,
  monthlyReservations,
  weeklyReservations,
  countAwaitingDeposit,
  requestWorkload,
} from '../../src/features/overview';
import { parseRequestInput, submitQuoteRequest } from '../../src/features/quotes';

afterAll(async () => {
  await closeDb();
});

const db = () => getDb();
const later = new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10);

async function request(status: (typeof quoteRequests.$inferSelect)['status']) {
  const email = `ov-${crypto.randomUUID().slice(0, 8)}@example.com`;
  const saved = await submitQuoteRequest(
    db(),
    parseRequestInput({
      tanggal: later,
      durasi: '2',
      dewasa: 1,
      anak: 0,
      nama: 'Uji Ringkasan',
      email,
      email2: email,
    }),
  );
  await db().update(quoteRequests).set({ status }).where(eq(quoteRequests.id, saved.id));
  return saved.id;
}

describe('requestWorkload', () => {
  it('menghitung hanya Pending Review, Disetujui, dan Revisi diminta', async () => {
    const before = await requestWorkload(db());
    await request('pending_review');
    await request('pending_review');
    await request('approved');
    await request('revision_requested');
    // Status lain tidak boleh masuk hitungan.
    for (const s of ['in_progress', 'proposal_sent', 'converted', 'declined', 'expired'] as const) {
      await request(s);
    }
    const after = await requestWorkload(db());
    expect(after.baru - before.baru).toBe(2);
    expect(after.siapBooking - before.siapBooking).toBe(1);
    expect(after.revisi - before.revisi).toBe(1);
  });
});

describe('countAwaitingDeposit', () => {
  it('menghitung booking pending_payment (Open dan Private), bukan status lain', async () => {
    const before = await countAwaitingDeposit(db());
    const trip = await makeTrip();
    const schedule = await makeSchedule(trip.id);
    await makeBooking(schedule.id, { status: 'pending_payment' });
    await makeBooking(schedule.id, { status: 'pending_payment' });
    for (const status of ['confirmed', 'expired', 'cancelled', 'completed'] as const) {
      await makeBooking(schedule.id, { status });
    }
    expect((await countAwaitingDeposit(db())) - before).toBe(2);
  });
});

describe('countAlmostFullSchedules', () => {
  it('menghitung jadwal terbuka mendatang dengan sisa 1 sampai 5 kursi saja', async () => {
    const before = await countAlmostFullSchedules(db());
    const trip = await makeTrip();
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    const mk = (n: number, over: Parameters<typeof makeSchedule>[1]) =>
      makeSchedule(trip.id, {
        departureDate: day(n),
        returnDate: day(n + 1),
        capacity: 10,
        ...over,
      });
    await mk(400, { status: 'open', seatsTaken: 5 }); // sisa 5: dihitung
    await mk(401, { status: 'open', seatsTaken: 9 }); // sisa 1: dihitung
    await mk(402, { status: 'open', seatsTaken: 4 }); // sisa 6: tidak
    await mk(403, { status: 'full', seatsTaken: 10 }); // penuh: tidak
    await mk(404, { status: 'closed', seatsTaken: 8 }); // ditutup: tidak
    await mk(405, { status: 'draft', seatsTaken: 0, capacity: 3 }); // draf: tidak
    await mk(-30, { status: 'open', seatsTaken: 8 }); // sudah lewat: tidak
    expect((await countAlmostFullSchedules(db())) - before).toBe(2);
  });
});

describe('angka Ringkasan', () => {
  it('reservasi per bulan dan per minggu mengabaikan draf dan batal, memakai tanggal WIB', async () => {
    // Waktu jauh di depan supaya tidak tercampur data tes lain.
    const now = new Date('2042-03-12T03:00:00Z'); // Rabu, 10.00 WIB
    const schedule = await makeSchedule((await makeTrip()).id);
    const mk = (
      createdAt: string,
      status: 'confirmed' | 'pending_payment' | 'draft' | 'cancelled',
    ) => makeBooking(schedule.id, { createdAt: new Date(createdAt), status });
    await mk('2042-03-09T17:30:00Z', 'confirmed'); // Senin 10 Maret 00.30 WIB
    await mk('2042-03-09T16:30:00Z', 'pending_payment'); // Minggu 9 Maret 23.30 WIB
    await mk('2042-02-28T17:00:00Z', 'confirmed'); // 1 Maret 00.00 WIB: bulan ini
    await mk('2042-02-10T03:00:00Z', 'confirmed'); // bulan lalu, sebelum tanggal 12: dihitung
    await mk('2042-02-20T03:00:00Z', 'confirmed'); // bulan lalu, sesudah tanggal 12: tidak
    await mk('2042-03-10T03:00:00Z', 'draft');
    await mk('2042-03-10T03:00:00Z', 'cancelled');
    // Private Trip tidak ikut kartu maupun grafik "Open Trip": keduanya harus cocok.
    await makeBooking(schedule.id, {
      createdAt: new Date('2042-03-10T03:00:00Z'),
      status: 'confirmed',
      type: 'private',
    });

    expect(await monthlyReservations(db(), now)).toEqual({ bulanIni: 3, bulanLalu: 1 });
    // Maret 2042: W1 = tgl 1-7, W2 = 8-14 (hari ini tgl 12), dst; W5 = tgl 29-31. Dua reservasi tanggal 9 dan 10
    // (WIB) masuk W2; yang dibuat 28 Februari 17.00 UTC = 1 Maret WIB masuk W1; bulan lalu tidak dihitung.
    const weekly = await weeklyReservations(db(), now);
    expect(weekly).toEqual([
      { label: 'W1', n: 1, current: false },
      { label: 'W2', n: 2, current: true },
      { label: 'W3', n: 0, current: false },
      { label: 'W4', n: 0, current: false },
      { label: 'W5', n: 0, current: false },
    ]);
  });
});
