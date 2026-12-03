import { afterAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import { auditLogs, destinations, media, trips, users } from '../../src/server/db/schema';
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
import { destinationPhotos } from '../../src/features/destinations/queries';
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

describe('foto utama destinasi', () => {
  async function photo(key: string, over: Partial<typeof media.$inferInsert> = {}) {
    const [m] = await db()
      .insert(media)
      .values({ storageKey: key, mime: 'image/jpeg', size: 10, width: 1000, height: 600, ...over })
      .returning();
    return m!;
  }

  it('form: kosong = hapus foto, id = pilih, nilai rusak ditolak, kolom tidak ada = tidak diubah', () => {
    const base = { nama: 'Bromo', status: 'draf' };
    const id = uuidv7();
    const pick = (foto?: string) => {
      const r = parseDestinationForm(foto === undefined ? base : { ...base, foto });
      return r.ok ? r.value : r.issues;
    };
    expect(pick('')).toMatchObject({ heroMediaId: null });
    expect(pick(id.toUpperCase())).toMatchObject({ heroMediaId: id });
    expect(pick('bukan-id')).toEqual({ foto: 'Pilih foto dari daftar' });
    expect(pick()).not.toHaveProperty('heroMediaId');
  });

  it('menyimpan, mempertahankan, dan mengosongkan foto; audit mencatat id foto', async () => {
    const staff = await actor();
    const m = await photo(`media/dst-${uniq()}.jpg`);
    const d = await createDestination(db(), { ...input({ heroMediaId: m.id }), actorId: staff.id });
    expect(d.heroMediaId).toBe(m.id);
    const kept = await updateDestination(db(), {
      ...input({ slug: d.slug }),
      id: d.id,
      actorId: staff.id,
    });
    expect(kept.heroMediaId).toBe(m.id);
    const cleared = await updateDestination(db(), {
      ...input({ slug: d.slug, heroMediaId: null }),
      id: d.id,
      actorId: staff.id,
    });
    expect(cleared.heroMediaId).toBeNull();
    const audits = await db().select().from(auditLogs).where(eq(auditLogs.entityId, d.id));
    expect(audits.find((a) => a.action === 'destination.created')!.diff).toMatchObject({
      after: { heroMediaId: m.id },
    });
  });

  it('bukti bayar, foto terhapus, dan id tak dikenal ditolak di kolom foto', async () => {
    const staff = await actor();
    const proof = await photo(`proofs/ARJ-UJI/${uniq()}.png`);
    const gone = await photo(`media/hapus-${uniq()}.jpg`, { deletedAt: new Date() });
    const d = await createDestination(db(), { ...input(), actorId: staff.id });
    for (const heroMediaId of [proof.id, gone.id, uuidv7()]) {
      const e = await fail(
        updateDestination(db(), {
          ...input({ slug: d.slug, heroMediaId }),
          id: d.id,
          actorId: staff.id,
        }),
      );
      expect(code(e)).toBe('invalid_input');
      expect((e as { detail: { issues: Record<string, string> } }).detail.issues.foto).toMatch(
        /Pustaka Media/,
      );
      expect(
        code(await fail(createDestination(db(), { ...input({ heroMediaId }), actorId: staff.id }))),
      ).toBe('invalid_input');
    }
  });

  it('destinationPhotos: hanya destinasi terbit, belum dihapus, dengan foto yang masih ada', async () => {
    const staff = await actor();
    const big = await photo(`media/p-${uniq()}.jpg`, {
      width: 3000,
      height: 2000,
      alt: 'Kawah berkabut',
      variants: {
        thumb: { key: 'media/p-480.webp', width: 480 },
        large: { key: 'media/p-1600.webp', width: 1600 },
      },
    });
    const plain = await photo(`media/q-${uniq()}.jpg`);
    const pub = await createDestination(db(), {
      ...input({ heroMediaId: big.id }),
      actorId: staff.id,
    });
    const draft = await createDestination(db(), {
      ...input({ heroMediaId: plain.id, status: 'draft' }),
      actorId: staff.id,
    });
    const none = await createDestination(db(), { ...input(), actorId: staff.id });
    const removed = await createDestination(db(), {
      ...input({ heroMediaId: plain.id }),
      actorId: staff.id,
    });
    await deleteDestination(db(), { id: removed.id, actorId: staff.id });
    const photos = await destinationPhotos(db(), [
      pub.slug,
      draft.slug,
      none.slug,
      removed.slug,
      `tidak-ada-${uniq()}`,
    ]);
    expect([...photos.keys()]).toEqual([pub.slug]);
    expect(photos.get(pub.slug)).toEqual({
      photo: { key: 'media/p-1600.webp', width: 1600, height: 1067, thumb: 'media/p-480.webp' },
      alt: 'Kawah berkabut',
    });
    expect((await destinationPhotos(db(), [])).size).toBe(0);
  });
});
