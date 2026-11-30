import { afterAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import { auditLogs, destinations, trips, users } from '../../src/server/db/schema';
import {
  createDestination,
  deleteDestination,
  getDestination,
  isDestinationError,
  listDestinations,
  parseDestinationForm,
  slugify,
  updateDestination,
  type DestinationInput,
} from '../../src/features/destinations/admin';
import { makeTrip } from './factories';

afterAll(async () => {
  await closeDb();
});

const db = () => getDb();
const uniq = () => uuidv7().slice(-10);
const code = (e: unknown) => (isDestinationError(e) ? e.code : 'bukan-DestinationError');
const fail = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e,
  );

async function actor() {
  const [u] = await db()
    .insert(users)
    .values({
      email: `dst-${uniq()}@uji.example`,
      name: 'Staf Konten',
      role: 'admin_ops',
      status: 'active',
    })
    .returning();
  return u!;
}
const input = (over: Partial<DestinationInput> = {}): DestinationInput => ({
  name: `Dest ${uniq()}`,
  slug: `dest-${uniq()}`,
  region: 'Jawa Timur',
  summary: 'Ringkasan singkat',
  highlights: ['Satu', 'Dua'],
  status: 'published',
  ...over,
});

describe('slugify dan parseDestinationForm', () => {
  it('slugify: aksen, spasi, simbol, tanda hubung di tepi', () => {
    expect(slugify('Labuan Bajo')).toBe('labuan-bajo');
    expect(slugify('  Yogyakarta & Sekitarnya!  ')).toBe('yogyakarta-sekitarnya');
    expect(slugify('Café Ubud')).toBe('cafe-ubud');
    expect(slugify('日本')).toBe('');
    expect(slugify('a'.repeat(100)).length).toBeLessThanOrEqual(60);
  });

  it('slug dibuat dari nama bila kosong; highlight satu per baris, dirapikan dan tanpa duplikat', () => {
    const r = parseDestinationForm({
      nama: ' Labuan Bajo ',
      slug: '',
      wilayah: 'NTT',
      ringkasan: 'x',
      highlight: ' Pulau Komodo \r\n\r\nPadar\nPulau Komodo\n',
      status: 'terbit',
    });
    expect(r.ok && r.value).toMatchObject({
      name: 'Labuan Bajo',
      slug: 'labuan-bajo',
      highlights: ['Pulau Komodo', 'Padar'],
      status: 'published',
    });
  });

  it('draf longgar; terbit butuh wilayah dan ringkasan', () => {
    expect(parseDestinationForm({ nama: 'Bromo', status: 'draf' }).ok).toBe(true);
    const r = parseDestinationForm({ nama: 'Bromo', status: 'terbit' });
    expect(!r.ok && Object.keys(r.issues).sort()).toEqual(['ringkasan', 'wilayah']);
    expect(parseDestinationForm({ nama: 'Bromo', status: 'aneh' }).ok).toBe(true); // jatuh ke draf
  });

  it('menolak masukan rusak per kolom', () => {
    const r = parseDestinationForm({
      nama: 'B',
      slug: 'Slug Salah!',
      wilayah: 'w'.repeat(81),
      ringkasan: 'r'.repeat(201),
      highlight: Array.from({ length: 7 }, (_, i) => `h${i}`).join('\n'),
      status: 'draf',
    });
    expect(!r.ok && Object.keys(r.issues).sort()).toEqual([
      'highlight',
      'nama',
      'ringkasan',
      'slug',
      'wilayah',
    ]);
    const long = parseDestinationForm({ nama: 'Bromo', highlight: 'h'.repeat(61), status: 'draf' });
    expect(!long.ok && long.issues.highlight).toMatch(/60/);
  });
});

describe('createDestination dan updateDestination', () => {
  it('membuat destinasi dengan audit tanpa isi teks', async () => {
    const staff = await actor();
    const i = input();
    const d = await createDestination(db(), { ...i, actorId: staff.id });
    expect(d).toMatchObject({
      slug: i.slug,
      name: i.name,
      region: 'Jawa Timur',
      status: 'published',
      highlights: ['Satu', 'Dua'],
      deletedAt: null,
    });
    const [audit] = await db().select().from(auditLogs).where(eq(auditLogs.entityId, d.id));
    expect(audit).toMatchObject({ action: 'destination.created', actorId: staff.id });
    expect(JSON.stringify(audit!.diff)).not.toContain('Ringkasan singkat');
  });

  it('slug kembar ditolak, termasuk milik destinasi yang sudah dihapus lunak', async () => {
    const staff = await actor();
    const a = await createDestination(db(), { ...input(), actorId: staff.id });
    expect(
      code(await fail(createDestination(db(), { ...input({ slug: a.slug }), actorId: staff.id }))),
    ).toBe('slug_taken');
    await deleteDestination(db(), { id: a.id, actorId: staff.id });
    expect(
      code(await fail(createDestination(db(), { ...input({ slug: a.slug }), actorId: staff.id }))),
    ).toBe('slug_taken');
  });

  it('mengubah isi; slug sendiri tidak dianggap kembar; slug milik lain ditolak; audit sebelum dan sesudah', async () => {
    const staff = await actor();
    const a = await createDestination(db(), { ...input(), actorId: staff.id });
    const b = await createDestination(db(), { ...input(), actorId: staff.id });
    const out = await updateDestination(db(), {
      ...input({ slug: a.slug, name: 'Nama Baru', status: 'draft', highlights: [] }),
      id: a.id,
      actorId: staff.id,
    });
    expect(out).toMatchObject({ name: 'Nama Baru', status: 'draft', highlights: [] });
    expect(
      code(
        await fail(
          updateDestination(db(), { ...input({ slug: b.slug }), id: a.id, actorId: staff.id }),
        ),
      ),
    ).toBe('slug_taken');
    const audits = await db().select().from(auditLogs).where(eq(auditLogs.entityId, a.id));
    const upd = audits.find((x) => x.action === 'destination.updated')!;
    expect(upd.diff).toMatchObject({
      before: { status: 'published' },
      after: { name: 'Nama Baru', status: 'draft' },
    });
  });

  it('id tak dikenal, rusak, atau sudah dihapus: not_found', async () => {
    const staff = await actor();
    expect(
      code(await fail(updateDestination(db(), { ...input(), id: uuidv7(), actorId: staff.id }))),
    ).toBe('not_found');
    expect(
      code(await fail(updateDestination(db(), { ...input(), id: 'rusak', actorId: staff.id }))),
    ).toBe('not_found');
    const d = await createDestination(db(), { ...input(), actorId: staff.id });
    await deleteDestination(db(), { id: d.id, actorId: staff.id });
    expect(
      code(await fail(updateDestination(db(), { ...input(), id: d.id, actorId: staff.id }))),
    ).toBe('not_found');
    expect(code(await fail(deleteDestination(db(), { id: d.id, actorId: staff.id })))).toBe(
      'not_found',
    );
    expect(await getDestination(db(), d.id)).toBeNull();
  });
});

describe('deleteDestination', () => {
  it('hapus lunak bila tidak dipakai paket; ditolak bila dipakai; paket yang sudah dihapus tidak menghalangi', async () => {
    const staff = await actor();
    const d = await createDestination(db(), { ...input(), actorId: staff.id });
    const trip = await makeTrip({ destinationId: d.id });
    const e = await fail(deleteDestination(db(), { id: d.id, actorId: staff.id }));
    expect(code(e)).toBe('in_use');
    expect((e as { detail: { trips: number } }).detail.trips).toBe(1);

    await db().update(trips).set({ deletedAt: new Date() }).where(eq(trips.id, trip.id));
    await deleteDestination(db(), { id: d.id, actorId: staff.id });
    const [row] = await db().select().from(destinations).where(eq(destinations.id, d.id));
    expect(row!.deletedAt).toBeInstanceOf(Date);
    const audits = await db().select().from(auditLogs).where(eq(auditLogs.entityId, d.id));
    expect(audits.map((a) => a.action).sort()).toEqual([
      'destination.created',
      'destination.deleted',
    ]);
  });
});

describe('listDestinations dan getDestination', () => {
  it('menghitung paket terkait, tab, dan pencarian (karakter LIKE tidak berlaku sebagai pola)', async () => {
    const staff = await actor();
    const tag = uniq();
    const a = await createDestination(db(), {
      ...input({ name: `Bromo ${tag}`, region: `Jawa ${tag}` }),
      actorId: staff.id,
    });
    await createDestination(db(), {
      ...input({ name: `Dieng ${tag}`, region: `Tengah ${tag}`, status: 'draft' }),
      actorId: staff.id,
    });
    const gone = await createDestination(db(), {
      ...input({ name: `Hilang ${tag}` }),
      actorId: staff.id,
    });
    await deleteDestination(db(), { id: gone.id, actorId: staff.id });
    await makeTrip({ destinationId: a.id });
    const deleted = await makeTrip({ destinationId: a.id });
    await db().update(trips).set({ deletedAt: new Date() }).where(eq(trips.id, deleted.id));

    const found = await listDestinations(db(), { q: tag });
    expect(found.items.map((i) => i.name).sort()).toEqual([`Bromo ${tag}`, `Dieng ${tag}`]);
    expect(found.counts).toEqual({ semua: 2, terbit: 1, draf: 1 });
    expect(found.items.find((i) => i.id === a.id)!.tripCount).toBe(1);
    expect(
      (await listDestinations(db(), { q: tag, tab: 'draf' })).items.map((i) => i.name),
    ).toEqual([`Dieng ${tag}`]);
    expect((await listDestinations(db(), { q: `tengah ${tag}` })).items).toHaveLength(1); // wilayah, tanpa peka huruf
    for (const wild of ['%', '_', '\\']) {
      expect((await listDestinations(db(), { q: `${wild}${tag}` })).items).toHaveLength(0);
    }

    const detail = (await getDestination(db(), a.id))!;
    expect(detail.destination.name).toBe(`Bromo ${tag}`);
    expect(detail.trips).toHaveLength(1);
    expect(await getDestination(db(), uuidv7())).toBeNull();
    expect(await getDestination(db(), 'rusak')).toBeNull();
  });
});
