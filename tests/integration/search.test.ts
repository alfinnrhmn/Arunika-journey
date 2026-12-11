import { afterAll, describe, expect, it } from 'vitest';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import { destinations, posts, quoteRequests } from '../../src/server/db/schema';
import { normalizeQuery, SEARCH_PER_GROUP, searchDashboard } from '../../src/features/search';
import { makeBooking, makeSchedule, makeTrip } from './factories';

afterAll(async () => {
  await closeDb();
});

const db = () => getDb();
const tag = () => uuidv7().slice(-10);

describe('pencarian global dashboard', () => {
  it('menormalkan teks: terlalu pendek kosong, spasi dirapikan, dipangkas', () => {
    expect(normalizeQuery('a')).toBe('');
    expect(normalizeQuery('   ')).toBe('');
    expect(normalizeQuery('  ab   cd ')).toBe('ab cd');
    expect(normalizeQuery('x'.repeat(200))).toHaveLength(60);
    expect(normalizeQuery(null)).toBe('');
  });

  it('mencari reservasi (kode, nama, trip), request, paket, destinasi, dan post dengan tautan yang benar', async () => {
    const t = tag();
    const trip = await makeTrip({ title: `Paket Cari ${t}`, status: 'published' });
    const sched = await makeSchedule(trip.id);
    const booking = await makeBooking(sched.id, {
      contactName: `Pemesan Cari ${t}`,
      status: 'confirmed',
    });
    const draft = await makeBooking(sched.id, { contactName: `Draf Cari ${t}`, status: 'draft' });
    const [dest] = await db()
      .insert(destinations)
      .values({ slug: `dest-${t}`, name: `Destinasi Cari ${t}`, region: 'Jawa' })
      .returning();
    const [post] = await db()
      .insert(posts)
      .values({
        slug: `post-cari-${t}`,
        title: `Post Cari ${t}`,
        body: { format: 'blocks/1', blocks: [], readMinutes: 1 },
      })
      .returning();
    const [req] = await db()
      .insert(quoteRequests)
      .values({
        code: `RQ-T-${t}`,
        contactName: `Peminta Cari ${t}`,
        contactEmail: `cari-${t}@uji.example`,
        contactPhone: '081200000009',
        destination: `Tujuan ${t}`,
        participants: 2,
      })
      .returning();

    const groups = await searchDashboard(db(), 'owner', `Cari ${t}`);
    const by = Object.fromEntries(groups.map((g) => [g.key, g]));

    expect(by.reservasi?.items.map((i) => i.href)).toContain(`/dashboard/reservasi/${booking.id}`);
    // Draf booking tidak pernah tampil di daftar reservasi, jadi juga tidak di pencarian.
    expect(by.reservasi?.items.map((i) => i.href)).not.toContain(
      `/dashboard/reservasi/${draft.id}`,
    );
    expect(by.paket?.items[0]?.href).toBe(`/dashboard/paket/${trip.id}`);
    expect(by.destinasi?.items[0]?.href).toBe(`/dashboard/destinasi/${dest!.id}`);
    expect(by.post?.items[0]?.href).toBe(`/dashboard/journal/${post!.id}`);
    expect(by.request?.items[0]?.href).toBe(`/dashboard/request/${req!.id}`);

    // Kode booking dan email pemesan juga cocok; huruf besar-kecil tidak berpengaruh.
    const byCode = await searchDashboard(db(), 'admin_ops', booking.code.toLowerCase());
    expect(byCode.find((g) => g.key === 'reservasi')?.items[0]?.title).toBe(booking.code);
    expect((await searchDashboard(db(), 'owner', `cari-${t}@UJI`)).map((g) => g.key)).toContain(
      'request',
    );
  });

  it('karakter khusus LIKE dianggap teks biasa, teks pendek tidak mencari, hasil dibatasi per kelompok', async () => {
    const t = tag();
    expect(await searchDashboard(db(), 'owner', '%')).toEqual([]);
    expect(await searchDashboard(db(), 'owner', 'a')).toEqual([]);
    const trip = await makeTrip({ title: `Banyak ${t}` });
    for (let i = 0; i < SEARCH_PER_GROUP + 3; i++) await makeTrip({ title: `Banyak ${t} ${i}` });
    const groups = await searchDashboard(db(), 'owner', `Banyak ${t}`);
    expect(trip.id).toBeTruthy();
    expect(groups.find((g) => g.key === 'paket')?.items).toHaveLength(SEARCH_PER_GROUP);
    // "%" tidak berlaku sebagai pola: tidak ada paket berjudul literal "%".
    expect(
      (await searchDashboard(db(), 'owner', `Banyak %${t}`)).find((g) => g.key === 'paket'),
    ).toBeUndefined();
  });

  it('paket dan destinasi yang sudah dihapus tidak muncul', async () => {
    const t = tag();
    await makeTrip({ title: `Terhapus ${t}`, deletedAt: new Date() });
    await db()
      .insert(destinations)
      .values({ slug: `del-${t}`, name: `Destinasi Terhapus ${t}`, deletedAt: new Date() });
    expect(await searchDashboard(db(), 'owner', `Terhapus ${t}`)).toEqual([]);
  });
});
