import { afterAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import { auditLogs, tripSchedules, users } from '../../src/server/db/schema';
import {
  addDays,
  cancelSchedule,
  changeScheduleStatus,
  createSchedules,
  getScheduleDetail,
  isScheduleError,
  listSchedules,
  parseCreateInput,
  updateSchedule,
} from '../../src/features/schedules/admin';
import { holdSeats, releaseSeats } from '../../src/features/schedules/quota';
import { todayInJakarta } from '../../src/lib/format';
import { makeBooking, makeSchedule, makeTrip } from './factories';

afterAll(async () => {
  await closeDb();
});

const db = () => getDb();
const today = todayInJakarta();
const soon = (days: number) => addDays(today, days);
const fields = {
  capacity: 10,
  minParticipants: 4,
  bookingCutoffDays: 3,
  priceOverride: null,
  note: null,
};
const code = (e: unknown) => (isScheduleError(e) ? e.code : 'bukan-ScheduleError');
const fail = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e,
  );
const schedule = async (id: string) =>
  (await db().select().from(tripSchedules).where(eq(tripSchedules.id, id)))[0]!;

async function actor() {
  const [u] = await db()
    .insert(users)
    .values({
      email: `sch-${uuidv7().slice(-12)}@uji.example`,
      name: 'Staf Jadwal',
      role: 'admin_ops',
      status: 'active',
    })
    .returning();
  return u!;
}

describe('parseCreateInput', () => {
  const raw = (over: Record<string, unknown> = {}) => ({
    paket: uuidv7(),
    jenis: 'satu',
    tanggal: soon(10),
    kuota: '16',
    minimal: '6',
    tutup: '3',
    harga: '',
    catatan: '',
    status: 'open',
    ...over,
  });

  it('menerima isian sah; harga kosong = ikut paket; "Rp 1.250.000" dibersihkan', () => {
    const a = parseCreateInput(raw());
    expect(a.ok && a.value).toMatchObject({
      capacity: 16,
      minParticipants: 6,
      bookingCutoffDays: 3,
      priceOverride: null,
      repeatUntil: null,
      status: 'open',
    });
    const b = parseCreateInput(raw({ harga: 'Rp 1.250.000', status: 'draft' }));
    expect(b.ok && b.value).toMatchObject({ priceOverride: 1_250_000, status: 'draft' });
  });

  it('harga khusus Rp 0 ditolak (tagihan DP tidak boleh nol)', () => {
    const r = parseCreateInput(raw({ harga: '0' }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues.harga).toMatch(/minimal/i);
  });

  it('menolak isian rusak dengan galat per bidang', () => {
    const r = parseCreateInput(
      raw({
        paket: 'x',
        tanggal: soon(-1),
        kuota: '0',
        minimal: 'abc',
        tutup: '99',
        harga: '12,5jt',
        catatan: 'x'.repeat(501),
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok)
      expect(Object.keys(r.issues).sort()).toEqual([
        'catatan',
        'harga',
        'kuota',
        'minimal',
        'paket',
        'tanggal',
        'tutup',
      ]);
  });

  it('minimal tidak boleh melebihi kuota; tanggal mustahil ditolak', () => {
    const a = parseCreateInput(raw({ kuota: '4', minimal: '5' }));
    expect(!a.ok && a.issues.minimal).toMatch(/melebihi kuota/);
    const b = parseCreateInput(raw({ tanggal: '2027-02-31' }));
    expect(!b.ok && b.issues.tanggal).toBeTruthy();
  });

  it('pengulangan mingguan: tanggal akhir wajib sah, tidak sebelum awal, maksimal setahun', () => {
    expect(parseCreateInput(raw({ jenis: 'mingguan', sampai: '' })).ok).toBe(false);
    const before = parseCreateInput(raw({ jenis: 'mingguan', sampai: soon(5) }));
    expect(!before.ok && before.issues.sampai).toMatch(/sebelum/);
    const far = parseCreateInput(raw({ jenis: 'mingguan', sampai: soon(10 + 400) }));
    expect(!far.ok && far.issues.sampai).toMatch(/maksimal/);
    const ok = parseCreateInput(raw({ jenis: 'mingguan', sampai: soon(10 + 21) }));
    expect(ok.ok && ok.value.repeatUntil).toBe(soon(31));
  });
});

describe('createSchedules', () => {
  it('membuat satu jadwal: tanggal kembali dari durasi paket, status dan audit', async () => {
    const staff = await actor();
    const trip = await makeTrip({ type: 'open', durationDays: 3, nights: 2, basePrice: 1_250_000 });
    const out = await createSchedules(db(), {
      ...fields,
      tripId: trip.id,
      firstDate: soon(20),
      repeatUntil: null,
      status: 'open',
      actorId: staff.id,
    });
    expect(out).toMatchObject({ created: 1, skipped: 0 });
    const s = await schedule(out.ids[0]!);
    expect(s).toMatchObject({
      departureDate: soon(20),
      returnDate: soon(22),
      capacity: 10,
      minParticipants: 4,
      bookingCutoffDays: 3,
      status: 'open',
      seatsTaken: 0,
      priceOverride: null,
    });
    const audit = await db().select().from(auditLogs).where(eq(auditLogs.entityId, s.id));
    expect(audit.map((a) => a.action)).toEqual(['schedule.created']);
    expect(audit[0]!.actorId).toBe(staff.id);
  });

  it('pengulangan mingguan membuat tiap 7 hari dan melewati tanggal yang sudah ada', async () => {
    const staff = await actor();
    const trip = await makeTrip({ type: 'open', durationDays: 2, nights: 1, basePrice: 900_000 });
    await makeSchedule(trip.id, { departureDate: soon(37), returnDate: soon(38) });
    const out = await createSchedules(db(), {
      ...fields,
      tripId: trip.id,
      firstDate: soon(30),
      repeatUntil: soon(51),
      status: 'draft',
      actorId: staff.id,
    });
    // 30, 37 (sudah ada), 44, 51
    expect(out).toMatchObject({ created: 3, skipped: 1 });
    const rows = await db().select().from(tripSchedules).where(eq(tripSchedules.tripId, trip.id));
    expect(rows.map((r) => r.departureDate).sort()).toEqual([
      soon(30),
      soon(37),
      soon(44),
      soon(51),
    ]);
    expect(rows.filter((r) => r.status === 'draft')).toHaveLength(3);
  });

  it('semua tanggal sudah ada: galat; paket private atau tak dikenal: trip_not_found; masa lalu ditolak', async () => {
    const staff = await actor();
    const trip = await makeTrip({ type: 'open', durationDays: 2, nights: 1, basePrice: 900_000 });
    await makeSchedule(trip.id, { departureDate: soon(15), returnDate: soon(16) });
    const dup = await fail(
      createSchedules(db(), {
        ...fields,
        tripId: trip.id,
        firstDate: soon(15),
        repeatUntil: null,
        status: 'open',
        actorId: staff.id,
      }),
    );
    expect(code(dup)).toBe('invalid_input');
    const priv = await makeTrip({ type: 'private', basePrice: null });
    expect(
      code(
        await fail(
          createSchedules(db(), {
            ...fields,
            tripId: priv.id,
            firstDate: soon(15),
            repeatUntil: null,
            status: 'open',
            actorId: staff.id,
          }),
        ),
      ),
    ).toBe('trip_not_found');
    expect(
      code(
        await fail(
          createSchedules(db(), {
            ...fields,
            tripId: uuidv7(),
            firstDate: soon(15),
            repeatUntil: null,
            status: 'open',
            actorId: staff.id,
          }),
        ),
      ),
    ).toBe('trip_not_found');
    expect(
      code(
        await fail(
          createSchedules(db(), {
            ...fields,
            tripId: trip.id,
            firstDate: soon(-2),
            repeatUntil: null,
            status: 'open',
            actorId: staff.id,
          }),
        ),
      ),
    ).toBe('invalid_input');
  });
});

describe('updateSchedule', () => {
  async function open(over: Parameters<typeof makeSchedule>[1] = {}) {
    const trip = await makeTrip({ type: 'open', durationDays: 2, nights: 1, basePrice: 1_000_000 });
    const s = await makeSchedule(trip.id, {
      departureDate: soon(40),
      returnDate: soon(41),
      capacity: 8,
      status: 'open',
      ...over,
    });
    return { trip, s, staff: await actor() };
  }

  it('mengubah kuota, minimal, tutup, harga khusus, catatan; audit mencatat sebelum dan sesudah tanpa isi catatan', async () => {
    const { s, staff } = await open();
    const after = await updateSchedule(db(), {
      id: s.id,
      actorId: staff.id,
      ...fields,
      capacity: 12,
      minParticipants: 5,
      bookingCutoffDays: 2,
      priceOverride: 1_500_000,
      note: 'Bawa jaket tebal',
    });
    expect(after).toMatchObject({
      capacity: 12,
      minParticipants: 5,
      bookingCutoffDays: 2,
      priceOverride: 1_500_000,
      note: 'Bawa jaket tebal',
      status: 'open',
    });
    const [audit] = await db().select().from(auditLogs).where(eq(auditLogs.entityId, s.id));
    expect(audit!.action).toBe('schedule.updated');
    expect(JSON.stringify(audit!.diff)).not.toContain('Bawa jaket');
  });

  it('kuota tidak boleh di bawah kursi terisi; sama dengan kursi terisi membuat jadwal full, dinaikkan kembali menjadi open', async () => {
    const { s, staff } = await open({ capacity: 8 });
    await holdSeats(db(), s.id, 5);
    const low = await fail(
      updateSchedule(db(), {
        id: s.id,
        actorId: staff.id,
        ...fields,
        capacity: 4,
        minParticipants: 1,
      }),
    );
    expect(code(low)).toBe('capacity_below_taken');
    expect((low as { detail: { seatsTaken: number } }).detail.seatsTaken).toBe(5);
    expect((await schedule(s.id)).capacity).toBe(8);

    const full = await updateSchedule(db(), {
      id: s.id,
      actorId: staff.id,
      ...fields,
      capacity: 5,
      minParticipants: 1,
    });
    expect(full.status).toBe('full');
    const reopened = await updateSchedule(db(), {
      id: s.id,
      actorId: staff.id,
      ...fields,
      capacity: 9,
      minParticipants: 1,
    });
    expect(reopened.status).toBe('open');
    // Kursi terisi tidak pernah diubah oleh pengeditan.
    expect((await schedule(s.id)).seatsTaken).toBe(5);
  });

  it('status closed, draft, cancelled tidak berubah karena kuota; cancelled tidak bisa diedit', async () => {
    const closed = await open({ status: 'closed' });
    expect(
      (
        await updateSchedule(db(), {
          id: closed.s.id,
          actorId: closed.staff.id,
          ...fields,
          capacity: 20,
        })
      ).status,
    ).toBe('closed');
    const cancelled = await open({ status: 'cancelled' });
    expect(
      code(
        await fail(
          updateSchedule(db(), { id: cancelled.s.id, actorId: cancelled.staff.id, ...fields }),
        ),
      ),
    ).toBe('invalid_state');
    expect(
      code(await fail(updateSchedule(db(), { id: uuidv7(), actorId: closed.staff.id, ...fields }))),
    ).toBe('not_found');
    expect(
      code(
        await fail(updateSchedule(db(), { id: 'bukan-uuid', actorId: closed.staff.id, ...fields })),
      ),
    ).toBe('not_found');
  });

  it('tanggal: bisa diubah tanpa booking (tanggal kembali ikut bergeser), tertolak bila bentrok atau sudah ada booking', async () => {
    const { trip, s, staff } = await open({ departureDate: soon(40), returnDate: soon(42) });
    const moved = await updateSchedule(db(), {
      id: s.id,
      actorId: staff.id,
      ...fields,
      departureDate: soon(50),
    });
    expect(moved).toMatchObject({ departureDate: soon(50), returnDate: soon(52) });

    await makeSchedule(trip.id, { departureDate: soon(60), returnDate: soon(61) });
    expect(
      code(
        await fail(
          updateSchedule(db(), { id: s.id, actorId: staff.id, ...fields, departureDate: soon(60) }),
        ),
      ),
    ).toBe('date_taken');

    await makeBooking(s.id, { status: 'confirmed' });
    expect(
      code(
        await fail(
          updateSchedule(db(), { id: s.id, actorId: staff.id, ...fields, departureDate: soon(70) }),
        ),
      ),
    ).toBe('date_locked');
    // Booking kedaluwarsa tidak mengunci tanggal.
    const other = await open();
    await makeBooking(other.s.id, { status: 'expired' });
    expect(
      (
        await updateSchedule(db(), {
          id: other.s.id,
          actorId: other.staff.id,
          ...fields,
          departureDate: soon(80),
        })
      ).departureDate,
    ).toBe(soon(80));
  });

  it('pengeditan kuota bersamaan dengan pemesanan tidak pernah membuat kursi melebihi kuota', async () => {
    const { s, staff } = await open({ capacity: 10 });
    const results = await Promise.allSettled([
      holdSeats(db(), s.id, 4),
      updateSchedule(db(), {
        id: s.id,
        actorId: staff.id,
        ...fields,
        capacity: 4,
        minParticipants: 1,
      }),
      holdSeats(db(), s.id, 3),
    ]);
    void results;
    const final = await schedule(s.id);
    expect(final.seatsTaken).toBeLessThanOrEqual(final.capacity);
    expect(final.seatsTaken).toBeGreaterThanOrEqual(0);
  });
});

describe('changeScheduleStatus', () => {
  async function one(
    status: Parameters<typeof makeSchedule>[1] extends infer T
      ? T extends { status?: infer S }
        ? S
        : never
      : never,
    over: Parameters<typeof makeSchedule>[1] = {},
  ) {
    const trip = await makeTrip({ type: 'open', durationDays: 2, nights: 1, basePrice: 1_000_000 });
    const s = await makeSchedule(trip.id, {
      departureDate: soon(45),
      returnDate: soon(46),
      capacity: 6,
      status,
      ...over,
    });
    return { s, staff: await actor() };
  }

  it('terbitkan: draft menjadi open; tutup lalu buka kembali mengikuti kursi (penuh tetap full)', async () => {
    const { s, staff } = await one('draft');
    expect(
      (await changeScheduleStatus(db(), { id: s.id, actorId: staff.id, action: 'terbitkan' }))
        .status,
    ).toBe('open');
    expect(
      (await changeScheduleStatus(db(), { id: s.id, actorId: staff.id, action: 'tutup' })).status,
    ).toBe('closed');
    expect(
      (await changeScheduleStatus(db(), { id: s.id, actorId: staff.id, action: 'buka' })).status,
    ).toBe('open');

    await holdSeats(db(), s.id, 6);
    expect((await schedule(s.id)).status).toBe('full');
    expect(
      (await changeScheduleStatus(db(), { id: s.id, actorId: staff.id, action: 'tutup' })).status,
    ).toBe('closed');
    expect(
      (await changeScheduleStatus(db(), { id: s.id, actorId: staff.id, action: 'buka' })).status,
    ).toBe('full');
    // Pelepasan satu kursi pada jadwal full mengembalikannya menjadi open (aturan releaseSeats).
    await releaseSeats(db(), s.id, 1);
    expect((await schedule(s.id)).status).toBe('open');
    // Jadwal yang ditutup tidak dibuka kembali oleh pelepasan kursi.
    await changeScheduleStatus(db(), { id: s.id, actorId: staff.id, action: 'tutup' });
    await releaseSeats(db(), s.id, 1);
    expect((await schedule(s.id)).status).toBe('closed');
  });

  it('transisi yang tidak sah ditolak', async () => {
    const draft = await one('draft');
    expect(
      code(
        await fail(
          changeScheduleStatus(db(), { id: draft.s.id, actorId: draft.staff.id, action: 'tutup' }),
        ),
      ),
    ).toBe('invalid_state');
    expect(
      code(
        await fail(
          changeScheduleStatus(db(), { id: draft.s.id, actorId: draft.staff.id, action: 'buka' }),
        ),
      ),
    ).toBe('invalid_state');
    const cancelled = await one('cancelled');
    for (const action of ['terbitkan', 'tutup', 'buka'] as const) {
      expect(
        code(
          await fail(
            changeScheduleStatus(db(), { id: cancelled.s.id, actorId: cancelled.staff.id, action }),
          ),
        ),
      ).toBe('invalid_state');
    }
    expect(
      code(
        await fail(
          changeScheduleStatus(db(), {
            id: draft.s.id,
            actorId: draft.staff.id,
            action: 'hapus' as never,
          }),
        ),
      ),
    ).toBe('invalid_state');
    expect(
      code(
        await fail(
          changeScheduleStatus(db(), { id: uuidv7(), actorId: draft.staff.id, action: 'tutup' }),
        ),
      ),
    ).toBe('not_found');
  });
});

describe('cancelSchedule', () => {
  async function one() {
    const trip = await makeTrip({ type: 'open', durationDays: 2, nights: 1, basePrice: 1_000_000 });
    const s = await makeSchedule(trip.id, {
      departureDate: soon(55),
      returnDate: soon(56),
      capacity: 6,
      status: 'open',
    });
    return { s, staff: await actor() };
  }

  it('membatalkan jadwal tanpa booking aktif dan mencatat alasan', async () => {
    const { s, staff } = await one();
    await makeBooking(s.id, { status: 'expired' });
    await cancelSchedule(db(), {
      id: s.id,
      actorId: staff.id,
      reason: ' Minimal peserta tidak terpenuhi ',
    });
    expect((await schedule(s.id)).status).toBe('cancelled');
    const audit = (await db().select().from(auditLogs).where(eq(auditLogs.entityId, s.id))).find(
      (a) => a.action === 'schedule.cancelled',
    )!;
    expect(audit.diff).toMatchObject({
      after: { status: 'cancelled', reason: 'Minimal peserta tidak terpenuhi' },
    });
  });

  it('ditolak selama ada booking aktif; tanpa alasan; sudah dibatalkan', async () => {
    const { s, staff } = await one();
    for (const status of ['pending_payment', 'confirmed', 'needs_attention'] as const) {
      const b = await makeBooking(s.id, { status });
      const e = await fail(
        cancelSchedule(db(), { id: s.id, actorId: staff.id, reason: 'Cuaca buruk' }),
      );
      expect(code(e), status).toBe('has_active_bookings');
      expect((e as { detail: { active: number } }).detail.active).toBeGreaterThanOrEqual(1);
      await db()
        .update((await import('../../src/server/db/schema')).bookings)
        .set({ status: 'expired' })
        .where(eq((await import('../../src/server/db/schema')).bookings.id, b.id));
    }
    expect(
      code(await fail(cancelSchedule(db(), { id: s.id, actorId: staff.id, reason: ' ab ' }))),
    ).toBe('reason_required');
    expect((await schedule(s.id)).status).toBe('open');
    await cancelSchedule(db(), { id: s.id, actorId: staff.id, reason: 'Cuaca buruk' });
    expect(
      code(
        await fail(cancelSchedule(db(), { id: s.id, actorId: staff.id, reason: 'Cuaca buruk' })),
      ),
    ).toBe('invalid_state');
  });
});

describe('listSchedules dan getScheduleDetail', () => {
  it('menyaring per paket, tab, dan waktu; menghitung per tab; harga jadwal menimpa harga paket', async () => {
    const trip = await makeTrip({ type: 'open', durationDays: 2, nights: 1, basePrice: 1_000_000 });
    const mk = (days: number, over: Parameters<typeof makeSchedule>[1]) =>
      makeSchedule(trip.id, {
        departureDate: soon(days),
        returnDate: soon(days + 1),
        capacity: 10,
        ...over,
      });
    await mk(100, { status: 'open', seatsTaken: 2 });
    await mk(101, { status: 'open', seatsTaken: 7 }); // hampir penuh (sisa 3)
    await mk(102, { status: 'full', seatsTaken: 10, priceOverride: 1_400_000 });
    await mk(103, { status: 'draft' });
    await mk(104, { status: 'closed' });
    await mk(105, { status: 'cancelled' });
    await mk(-20, { status: 'open' });

    const all = await listSchedules(db(), { tripId: trip.id });
    expect(all.counts).toEqual({
      semua: 6,
      terbuka: 2,
      hampir_penuh: 1,
      penuh: 1,
      draf: 1,
      ditutup: 2,
    });
    expect(all.items.map((i) => i.departureDate)).toEqual([100, 101, 102, 103, 104, 105].map(soon));
    expect(all.items[0]).toMatchObject({
      price: 1_000_000,
      priceOverridden: false,
      tripTitle: trip.title,
    });
    expect(all.items[2]).toMatchObject({ price: 1_400_000, priceOverridden: true });
    expect(all.seatsTaken).toBe(19);
    expect(all.seatsCapacity).toBe(30);

    expect(
      (await listSchedules(db(), { tripId: trip.id, tab: 'hampir_penuh' })).items.map(
        (i) => i.departureDate,
      ),
    ).toEqual([soon(101)]);
    expect((await listSchedules(db(), { tripId: trip.id, tab: 'ditutup' })).total).toBe(2);
    const past = await listSchedules(db(), { tripId: trip.id, waktu: 'lewat' });
    expect(past.items.map((i) => i.departureDate)).toEqual([soon(-20)]);
    // Paket yang tidak ada: kosong. Id rusak diabaikan (tanpa filter paket).
    expect((await listSchedules(db(), { tripId: uuidv7() })).total).toBe(0);
    expect((await listSchedules(db(), { tripId: 'rusak' })).total).toBeGreaterThanOrEqual(6);
  });

  it('paginasi dibatasi dan halaman di luar rentang dijepit', async () => {
    const trip = await makeTrip({ type: 'open', durationDays: 2, nights: 1, basePrice: 1_000_000 });
    for (let i = 0; i < 5; i++)
      await makeSchedule(trip.id, {
        departureDate: soon(200 + i),
        returnDate: soon(201 + i),
        capacity: 5,
        status: 'open',
      });
    const p2 = await listSchedules(db(), { tripId: trip.id, pageSize: 2, page: 2 });
    expect(p2.items.map((i) => i.departureDate)).toEqual([soon(202), soon(203)]);
    expect((await listSchedules(db(), { tripId: trip.id, pageSize: 2, page: 99 })).page).toBe(3);
    expect((await listSchedules(db(), { tripId: trip.id, pageSize: 2, page: -4 })).page).toBe(1);
  });

  it('detail: kursi menurut status booking, daftar booking, penanda terkunci', async () => {
    const trip = await makeTrip({ type: 'open', durationDays: 2, nights: 1, basePrice: 1_000_000 });
    const s = await makeSchedule(trip.id, {
      departureDate: soon(300),
      returnDate: soon(301),
      capacity: 16,
      status: 'open',
    });
    expect((await getScheduleDetail(db(), s.id))!.hasBookings).toBe(false);
    await makeBooking(s.id, { status: 'confirmed', adults: 2, seatCount: 2 });
    await makeBooking(s.id, { status: 'pending_payment', adults: 3, seatCount: 3 });
    await makeBooking(s.id, { status: 'expired', adults: 4, seatCount: 4 });
    const d = (await getScheduleDetail(db(), s.id))!;
    expect(d.seatBreakdown).toEqual({ confirmed: 2, pending: 3 });
    expect(d.bookings).toHaveLength(3);
    expect(d.activeBookings).toBe(2);
    expect(d.hasBookings).toBe(true);
    expect(d.tripTitle).toBe(trip.title);
    expect(await getScheduleDetail(db(), uuidv7())).toBeNull();
    expect(await getScheduleDetail(db(), 'rusak')).toBeNull();
  });
});

describe('harga khusus jadwal hanya Owner', () => {
  it('tanpa izin harga: harga khusus tidak bisa ditetapkan atau diubah, isi lain tetap bisa', async () => {
    const a = await actor();
    const trip = await makeTrip();
    const base = {
      tripId: trip.id,
      firstDate: soon(40),
      repeatUntil: null,
      status: 'open',
    } as const;
    const denied = await fail(
      createSchedules(db(), {
        ...fields,
        ...base,
        priceOverride: 1_000,
        actorId: a.id,
        priceLocked: true,
      }),
    );
    expect(code(denied)).toBe('price_forbidden');

    const made = await createSchedules(db(), {
      ...fields,
      ...base,
      priceOverride: 900_000,
      actorId: a.id,
    });
    const locked = { ...fields, id: made.ids[0]!, actorId: a.id, priceLocked: true };
    expect(code(await fail(updateSchedule(db(), { ...locked, priceOverride: null })))).toBe(
      'price_forbidden',
    );
    await updateSchedule(db(), { ...locked, priceOverride: 900_000, capacity: 12 });
    expect(await schedule(made.ids[0]!)).toMatchObject({ capacity: 12, priceOverride: 900_000 });
  });
});
