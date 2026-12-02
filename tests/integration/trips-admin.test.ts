import { afterAll, describe, expect, it } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import {
  auditLogs,
  destinations,
  media,
  tripInclusions,
  tripItineraryDays,
  trips,
  users,
} from '../../src/server/db/schema';
import {
  createTrip,
  deleteTrip,
  getTripForEdit,
  isTripError,
  listTrips,
  parseTripForm,
  updateTrip,
  type TripInput,
} from '../../src/features/trips/admin';
import { addDays } from '../../src/features/schedules/admin';
import { todayInJakarta } from '../../src/lib/format';
import { makeSchedule, makeTrip } from './factories';

afterAll(async () => {
  await closeDb();
});

const db = () => getDb();
const uniq = () => uuidv7().slice(-10);
const today = todayInJakarta();
const code = (e: unknown) => (isTripError(e) ? e.code : 'bukan-TripError');
const fail = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e,
  );

async function actor() {
  const [u] = await db()
    .insert(users)
    .values({
      email: `trp-${uniq()}@uji.example`,
      name: 'Staf Paket',
      role: 'admin_ops',
      status: 'active',
    })
    .returning();
  return u!;
}
async function destination() {
  const [d] = await db()
    .insert(destinations)
    .values({ slug: `dst-${uniq()}`, name: `Dest ${uniq()}`, status: 'published' })
    .returning();
  return d!;
}
const input = (over: Partial<TripInput> = {}): TripInput => ({
  title: `Paket ${uniq()}`,
  slug: `paket-${uniq()}`,
  destinationId: null,
  durationDays: 2,
  nights: 1,
  summary: 'Ringkasan paket',
  meetingPoint: 'Stasiun Malang',
  basePrice: 1_250_000,
  defaultCapacity: 16,
  status: 'published',
  includes: ['Transport', 'Pemandu'],
  excludes: ['Tiket pesawat'],
  itinerary: [
    { day: 1, time: '08.00', place: 'Malang', title: 'Jemput', body: 'Dari stasiun' },
    { day: 1, time: '12.00', place: 'Bromo', title: 'Makan siang', body: null },
    { day: 2, time: '03.00', place: 'Penanjakan', title: 'Sunrise', body: null },
  ],
  ...over,
});
const raw = (over: Record<string, unknown> = {}) => ({
  judul: 'Bromo Sunrise',
  slug: '',
  destinasi: '',
  hari: '2',
  malam: '1',
  ringkasan: 'Ringkasan',
  titik: 'Stasiun',
  harga: 'Rp 1.250.000',
  kuota: '16',
  status: 'draf',
  termasuk: 'Transport\nPemandu',
  tidakTermasuk: 'Tiket pesawat',
  rows: [{ hari: '1', jam: '08.00', tempat: 'Malang', judul: 'Jemput', isi: '' }],
  ...over,
});

describe('parseTripForm', () => {
  it('Open Trip sah: harga dibersihkan, slug dari judul, baris itinerary urut menurut hari (stabil)', () => {
    const r = parseTripForm(
      raw({
        rows: [
          { hari: '2', judul: 'Sunrise' },
          { hari: '1', judul: 'Jemput', jam: '08.00' },
          { hari: '1', judul: 'Makan siang' },
          { hari: '', judul: '', jam: '', tempat: '', isi: '' }, // baris cadangan kosong dilewati
        ],
      }),
      'open',
    );
    expect(r.ok && r.value).toMatchObject({
      title: 'Bromo Sunrise',
      slug: 'bromo-sunrise',
      basePrice: 1_250_000,
      defaultCapacity: 16,
      status: 'draft',
      includes: ['Transport', 'Pemandu'],
      excludes: ['Tiket pesawat'],
    });
    expect(r.ok && r.value.itinerary.map((a) => `${a.day}:${a.title}`)).toEqual([
      '1:Jemput',
      '1:Makan siang',
      '2:Sunrise',
    ]);
  });

  it('Private Trip: harga dan kuota diabaikan; Open Trip tanpa harga ditolak', () => {
    const priv = parseTripForm(raw({ harga: 'abc', kuota: '999999' }), 'private');
    expect(priv.ok && priv.value).toMatchObject({ basePrice: null, defaultCapacity: null });
    const open = parseTripForm(raw({ harga: '' }), 'open');
    expect(!open.ok && open.issues.harga).toMatch(/wajib/);
    expect(!parseTripForm(raw({ harga: '0' }), 'open').ok).toBe(true);
    expect(!parseTripForm(raw({ harga: '12,5jt' }), 'open').ok).toBe(true);
  });

  it('terbit butuh ringkasan, destinasi, titik kumpul (Open), dan minimal satu kegiatan', () => {
    const r = parseTripForm(raw({ status: 'terbit', ringkasan: '', titik: '', rows: [] }), 'open');
    expect(!r.ok && Object.keys(r.issues).sort()).toEqual([
      'destinasi',
      'itinerary',
      'ringkasan',
      'titik',
    ]);
    const priv = parseTripForm(
      raw({ status: 'terbit', destinasi: uuidv7(), titik: '' }),
      'private',
    );
    expect(priv.ok).toBe(true);
    expect(parseTripForm(raw({ status: 'draf', ringkasan: '', rows: [] }), 'open').ok).toBe(true);
  });

  it('galat per kolom: durasi, malam, destinasi, kuota, kegiatan', () => {
    const r = parseTripForm(
      raw({
        judul: 'A',
        slug: 'Slug Salah',
        destinasi: 'bukan-uuid',
        hari: '0',
        malam: 'x',
        kuota: '0',
        ringkasan: 'r'.repeat(301),
        rows: [{ hari: '9', judul: 'B' }],
      }),
      'open',
    );
    expect(!r.ok && Object.keys(r.issues).sort()).toEqual([
      'baris-1-hari',
      'baris-1-judul',
      'destinasi',
      'hari',
      'judul',
      'kuota',
      'malam',
      'ringkasan',
      'slug',
    ]);
    const nights = parseTripForm(raw({ hari: '2', malam: '3' }), 'open');
    expect(!nights.ok && nights.issues.malam).toMatch(/melebihi/);
    const day = parseTripForm(raw({ hari: '2', rows: [{ hari: '3', judul: 'Kegiatan' }] }), 'open');
    expect(!day.ok && day.issues['baris-1-hari']).toBe('Hari 1 sampai 2');
  });

  it('fasilitas: batas jumlah dan panjang baris; duplikat dibuang', () => {
    const many = parseTripForm(
      raw({ termasuk: Array.from({ length: 21 }, (_, i) => `f${i}`).join('\n') }),
      'open',
    );
    expect(!many.ok && many.issues.termasuk).toMatch(/Maksimal 20/);
    const long = parseTripForm(raw({ tidakTermasuk: 'x'.repeat(121) }), 'open');
    expect(!long.ok && long.issues.tidakTermasuk).toMatch(/120/);
    const dup = parseTripForm(raw({ termasuk: 'A\nA\n a \n' }), 'open');
    expect(dup.ok && dup.value.includes).toEqual(['A', 'a']);
  });
});

describe('createTrip', () => {
  it('membuat Open Trip lengkap: fasilitas berurutan, itinerary bernomor, audit tanpa isi teks', async () => {
    const staff = await actor();
    const dest = await destination();
    const i = input({ destinationId: dest.id });
    const t = await createTrip(db(), { ...i, type: 'open', actorId: staff.id });
    expect(t).toMatchObject({
      type: 'open',
      slug: i.slug,
      basePrice: 1_250_000,
      defaultCapacity: 16,
      status: 'published',
      destinationId: dest.id,
      deletedAt: null,
    });

    const inc = await db()
      .select()
      .from(tripInclusions)
      .where(eq(tripInclusions.tripId, t.id))
      .orderBy(asc(tripInclusions.position));
    expect(inc.map((r) => `${r.kind}:${r.text}`)).toEqual([
      'include:Transport',
      'include:Pemandu',
      'exclude:Tiket pesawat',
    ]);
    const days = await db()
      .select()
      .from(tripItineraryDays)
      .where(eq(tripItineraryDays.tripId, t.id))
      .orderBy(asc(tripItineraryDays.position));
    expect(days.map((d) => [d.position, d.dayNumber, d.title])).toEqual([
      [1, 1, 'Jemput'],
      [2, 1, 'Makan siang'],
      [3, 2, 'Sunrise'],
    ]);

    const [audit] = await db().select().from(auditLogs).where(eq(auditLogs.entityId, t.id));
    expect(audit).toMatchObject({ action: 'trip.created', actorId: staff.id });
    expect(JSON.stringify(audit!.diff)).not.toContain('Ringkasan paket');
    expect(audit!.diff).toMatchObject({ after: { activities: 3 } });
  });

  it('Private Trip selalu tanpa harga dan kuota walau diberikan', async () => {
    const staff = await actor();
    const t = await createTrip(db(), {
      ...input({ basePrice: 5_000_000, defaultCapacity: 10 }),
      type: 'private',
      actorId: staff.id,
    });
    expect(t).toMatchObject({ type: 'private', basePrice: null, defaultCapacity: null });
  });

  it('slug kembar ditolak (termasuk paket yang dihapus lunak); destinasi tak ada ditolak', async () => {
    const staff = await actor();
    const a = await createTrip(db(), { ...input(), type: 'open', actorId: staff.id });
    expect(
      code(
        await fail(
          createTrip(db(), { ...input({ slug: a.slug }), type: 'open', actorId: staff.id }),
        ),
      ),
    ).toBe('slug_taken');
    await deleteTrip(db(), { id: a.id, actorId: staff.id });
    expect(
      code(
        await fail(
          createTrip(db(), { ...input({ slug: a.slug }), type: 'open', actorId: staff.id }),
        ),
      ),
    ).toBe('slug_taken');
    expect(
      code(
        await fail(
          createTrip(db(), {
            ...input({ destinationId: uuidv7() }),
            type: 'open',
            actorId: staff.id,
          }),
        ),
      ),
    ).toBe('invalid_input');
  });
});

describe('updateTrip', () => {
  it('mengganti isi, fasilitas, dan itinerary; jenis tidak berubah; audit sebelum dan sesudah', async () => {
    const staff = await actor();
    const t = await createTrip(db(), { ...input(), type: 'open', actorId: staff.id });
    const next = input({
      slug: t.slug,
      title: 'Judul Baru',
      basePrice: 1_500_000,
      durationDays: 3,
      nights: 2,
      status: 'draft',
      includes: ['Satu'],
      excludes: [],
      itinerary: [{ day: 3, time: null, place: null, title: 'Pulang', body: null }],
    });
    const out = await updateTrip(db(), { ...next, id: t.id, actorId: staff.id });
    expect(out).toMatchObject({
      type: 'open',
      title: 'Judul Baru',
      basePrice: 1_500_000,
      durationDays: 3,
      status: 'draft',
    });
    const edit = (await getTripForEdit(db(), t.id))!;
    expect(edit.includes).toEqual(['Satu']);
    expect(edit.excludes).toEqual([]);
    expect(edit.itinerary.map((d) => d.title)).toEqual(['Pulang']);
    const audits = await db().select().from(auditLogs).where(eq(auditLogs.entityId, t.id));
    expect(audits.find((a) => a.action === 'trip.updated')!.diff).toMatchObject({
      before: { status: 'published', activities: 3 },
      after: { status: 'draft', activities: 1 },
    });
  });

  it('Private Trip tetap tanpa harga setelah diubah', async () => {
    const staff = await actor();
    const t = await createTrip(db(), { ...input(), type: 'private', actorId: staff.id });
    const out = await updateTrip(db(), {
      ...input({ slug: t.slug, basePrice: 9_000_000 }),
      id: t.id,
      actorId: staff.id,
    });
    expect(out.basePrice).toBeNull();
  });

  it('Open Trip tanpa harga ditolak; slug milik paket lain ditolak; id tak dikenal atau terhapus: not_found', async () => {
    const staff = await actor();
    const a = await createTrip(db(), { ...input(), type: 'open', actorId: staff.id });
    const b = await createTrip(db(), { ...input(), type: 'open', actorId: staff.id });
    expect(
      code(
        await fail(
          updateTrip(db(), {
            ...input({ slug: a.slug, basePrice: null }),
            id: a.id,
            actorId: staff.id,
          }),
        ),
      ),
    ).toBe('invalid_input');
    expect(
      code(
        await fail(updateTrip(db(), { ...input({ slug: b.slug }), id: a.id, actorId: staff.id })),
      ),
    ).toBe('slug_taken');
    expect(
      code(await fail(updateTrip(db(), { ...input(), id: uuidv7(), actorId: staff.id }))),
    ).toBe('not_found');
    expect(code(await fail(updateTrip(db(), { ...input(), id: 'rusak', actorId: staff.id })))).toBe(
      'not_found',
    );
    await deleteTrip(db(), { id: b.id, actorId: staff.id });
    expect(
      code(
        await fail(updateTrip(db(), { ...input({ slug: b.slug }), id: b.id, actorId: staff.id })),
      ),
    ).toBe('not_found');
  });

  it('foto dan penginapan kegiatan dipertahankan hanya bila urutan dan harinya sama', async () => {
    const staff = await actor();
    const t = await createTrip(db(), { ...input(), type: 'open', actorId: staff.id });
    const [m] = await db()
      .insert(media)
      .values({ storageKey: `uji/${uniq()}.jpg`, mime: 'image/jpeg', size: 10 })
      .returning();
    const rows = await db()
      .select()
      .from(tripItineraryDays)
      .where(eq(tripItineraryDays.tripId, t.id))
      .orderBy(asc(tripItineraryDays.position));
    for (const r of rows.slice(0, 2)) {
      await db()
        .update(tripItineraryDays)
        .set({ mediaId: m!.id, lodging: { name: 'Hotel Uji', mediaId: m!.id } })
        .where(eq(tripItineraryDays.id, r.id));
    }
    // Baris 1 tetap hari 1 (dipertahankan); baris 2 pindah ke hari 2 (dilepas); baris 3 baru tanpa pendahulu bermedia.
    const next = input({
      slug: t.slug,
      itinerary: [
        { day: 1, time: '09.00', place: 'Malang', title: 'Jemput (ubah)', body: null },
        { day: 2, time: null, place: null, title: 'Pindah hari', body: null },
        { day: 2, time: null, place: null, title: 'Sunrise', body: null },
      ],
    });
    await updateTrip(db(), { ...next, id: t.id, actorId: staff.id });
    const after = await db()
      .select()
      .from(tripItineraryDays)
      .where(eq(tripItineraryDays.tripId, t.id))
      .orderBy(asc(tripItineraryDays.position));
    expect(after.map((d) => [d.title, d.mediaId === m!.id, d.lodging?.name ?? null])).toEqual([
      ['Jemput (ubah)', true, 'Hotel Uji'],
      ['Pindah hari', false, null],
      ['Sunrise', false, null],
    ]);
  });
});

describe('deleteTrip', () => {
  it('hapus lunak bila tanpa jadwal; ditolak bila ada jadwal (apa pun statusnya)', async () => {
    const staff = await actor();
    const t = await createTrip(db(), { ...input(), type: 'open', actorId: staff.id });
    await makeSchedule(t.id, {
      departureDate: addDays(today, 30),
      returnDate: addDays(today, 31),
      status: 'cancelled',
    });
    const e = await fail(deleteTrip(db(), { id: t.id, actorId: staff.id }));
    expect(code(e)).toBe('has_schedules');
    expect((e as { detail: { schedules: number } }).detail.schedules).toBe(1);

    const free = await createTrip(db(), { ...input(), type: 'open', actorId: staff.id });
    await deleteTrip(db(), { id: free.id, actorId: staff.id });
    const [row] = await db().select().from(trips).where(eq(trips.id, free.id));
    expect(row!.deletedAt).toBeInstanceOf(Date);
    expect(await getTripForEdit(db(), free.id)).toBeNull();
    expect(code(await fail(deleteTrip(db(), { id: free.id, actorId: staff.id })))).toBe(
      'not_found',
    );
    expect(code(await fail(deleteTrip(db(), { id: 'rusak', actorId: staff.id })))).toBe(
      'not_found',
    );
  });
});

describe('listTrips dan getTripForEdit', () => {
  it('tab, hitungan, pencarian (judul dan destinasi, LIKE aman), dan jadwal aktif mendatang', async () => {
    const staff = await actor();
    const tag = uniq();
    const dest = await destination();
    await db()
      .update(destinations)
      .set({ name: `Wilayah ${tag}` })
      .where(eq(destinations.id, dest.id));
    const open = await createTrip(db(), {
      ...input({ title: `Bromo ${tag}`, destinationId: dest.id }),
      type: 'open',
      actorId: staff.id,
    });
    await createTrip(db(), {
      ...input({ title: `Privat ${tag}`, status: 'draft' }),
      type: 'private',
      actorId: staff.id,
    });
    const gone = await createTrip(db(), {
      ...input({ title: `Hilang ${tag}` }),
      type: 'open',
      actorId: staff.id,
    });
    await deleteTrip(db(), { id: gone.id, actorId: staff.id });

    const mk = (n: number, status: 'open' | 'full' | 'draft' | 'closed') =>
      makeSchedule(open.id, {
        departureDate: addDays(today, n),
        returnDate: addDays(today, n + 1),
        status,
        capacity: 5,
      });
    await mk(10, 'open');
    await mk(11, 'full');
    await mk(12, 'draft');
    await mk(13, 'closed');
    await mk(-9, 'open'); // sudah lewat

    const all = await listTrips(db(), { q: tag });
    expect(all.items.map((i) => i.title).sort()).toEqual([`Bromo ${tag}`, `Privat ${tag}`]);
    expect(all.counts).toEqual({ semua: 2, open: 1, private: 1, draf: 1 });
    expect(all.items.find((i) => i.id === open.id)).toMatchObject({
      activeSchedules: 2,
      destinationName: `Wilayah ${tag}`,
      basePrice: 1_250_000,
      type: 'open',
    });
    expect((await listTrips(db(), { q: tag, tab: 'private' })).items).toHaveLength(1);
    expect((await listTrips(db(), { q: tag, tab: 'draf' })).items.map((i) => i.title)).toEqual([
      `Privat ${tag}`,
    ]);
    expect((await listTrips(db(), { q: `wilayah ${tag}` })).items.map((i) => i.id)).toEqual([
      open.id,
    ]);
    for (const wild of ['%', '_', '\\'])
      expect((await listTrips(db(), { q: `${wild}${tag}` })).items).toHaveLength(0);

    const edit = (await getTripForEdit(db(), open.id))!;
    expect(edit.schedules.map((s) => s.status)).toEqual(['open', 'full', 'draft', 'closed']);
    expect(edit.scheduleTotal).toBe(5);
    expect(edit.itinerary).toHaveLength(3);
    expect(await getTripForEdit(db(), uuidv7())).toBeNull();
  });

  it('paket yang dibuat factory (tanpa itinerary) tetap terbaca', async () => {
    const t = await makeTrip();
    const edit = (await getTripForEdit(db(), t.id))!;
    expect(edit.itinerary).toEqual([]);
    expect(edit.includes).toEqual([]);
  });
});
