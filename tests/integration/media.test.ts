import sharp from 'sharp';
import { afterAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import { auditLogs, media, tripItineraryDays, users } from '../../src/server/db/schema';
import type { ObjectStorage } from '../../src/server/storage';
import {
  addTripPhoto,
  backfillThumbnails,
  deleteMedia,
  getMedia,
  listMedia,
  MEDIA_MAX_BYTES,
  MediaError,
  mediaUsedBy,
  moveTripPhoto,
  removeTripPhoto,
  setTripCover,
  tripPhotos,
  updateMediaText,
  uploadMedia,
} from '../../src/features/media';
import { makeTrip } from './factories';

const db = () => getDb();
const uid = () => uuidv7().slice(-12);

afterAll(async () => {
  await closeDb();
});

const memoryStorage = () => {
  const files = new Map<string, Buffer>();
  const s: ObjectStorage & { files: Map<string, Buffer> } = {
    files,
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
  return s;
};

/** PNG minimal yang lolos pengenalan (header + IHDR). */
const png = (w = 1600, h = 900) => {
  const b = Buffer.alloc(40);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  b.write(uid(), 26, 'latin1');
  return b;
};

async function staff() {
  const [u] = await db()
    .insert(users)
    .values({
      email: `media-${uid()}@uji.example`,
      name: 'Staf Konten',
      role: 'admin_ops',
      status: 'active',
    })
    .returning();
  return u!;
}

async function code(op: Promise<unknown>) {
  const e = await op.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(MediaError);
  return (e as MediaError).code;
}

describe('Pustaka Media', () => {
  it('unggah: dikenali dari isi, kunci media/<tahun>/, ukuran dibaca, audit tanpa teks alt', async () => {
    const s = await staff();
    const store = memoryStorage();
    const now = new Date('2026-12-03T05:00:00Z');
    const item = await uploadMedia(
      db(),
      store,
      { data: png(1920, 1080), alt: '  Matahari   terbit di Bromo ', actorId: s.id },
      now,
    );
    expect(item.key).toMatch(/^media\/2026\/[0-9a-f-]{36}\.png$/);
    expect(item).toMatchObject({
      mime: 'image/png',
      width: 1920,
      height: 1080,
      alt: 'Matahari terbit di Bromo',
      builtin: false,
      usage: 0,
    });
    expect(store.files.has(item.key)).toBe(true);
    const [log] = await db()
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, item.id), eq(auditLogs.action, 'media.uploaded')));
    expect(log!.actorId).toBe(s.id);
    expect(JSON.stringify(log!.diff)).not.toContain('Bromo');
  });

  it('unggah ditolak: bukan gambar, SVG, terlalu besar, alt terlalu panjang; tidak ada berkas tersimpan', async () => {
    const s = await staff();
    const store = memoryStorage();
    const up = (data: Buffer, alt = '') => uploadMedia(db(), store, { data, alt, actorId: s.id });
    expect(await code(up(Buffer.from('%PDF-1.7')))).toBe('file_invalid');
    expect(await code(up(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')))).toBe(
      'file_invalid',
    );
    expect(await code(up(Buffer.concat([png(), Buffer.alloc(MEDIA_MAX_BYTES)])))).toBe(
      'file_too_large',
    );
    expect(await code(up(png(), 'a'.repeat(201)))).toBe('text_invalid');
    expect(store.files.size).toBe(0);
  });

  it('daftar hanya foto situs (tanpa bukti bayar), pencarian, ubah teks', async () => {
    const s = await staff();
    const tag = uid();
    const item = await uploadMedia(db(), memoryStorage(), {
      data: png(),
      alt: `Kawah ${tag}`,
      actorId: s.id,
    });
    const [proof] = await db()
      .insert(media)
      .values({
        storageKey: `proofs/ARJ-UJI/${tag}.png`,
        mime: 'image/png',
        size: 10,
        alt: `Kawah ${tag}`,
      })
      .returning();

    const found = await listMedia(db(), { q: tag });
    expect(found.items.map((m) => m.id)).toEqual([item.id]);
    expect(await getMedia(db(), proof!.id)).toBeNull();
    expect(
      await code(updateMediaText(db(), { id: proof!.id, alt: 'x', caption: null, actorId: s.id })),
    ).toBe('not_found');

    expect(
      await updateMediaText(db(), { id: item.id, alt: `Kawah ${tag}`, caption: '', actorId: s.id }),
    ).toEqual({ changed: false });
    expect(
      await updateMediaText(db(), {
        id: item.id,
        alt: `Kawah Ijen ${tag}`,
        caption: 'Api biru',
        actorId: s.id,
      }),
    ).toEqual({ changed: true });
    expect(await getMedia(db(), item.id)).toMatchObject({
      alt: `Kawah Ijen ${tag}`,
      caption: 'Api biru',
    });
    // Pencarian dengan karakter wildcard SQL tidak mencocokkan semua.
    expect((await listMedia(db(), { q: `%${tag}%_` })).items).toHaveLength(0);
    // Halaman di luar rentang dipangkas ke halaman terakhir (bukan daftar kosong palsu atau galat bigint).
    for (const page of [99, 1e21, -3, Number.NaN]) {
      const r = await listMedia(db(), { q: tag, page });
      expect(
        r.items.map((m) => m.id),
        String(page),
      ).toEqual([item.id]);
      expect(r.page).toBe(1);
    }
  });

  it('galeri paket: tambah, sampul, geser, lepas; foto pertama = sampul', async () => {
    const s = await staff();
    const trip = await makeTrip({ slug: `media-${uid()}` });
    const store = memoryStorage();
    const [a, b, c] = await Promise.all(
      [1, 2, 3].map((n) =>
        uploadMedia(db(), store, { data: png(), alt: `Foto ${n}`, actorId: s.id }),
      ),
    );
    const input = (m: { id: string }) => ({ tripId: trip.id, mediaId: m.id, actorId: s.id });
    await addTripPhoto(db(), input(a!));
    await addTripPhoto(db(), input(b!));
    await addTripPhoto(db(), input(c!));
    expect(await code(addTripPhoto(db(), input(b!)))).toBe('already_added');
    const order = async () =>
      (await tripPhotos(db(), trip.id)).map((p) => [p.mediaId, p.position, p.isHero]);
    expect(await order()).toEqual([
      [a!.id, 0, true],
      [b!.id, 1, false],
      [c!.id, 2, false],
    ]);

    await setTripCover(db(), input(c!));
    expect((await order()).map((r) => r[0])).toEqual([c!.id, a!.id, b!.id]);
    expect((await order())[0]![2]).toBe(true);

    expect(await moveTripPhoto(db(), { ...input(b!), direction: 'up' })).toEqual({ moved: true });
    expect((await order()).map((r) => r[0])).toEqual([c!.id, b!.id, a!.id]);
    expect(await moveTripPhoto(db(), { ...input(c!), direction: 'up' })).toEqual({ moved: false });

    await removeTripPhoto(db(), input(c!));
    expect(await order()).toEqual([
      [b!.id, 0, true],
      [a!.id, 1, false],
    ]);
    expect(await code(removeTripPhoto(db(), input(c!)))).toBe('not_found');

    const used = await mediaUsedBy(db(), a!.id);
    expect(used.gallery.map((t) => t.id)).toEqual([trip.id]);
    expect((await getMedia(db(), a!.id))!.usage).toBe(1);
  });

  it('hapus: hanya yang tidak dipakai (galeri dan itinerary); foto bawaan tidak bisa; berkas ikut terhapus', async () => {
    const s = await staff();
    const store = memoryStorage();
    const trip = await makeTrip({ slug: `media-${uid()}` });
    const used = await uploadMedia(db(), store, { data: png(), actorId: s.id });
    const lodging = await uploadMedia(db(), store, { data: png(), actorId: s.id });
    const free = await uploadMedia(db(), store, { data: png(), actorId: s.id });
    await addTripPhoto(db(), { tripId: trip.id, mediaId: used.id, actorId: s.id });
    await db()
      .insert(tripItineraryDays)
      .values({
        tripId: trip.id,
        position: 1,
        title: 'Hari 1',
        lodging: { name: 'Hotel', mediaId: lodging.id },
      });

    expect(await code(deleteMedia(db(), store, { id: used.id, actorId: s.id }))).toBe('in_use');
    expect(await code(deleteMedia(db(), store, { id: lodging.id, actorId: s.id }))).toBe('in_use');
    const [builtin] = await db()
      .insert(media)
      .values({ storageKey: `foto/uji-${uid()}.webp`, mime: 'image/webp', size: 10 })
      .returning();
    expect(await code(deleteMedia(db(), store, { id: builtin!.id, actorId: s.id }))).toBe(
      'builtin',
    );

    await deleteMedia(db(), store, { id: free.id, actorId: s.id });
    expect(await getMedia(db(), free.id)).toBeNull();
    expect(store.files.has(free.key)).toBe(false);
    expect(store.files.has(used.key)).toBe(true);
    expect(await code(deleteMedia(db(), store, { id: free.id, actorId: s.id }))).toBe('not_found');
  });

  it('thumbnail: dibuat saat unggah, dipakai daftar, ikut terhapus; berkas palsu tetap terunggah tanpa thumbnail', async () => {
    const s = await staff();
    const store = memoryStorage();
    const real = await sharp({
      create: { width: 1600, height: 1000, channels: 3, background: '#3f6b52' },
    })
      .jpeg()
      .toBuffer();
    const item = await uploadMedia(db(), store, { data: real, actorId: s.id });
    expect(item.thumbKey).toBe(item.key.replace(/\.jpg$/, '-480.webp'));
    expect(store.files.has(item.thumbKey!)).toBe(true);
    expect((await getMedia(db(), item.id))!.thumbKey).toBe(item.thumbKey);

    const fake = await uploadMedia(db(), store, { data: png(), actorId: s.id });
    expect(fake.thumbKey).toBeNull();

    await deleteMedia(db(), store, { id: item.id, actorId: s.id });
    expect(store.files.has(item.key)).toBe(false);
    expect(store.files.has(item.thumbKey!)).toBe(false);
  });

  it('versi besar 1600 px hanya untuk foto lebar; ikut terhapus bersama foto', async () => {
    const s = await staff();
    const store = memoryStorage();
    const wide = await sharp({
      create: { width: 2400, height: 1600, channels: 3, background: '#2f4b6c' },
    })
      .jpeg()
      .toBuffer();
    const item = await uploadMedia(db(), store, { data: wide, actorId: s.id });
    const [row] = await db().select().from(media).where(eq(media.id, item.id));
    const large = row!.variants!.large!;
    expect(large).toEqual({ key: item.key.replace(/\.jpg$/, '-1600.webp'), width: 1600 });
    expect(store.files.has(large.key)).toBe(true);
    expect(row!.variants!.thumb!.width).toBe(480);

    await deleteMedia(db(), store, { id: item.id, actorId: s.id });
    expect([...store.files.keys()].filter((k) => k.startsWith(item.key.slice(0, -4)))).toEqual([]);
  });

  it('backfill: foto bawaan dan unggahan lama mendapat thumbnail sekali; yang tidak terbaca dilewati', async () => {
    const store = memoryStorage();
    const tag = uid();
    const real = await sharp({
      create: { width: 900, height: 600, channels: 3, background: '#85493e' },
    })
      .webp()
      .toBuffer();
    const [builtin, missing] = await db()
      .insert(media)
      .values([
        { storageKey: `foto/uji-${tag}.webp`, mime: 'image/webp', size: real.length },
        { storageKey: `foto/hilang-${tag}.webp`, mime: 'image/webp', size: 10 },
      ])
      .returning();
    const read = async (key: string) => (key === builtin!.storageKey ? real : null);
    const first = await backfillThumbnails(db(), store, read);
    expect(first.made).toBeGreaterThanOrEqual(1);
    const got = await getMedia(db(), builtin!.id);
    expect(got!.thumbKey).toBe(`media/thumb/foto-uji-${tag}-480.webp`);
    expect(store.files.has(got!.thumbKey!)).toBe(true);
    expect((await getMedia(db(), missing!.id))!.thumbKey).toBeNull();
    expect(first.failed).toContain(missing!.id);
    // Kedua kali: yang sudah punya tidak dibuat ulang; yang gagal bisa dilewati lewat `skip`.
    const before = store.files.size;
    const reads: string[] = [];
    await backfillThumbnails(
      db(),
      store,
      async (key) => {
        reads.push(key);
        return read(key);
      },
      { skip: first.failed },
    );
    expect(store.files.size).toBe(before);
    expect(reads).not.toContain(builtin!.storageKey);
    expect(reads).not.toContain(missing!.storageKey);
  });
});
