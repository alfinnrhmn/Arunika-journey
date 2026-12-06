import { afterAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import { auditLogs, destinations, media, trips, users } from '../../src/server/db/schema';
import {
  CAPTION_MAX,
  createDocItem,
  deleteDocItem,
  docTripChoices,
  getDocItem,
  isDocError,
  listDocItems,
  parseDocForm,
  setDocStatus,
  updateDocItem,
  type DocInput,
} from '../../src/features/documentation/admin';
import { publicDocumentation } from '../../src/features/documentation/queries';
import { deleteMedia, listMedia, mediaUsedBy } from '../../src/features/media';
import { makeSchedule, makeTrip } from './factories';

afterAll(async () => {
  await closeDb();
});

const db = () => getDb();
const uniq = () => uuidv7().slice(-10);
const code = (e: unknown) => (isDocError(e) ? e.code : 'bukan-DocError');
const fail = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e,
  );

async function actor() {
  const [u] = await db()
    .insert(users)
    .values({
      email: `dok-${uniq()}@uji.example`,
      name: 'Staf Konten',
      role: 'admin_ops',
      status: 'active',
    })
    .returning();
  return u!;
}
async function photo(over: Partial<typeof media.$inferInsert> = {}) {
  const [m] = await db()
    .insert(media)
    .values({
      storageKey: `media/2031/${uniq()}.jpg`,
      mime: 'image/jpeg',
      size: 10,
      width: 1000,
      height: 600,
      alt: 'Jip di lautan pasir',
      ...over,
    })
    .returning();
  return m!;
}
async function destination(status: 'published' | 'draft' = 'published') {
  const [d] = await db()
    .insert(destinations)
    .values({ slug: `dok-${uniq()}`, name: 'Destinasi Dok', status })
    .returning();
  return d!;
}
async function setup(
  over: { destinationStatus?: 'published' | 'draft'; noDestination?: boolean } = {},
) {
  const dest = over.noDestination ? null : await destination(over.destinationStatus);
  const trip = await makeTrip({
    status: 'published',
    title: `Trip Dok ${uniq()}`,
    destinationId: dest?.id ?? null,
  });
  const schedule = await makeSchedule(trip.id, {
    departureDate: '2031-08-14',
    returnDate: '2031-08-15',
  });
  const m = await photo();
  const input: DocInput = {
    tripId: trip.id,
    scheduleId: schedule.id,
    mediaId: m.id,
    caption: 'Jip melintasi lautan pasir saat pagi',
    status: 'approved',
  };
  return { dest, trip, schedule, m, input };
}

describe('parseDocForm', () => {
  const ok = {
    paket: uuidv7(),
    jadwal: '',
    foto: uuidv7(),
    keterangan: '  Jip   melintasi pasir  ',
    status: 'tampil',
  };

  it('merapikan keterangan, jadwal kosong = null, status tampil atau draf', () => {
    const r = parseDocForm(ok);
    expect(r.ok && r.value).toMatchObject({
      caption: 'Jip melintasi pasir',
      scheduleId: null,
      status: 'approved',
    });
    const draft = parseDocForm({ ...ok, status: 'apa-saja' });
    expect(draft.ok && draft.value.status).toBe('pending');
  });

  it('menolak id rusak dan keterangan terlalu pendek atau panjang', () => {
    const r = parseDocForm({ ...ok, paket: 'x', foto: '', keterangan: 'ab' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(Object.keys(r.issues).sort()).toEqual(['foto', 'keterangan', 'paket']);
    const long = parseDocForm({ ...ok, keterangan: 'a'.repeat(CAPTION_MAX + 1) });
    expect(long.ok).toBe(false);
    expect(parseDocForm({ ...ok, jadwal: 'bukan-uuid' }).ok).toBe(false);
  });
});

describe('kelola dokumentasi', () => {
  it('tambah, ubah, status, hapus; audit tanpa isi keterangan', async () => {
    const u = await actor();
    const { input, trip } = await setup();
    const row = await createDocItem(db(), { ...input, actorId: u.id });
    expect(row).toMatchObject({ status: 'approved', tripId: trip.id });

    const other = await photo();
    const changed = await updateDocItem(db(), {
      ...input,
      id: row.id,
      mediaId: other.id,
      caption: 'Keterangan baru yang panjang',
      status: 'pending',
      actorId: u.id,
    });
    expect(changed).toMatchObject({ mediaId: other.id, status: 'pending' });

    await setDocStatus(db(), { id: row.id, actorId: u.id, to: 'approved' });
    expect(
      code(await fail(setDocStatus(db(), { id: row.id, actorId: u.id, to: 'approved' }))),
    ).toBe('invalid_state');
    await setDocStatus(db(), { id: row.id, actorId: u.id, to: 'rejected' });
    expect((await getDocItem(db(), row.id))?.status).toBe('rejected');

    await deleteDocItem(db(), { id: row.id, actorId: u.id });
    expect(await getDocItem(db(), row.id)).toBeNull();
    expect(code(await fail(deleteDocItem(db(), { id: row.id, actorId: u.id })))).toBe('not_found');
    expect(
      code(await fail(setDocStatus(db(), { id: row.id, actorId: u.id, to: 'approved' }))),
    ).toBe('not_found');

    const logs = await db().select().from(auditLogs).where(eq(auditLogs.entityId, row.id));
    expect(logs.map((l) => l.action)).toEqual(
      expect.arrayContaining([
        'documentation.created',
        'documentation.updated',
        'documentation.status_changed',
        'documentation.deleted',
      ]),
    );
    expect(JSON.stringify(logs)).not.toContain('Keterangan baru');
  });

  it('menolak foto bukan foto situs, paket tak ada, dan jadwal milik paket lain', async () => {
    const u = await actor();
    const { input } = await setup();
    const proof = await photo({ storageKey: `proofs/2031/${uniq()}.jpg` });
    const gone = await photo({ deletedAt: new Date() });
    const otherTrip = await setup();
    const issuesOf = async (over: Partial<DocInput>) => {
      const e = await fail(createDocItem(db(), { ...input, ...over, actorId: u.id }));
      expect(code(e)).toBe('invalid_input');
      return (e as { detail: { issues: Record<string, string> } }).detail.issues;
    };
    expect(Object.keys(await issuesOf({ mediaId: proof.id }))).toEqual(['foto']);
    expect(Object.keys(await issuesOf({ mediaId: gone.id }))).toEqual(['foto']);
    expect(Object.keys(await issuesOf({ mediaId: uuidv7() }))).toEqual(['foto']);
    expect(Object.keys(await issuesOf({ tripId: uuidv7() }))).toEqual(['paket']);
    expect(Object.keys(await issuesOf({ scheduleId: otherTrip.schedule.id }))).toEqual(['jadwal']);
    // Paket yang sudah dihapus lunak juga ditolak.
    await db().update(trips).set({ deletedAt: new Date() }).where(eq(trips.id, otherTrip.trip.id));
    expect(Object.keys(await issuesOf({ tripId: otherTrip.trip.id, scheduleId: null }))).toEqual([
      'paket',
    ]);
  });

  it('daftar menurut tab dengan hitungan; pilihan paket memuat jadwal dan penanda destinasi', async () => {
    const u = await actor();
    const a = await setup();
    const b = await setup({ noDestination: true });
    const shown = await createDocItem(db(), { ...a.input, actorId: u.id });
    const draft = await createDocItem(db(), { ...b.input, status: 'pending', actorId: u.id });

    const all = await listDocItems(db());
    expect(all.items.map((i) => i.id)).toEqual(expect.arrayContaining([shown.id, draft.id]));
    expect(all.counts.semua).toBeGreaterThanOrEqual(2);
    const tampil = await listDocItems(db(), { tab: 'tampil' });
    expect(tampil.items.some((i) => i.id === shown.id)).toBe(true);
    expect(tampil.items.some((i) => i.id === draft.id)).toBe(false);
    const row = all.items.find((i) => i.id === shown.id)!;
    expect(row).toMatchObject({ tripTitle: a.trip.title, departureDate: '2031-08-14' });

    const choices = await docTripChoices(db());
    const ca = choices.find((c) => c.id === a.trip.id)!;
    const cb = choices.find((c) => c.id === b.trip.id)!;
    expect(ca.hasDestination).toBe(true);
    expect(cb.hasDestination).toBe(false);
    expect(ca.schedules).toEqual([{ id: a.schedule.id, label: '2031-08-14 (Agustus 2031)' }]);
  });
});

describe('tampil di situs', () => {
  const mine = async (slug: string) =>
    (await publicDocumentation(db())).filter((r) => r.destinationSlug === slug);

  it('hanya Tampil, belum dihapus, paket terbit, destinasi terbit; membawa bulan dan jenis', async () => {
    const u = await actor();
    const { dest, trip, input, m } = await setup();
    const row = await createDocItem(db(), { ...input, status: 'pending', actorId: u.id });
    expect(await mine(dest!.slug)).toEqual([]);

    await setDocStatus(db(), { id: row.id, actorId: u.id, to: 'approved' });
    expect(await mine(dest!.slug)).toEqual([
      expect.objectContaining({
        id: row.id,
        kind: 'open',
        tripTitle: trip.title,
        month: 'Agustus 2031',
        caption: input.caption,
        alt: 'Jip di lautan pasir',
        photo: expect.objectContaining({ key: m.storageKey }),
      }),
    ]);

    // Disembunyikan, paket draf, destinasi draf, foto dihapus: tidak tampil.
    await setDocStatus(db(), { id: row.id, actorId: u.id, to: 'rejected' });
    expect(await mine(dest!.slug)).toEqual([]);
    await setDocStatus(db(), { id: row.id, actorId: u.id, to: 'approved' });
    await db().update(trips).set({ status: 'draft' }).where(eq(trips.id, trip.id));
    expect(await mine(dest!.slug)).toEqual([]);
    await db().update(trips).set({ status: 'published' }).where(eq(trips.id, trip.id));
    await db().update(destinations).set({ status: 'draft' }).where(eq(destinations.id, dest!.id));
    expect(await mine(dest!.slug)).toEqual([]);
    await db()
      .update(destinations)
      .set({ status: 'published' })
      .where(eq(destinations.id, dest!.id));
    expect(await mine(dest!.slug)).toHaveLength(1);
    await db().update(media).set({ deletedAt: new Date() }).where(eq(media.id, m.id));
    expect(await mine(dest!.slug)).toEqual([]);
  });

  it('tanpa jadwal: bulan kosong; paket tanpa destinasi tidak muncul di destinasi mana pun', async () => {
    const u = await actor();
    const a = await setup();
    await createDocItem(db(), { ...a.input, scheduleId: null, actorId: u.id });
    const r = await mine(a.dest!.slug);
    expect(r[0]!.month).toBe('');

    const b = await setup({ noDestination: true });
    const row = await createDocItem(db(), { ...b.input, actorId: u.id });
    expect((await publicDocumentation(db())).some((x) => x.id === row.id)).toBe(false);
  });
});

describe('Pustaka Media', () => {
  it('foto yang dipakai dokumentasi tercatat dan tidak bisa dihapus; lepas setelah dokumentasi dihapus', async () => {
    const u = await actor();
    const { input, m, trip } = await setup();
    const row = await createDocItem(db(), { ...input, actorId: u.id });

    const used = await mediaUsedBy(db(), m.id);
    expect(used.documentation).toEqual([{ id: row.id, title: trip.title }]);
    const listed = (await listMedia(db(), { q: m.storageKey })).items.find((x) => x.id === m.id);
    expect(listed?.usage).toBe(1);

    const storage = { delete: async () => {} } as never;
    const e = await fail(deleteMedia(db(), storage, { id: m.id, actorId: u.id }));
    expect((e as { code?: string }).code).toBe('in_use');

    await deleteDocItem(db(), { id: row.id, actorId: u.id });
    expect((await mediaUsedBy(db(), m.id)).documentation).toEqual([]);
    await deleteMedia(db(), storage, { id: m.id, actorId: u.id });
    expect(
      await db()
        .select({ id: media.id })
        .from(media)
        .where(and(eq(media.id, m.id))),
    ).toEqual([]);
  });
});
