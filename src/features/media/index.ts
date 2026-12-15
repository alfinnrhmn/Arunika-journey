import {
  and,
  asc,
  count,
  desc,
  eq,
  ilike,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import type { Executor } from '../../server/db/codes';
import { uuidv7 } from '../../server/db/id';
import {
  destinations,
  documentationItems,
  media,
  tripItineraryDays,
  tripMedia,
  trips,
  users,
} from '../../server/db/schema';
import type { ObjectStorage } from '../../server/storage';
import { sniffImage } from './image';
import {
  LARGE_MIN_BYTES,
  LARGE_WIDTH,
  makeLarge,
  makeThumbnail,
  needsLarge,
  THUMB_WIDTH,
  variantKeyFor,
} from './thumb';

export { MAX_SIDE, sniffImage, type SniffedImage } from './image';
export {
  LARGE_WIDTH,
  makeLarge,
  makeThumbnail,
  needsLarge,
  photoRef,
  THUMB_WIDTH,
  thumbKeyFor,
  type PhotoRef,
} from './thumb';

type Db = ReturnType<typeof getDb>;

/**
 * Pustaka Media: foto situs yang dipakai paket trip. Aturan:
 *  - Hanya foto situs yang tampil dan bisa diubah: kunci `media/...` (unggahan, di wadah media lokal/R2) dan `foto/...`
 *    (foto bawaan di public/foto, tidak bisa dihapus dari sini). Bukti bayar (`proofs/...`) memakai tabel yang sama
 *    tetapi TIDAK PERNAH tersentuh modul ini.
 *  - Unggahan: JPEG, PNG, atau WebP, dikenali dari isi berkas, maksimal `MEDIA_MAX_BYTES`. Berkas disimpan dulu, baris
 *    dibuat sesudahnya (berkas yatim tidak berbahaya, baris tanpa berkas berbahaya).
 *  - Hapus hanya bila foto tidak dipakai di mana pun (galeri paket, itinerary, penginapan, destinasi).
 *  - Audit tanpa data pribadi; teks alt dan keterangan tidak dicatat isinya.
 */
export const MEDIA_MAX_BYTES = 5 * 1024 * 1024;
export const ALT_MAX = 200;
export const CAPTION_MAX = 300;
export const MEDIA_PAGE_SIZE = 48;

export type MediaErrorCode =
  | 'file_invalid'
  | 'file_too_large'
  | 'not_found'
  | 'in_use'
  | 'builtin'
  | 'text_invalid'
  | 'already_added';

export class MediaError extends Error {
  constructor(
    readonly code: MediaErrorCode,
    message: string,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'MediaError';
  }
}

export const isMediaError = (e: unknown): e is MediaError => e instanceof MediaError;

/** Foto situs (bukan bukti bayar) dan belum dihapus. */
const siteMedia = and(
  or(sql`${media.storageKey} like 'media/%'`, sql`${media.storageKey} like 'foto/%'`),
  isNull(media.deletedAt),
);

const cleanText = (raw: string | null | undefined, max: number, label: string) => {
  const v = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (v.length > max) throw new MediaError('text_invalid', `${label} maksimal ${max} karakter`);
  return v || null;
};

export interface MediaItem {
  id: string;
  key: string;
  mime: string;
  size: number;
  width: number | null;
  height: number | null;
  alt: string | null;
  caption: string | null;
  createdAt: Date;
  builtin: boolean;
  /** Kunci versi kecil (WebP selebar THUMB_WIDTH piksel) bila sudah dibuat; tampilan daftar memakainya. */
  thumbKey: string | null;
  /** Jumlah pemakaian (galeri paket, itinerary, penginapan, destinasi). */
  usage: number;
}

type Variants = (typeof media.$inferSelect)['variants'];
const thumbOf = (v: Variants) => v?.thumb?.key ?? null;

// Kolom ditulis lengkap ("media"."id"): di dalam subquery Drizzle merender media.id tanpa nama tabel, sehingga
// "id" akan merujuk ke kolom tabel subquery (jebakan yang sama di features/destinations).
const usageSql = sql<number>`(
  (select count(*) from trip_media tm where tm.media_id = "media"."id")
  + (select count(*) from trip_itinerary_days d where d.media_id = "media"."id")
  + (select count(*) from trip_itinerary_days d where d.lodging->>'mediaId' = "media"."id"::text)
  + (select count(*) from destinations ds where ds.hero_media_id = "media"."id")
  + (select count(*) from documentation_items di where di.media_id = "media"."id" and di.deleted_at is null)
)::int`;

const itemColumns = {
  id: media.id,
  key: media.storageKey,
  mime: media.mime,
  size: media.size,
  width: media.width,
  height: media.height,
  alt: media.alt,
  caption: media.caption,
  createdAt: media.createdAt,
  variants: media.variants,
  usage: usageSql,
};

const toItem = ({
  variants,
  ...r
}: Omit<MediaItem, 'builtin' | 'thumbKey'> & { variants: Variants }): MediaItem => ({
  ...r,
  usage: Number(r.usage),
  builtin: r.key.startsWith('foto/'),
  thumbKey: thumbOf(variants),
});

/** Daftar foto situs, terbaru dulu; `q` mencari di alt, keterangan, dan nama berkas. */
export async function listMedia(
  db: Executor,
  opts: { q?: string; page?: number; unused?: boolean } = {},
): Promise<{ items: MediaItem[]; total: number; page: number; pages: number }> {
  const q = (opts.q ?? '').trim().slice(0, 80);
  const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const where = and(
    siteMedia,
    q
      ? or(ilike(media.alt, like), ilike(media.caption, like), ilike(media.storageKey, like))
      : undefined,
    opts.unused ? sql`${usageSql} = 0` : undefined,
  );
  const [totals] = await db.select({ n: count() }).from(media).where(where);
  const total = totals?.n ?? 0;
  const pages = Math.max(1, Math.ceil(total / MEDIA_PAGE_SIZE));
  // Halaman di luar rentang (?hal=99, nilai raksasa) dipangkas ke halaman terakhir: tidak ada "Belum ada foto" palsu
  // dan offset tidak pernah melebihi jangkauan bigint.
  const wanted = Number.isFinite(opts.page) ? Math.trunc(opts.page as number) : 1;
  const page = Math.min(Math.max(1, wanted), pages);
  const rows = await db
    .select(itemColumns)
    .from(media)
    .where(where)
    .orderBy(desc(media.createdAt), desc(media.id))
    .limit(MEDIA_PAGE_SIZE)
    .offset((page - 1) * MEDIA_PAGE_SIZE);
  return { items: rows.map(toItem), total, page, pages };
}

export async function getMedia(db: Executor, id: string): Promise<MediaItem | null> {
  const [row] = await db
    .select(itemColumns)
    .from(media)
    .where(and(eq(media.id, id), siteMedia));
  return row ? toItem(row) : null;
}

/** Semua foto situs untuk pilihan di form paket (ringkas, terbaru dulu). */
export async function mediaChoices(db: Executor, limit = 300) {
  const rows = await db
    .select({ id: media.id, key: media.storageKey, alt: media.alt, variants: media.variants })
    .from(media)
    .where(siteMedia)
    .orderBy(desc(media.createdAt), desc(media.id))
    .limit(limit);
  return rows.map(({ variants, ...r }) => ({ ...r, thumbKey: thumbOf(variants) }));
}

export type MediaChoice = Awaited<ReturnType<typeof mediaChoices>>[number];

/** Id dari `ids` yang merupakan foto situs yang masih ada (bukan bukti bayar, belum dihapus). */
export async function siteMediaIds(db: Executor, ids: string[]): Promise<Set<string>> {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return new Set();
  const rows = await db
    .select({ id: media.id })
    .from(media)
    .where(and(inArray(media.id, wanted), siteMedia));
  return new Set(rows.map((r) => r.id));
}

/** Mengunggah satu foto ke wadah media lalu mencatatnya. */
export async function uploadMedia(
  db: Db,
  storage: ObjectStorage,
  input: { data: Buffer; alt?: string | null; actorId: string },
  now: Date = new Date(),
): Promise<MediaItem> {
  if (input.data.length > MEDIA_MAX_BYTES) {
    throw new MediaError('file_too_large', 'Ukuran foto maksimal 5 MB');
  }
  const image = sniffImage(input.data);
  if (!image) {
    throw new MediaError('file_invalid', 'Berkas harus foto JPG, PNG, atau WebP yang utuh');
  }
  const alt = cleanText(input.alt, ALT_MAX, 'Teks alt');
  const key = `media/${now.getUTCFullYear()}/${uuidv7(now.getTime())}.${image.ext}`;
  await storage.put(key, input.data, image.mime);
  // Versi kecil (dan besar untuk foto berat); bila gagal (mis. sharp tidak tersedia) foto asli yang dipakai.
  const variants = await storeVariants(storage, {
    key,
    data: input.data,
    width: image.width,
    current: null,
  });

  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(media)
      .values({
        storageKey: key,
        mime: image.mime,
        size: input.data.length,
        width: image.width,
        height: image.height,
        alt,
        tags: ['pustaka'],
        variants,
        uploadedBy: input.actorId,
      })
      .returning();
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'media.uploaded',
      entity: 'media',
      entityId: row!.id,
      after: {
        key,
        size: row!.size,
        width: image.width,
        height: image.height,
        variants: Object.keys(variants ?? {}),
      },
    });
    return toItem({ ...row!, key, usage: 0 });
  });
}

/**
 * Membuat versi yang belum ada (`thumb` selalu, `large` bila foto lebar atau berat) dan menyimpannya di wadah media.
 * Mengembalikan isian baru untuk digabung ke `variants`, atau null bila tidak ada yang berhasil dibuat.
 */
async function storeVariants(
  storage: ObjectStorage,
  input: { key: string; data: Buffer; width: number | null; current: Variants },
): Promise<NonNullable<Variants> | null> {
  const plan = [
    ...(input.current?.thumb ? [] : [{ name: 'thumb', width: THUMB_WIDTH, make: makeThumbnail }]),
    ...(!input.current?.large && needsLarge(input.width, input.data.length)
      ? [{ name: 'large', width: LARGE_WIDTH, make: makeLarge }]
      : []),
  ];
  const added: NonNullable<Variants> = {};
  for (const v of plan) {
    const made = await v.make(input.data);
    if (!made) continue;
    const key = variantKeyFor(input.key, v.width);
    try {
      await storage.put(key, made.data, 'image/webp');
      added[v.name] = { key, width: made.width };
    } catch (e) {
      console.error('[media] versi foto gagal disimpan:', e instanceof Error ? e.message : e);
    }
  }
  return Object.keys(added).length ? added : null;
}

/** Foto situs yang masih kurang versi: tanpa `thumb`, atau berat/lebar tanpa `large`. */
const missingVariants = sql`(
  (${media.variants} -> 'thumb') is null
  or ((${media.variants} -> 'large') is null
      and (coalesce(${media.width}, 0) > ${sql.raw(String(LARGE_WIDTH))}
           or ${media.size} > ${sql.raw(String(LARGE_MIN_BYTES))}))
)`;

/**
 * Melengkapi versi foto situs yang belum punya (unggahan lama dan foto bawaan). Isi foto dibaca lewat `read`
 * (wadah media untuk `media/...`, folder public untuk `foto/...`); foto yang tidak terbaca atau gagal diolah
 * dilewati dan id-nya dikembalikan di `failed` (pemanggil bisa melewatinya di putaran berikut lewat `skip`).
 * Idempoten.
 */
export async function backfillThumbnails(
  db: Db,
  storage: ObjectStorage,
  read: (key: string) => Promise<Buffer | null>,
  opts: { limit?: number; skip?: string[] } = {},
) {
  const skip = opts.skip ?? [];
  const rows = await db
    .select({ id: media.id, key: media.storageKey, width: media.width, variants: media.variants })
    .from(media)
    .where(and(siteMedia, missingVariants, skip.length ? notInArray(media.id, skip) : undefined))
    .orderBy(asc(media.createdAt), asc(media.id))
    .limit(opts.limit ?? 500);
  let made = 0;
  const failed: string[] = [];
  for (const r of rows) {
    const data = await read(r.key).catch(() => null);
    const added = data
      ? await storeVariants(storage, { key: r.key, data, width: r.width, current: r.variants })
      : null;
    if (!added) {
      failed.push(r.id);
      continue;
    }
    await db
      .update(media)
      .set({
        variants: sql`coalesce(${media.variants}, '{}'::jsonb) || ${JSON.stringify(added)}::jsonb`,
      })
      .where(eq(media.id, r.id));
    made += 1;
  }
  return { made, skipped: failed.length, failed };
}

/** Mengubah teks alt dan keterangan (juga untuk foto bawaan). */
export async function updateMediaText(
  db: Db,
  input: { id: string; alt: string | null; caption: string | null; actorId: string },
) {
  const alt = cleanText(input.alt, ALT_MAX, 'Teks alt');
  const caption = cleanText(input.caption, CAPTION_MAX, 'Keterangan');
  return db.transaction(async (tx) => {
    const [before] = await tx
      .select({ alt: media.alt, caption: media.caption })
      .from(media)
      .where(and(eq(media.id, input.id), siteMedia))
      .for('update');
    if (!before) throw new MediaError('not_found', 'Foto tidak ditemukan');
    if (before.alt === alt && before.caption === caption) return { changed: false };
    await tx.update(media).set({ alt, caption }).where(eq(media.id, input.id));
    const fields = [
      ...(before.alt !== alt ? ['alt'] : []),
      ...(before.caption !== caption ? ['caption'] : []),
    ];
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'media.updated',
      entity: 'media',
      entityId: input.id,
      after: { fields },
    });
    return { changed: true };
  });
}

/**
 * Menghapus foto unggahan yang tidak dipakai. Baris dihapus dalam transaksi (dikunci, pemakaian diperiksa ulang),
 * lalu berkasnya dihapus dari wadah. Gagal menghapus berkas tidak membatalkan (berkas yatim tidak berbahaya).
 */
export async function deleteMedia(
  db: Db,
  storage: ObjectStorage,
  input: { id: string; actorId: string },
) {
  const keys = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ id: media.id, key: media.storageKey, variants: media.variants })
      .from(media)
      .where(and(eq(media.id, input.id), siteMedia))
      .for('update');
    if (!row) throw new MediaError('not_found', 'Foto tidak ditemukan');
    if (row.key.startsWith('foto/')) {
      throw new MediaError('builtin', 'Foto bawaan situs tidak bisa dihapus dari sini');
    }
    const [usage] = await tx.select({ n: usageSql }).from(media).where(eq(media.id, row.id));
    if (Number(usage?.n ?? 0) > 0) {
      throw new MediaError('in_use', 'Foto masih dipakai', { usage: Number(usage!.n) });
    }
    // Dokumentasi yang sudah dihapus lunak tidak dihitung sebagai pemakaian, tetapi barisnya masih merujuk foto ini
    // (FK restrict): dibuang bersama fotonya.
    await tx
      .delete(documentationItems)
      .where(and(eq(documentationItems.mediaId, row.id), isNotNull(documentationItems.deletedAt)));
    await tx.delete(media).where(eq(media.id, row.id));
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'media.deleted',
      entity: 'media',
      entityId: row.id,
      before: { key: row.key },
    });
    return [row.key, ...Object.values(row.variants ?? {}).map((v) => v.key)];
  });
  for (const k of keys) {
    try {
      await storage.delete(k);
    } catch (e) {
      console.error('[media] berkas gagal dihapus:', e instanceof Error ? e.message : e);
    }
  }
  return { key: keys[0] };
}

// ---------------------------------------------------------------------------------------------------------------
// Galeri paket (trip_media). Foto pertama = sampul (kartu dan hero halaman trip).

export interface TripPhoto {
  mediaId: string;
  key: string;
  alt: string | null;
  position: number;
  isHero: boolean;
  thumbKey: string | null;
}

export async function tripPhotos(db: Executor, tripId: string): Promise<TripPhoto[]> {
  const rows = await db
    .select({
      mediaId: tripMedia.mediaId,
      key: media.storageKey,
      alt: media.alt,
      position: tripMedia.position,
      isHero: tripMedia.isHero,
      variants: media.variants,
    })
    .from(tripMedia)
    .innerJoin(media, eq(media.id, tripMedia.mediaId))
    .where(eq(tripMedia.tripId, tripId))
    .orderBy(asc(tripMedia.position), asc(tripMedia.id));
  return rows.map(({ variants, ...r }) => ({ ...r, thumbKey: thumbOf(variants) }));
}

/** Mengunci paket (bukan yang dihapus) agar urutan galeri tidak balapan. */
async function lockTrip(tx: Executor, tripId: string) {
  const [trip] = await tx
    .select({ id: trips.id })
    .from(trips)
    .where(and(eq(trips.id, tripId), isNull(trips.deletedAt)))
    .for('update');
  if (!trip) throw new MediaError('not_found', 'Paket tidak ditemukan');
}

/** Menulis ulang urutan 0..n-1 sesuai daftar id; yang pertama menjadi sampul. */
async function reorder(tx: Executor, tripId: string, mediaIds: string[]) {
  for (const [i, mediaId] of mediaIds.entries()) {
    await tx
      .update(tripMedia)
      .set({ position: i, isHero: i === 0 })
      .where(and(eq(tripMedia.tripId, tripId), eq(tripMedia.mediaId, mediaId)));
  }
}

export async function addTripPhoto(
  db: Db,
  input: { tripId: string; mediaId: string; actorId: string },
) {
  return db.transaction(async (tx) => {
    await lockTrip(tx, input.tripId);
    const [file] = await tx
      .select({ id: media.id })
      .from(media)
      .where(and(eq(media.id, input.mediaId), siteMedia));
    if (!file) throw new MediaError('not_found', 'Foto tidak ditemukan');
    const current = await tripPhotos(tx, input.tripId);
    if (current.some((p) => p.mediaId === input.mediaId)) {
      throw new MediaError('already_added', 'Foto sudah ada di galeri paket ini');
    }
    await tx.insert(tripMedia).values({
      tripId: input.tripId,
      mediaId: input.mediaId,
      position: current.length,
      isHero: current.length === 0,
    });
    await reorder(tx, input.tripId, [...current.map((p) => p.mediaId), input.mediaId]);
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'trip.photo_added',
      entity: 'trip',
      entityId: input.tripId,
      after: { mediaId: input.mediaId, position: current.length },
    });
  });
}

export async function setTripCover(
  db: Db,
  input: { tripId: string; mediaId: string; actorId: string },
) {
  return db.transaction(async (tx) => {
    await lockTrip(tx, input.tripId);
    const current = await tripPhotos(tx, input.tripId);
    if (!current.some((p) => p.mediaId === input.mediaId)) {
      throw new MediaError('not_found', 'Foto tidak ada di galeri paket ini');
    }
    const order = [
      input.mediaId,
      ...current.map((p) => p.mediaId).filter((m) => m !== input.mediaId),
    ];
    await reorder(tx, input.tripId, order);
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'trip.photo_cover',
      entity: 'trip',
      entityId: input.tripId,
      after: { mediaId: input.mediaId },
    });
  });
}

/** Menggeser foto satu langkah (naik = lebih awal). */
export async function moveTripPhoto(
  db: Db,
  input: { tripId: string; mediaId: string; direction: 'up' | 'down'; actorId: string },
) {
  return db.transaction(async (tx) => {
    await lockTrip(tx, input.tripId);
    const order = (await tripPhotos(tx, input.tripId)).map((p) => p.mediaId);
    const i = order.indexOf(input.mediaId);
    if (i < 0) throw new MediaError('not_found', 'Foto tidak ada di galeri paket ini');
    const j = input.direction === 'up' ? i - 1 : i + 1;
    if (j < 0 || j >= order.length) return { moved: false };
    [order[i], order[j]] = [order[j]!, order[i]!];
    await reorder(tx, input.tripId, order);
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'trip.photo_moved',
      entity: 'trip',
      entityId: input.tripId,
      after: { mediaId: input.mediaId, position: j },
    });
    return { moved: true };
  });
}

export async function removeTripPhoto(
  db: Db,
  input: { tripId: string; mediaId: string; actorId: string },
) {
  return db.transaction(async (tx) => {
    await lockTrip(tx, input.tripId);
    const [gone] = await tx
      .delete(tripMedia)
      .where(and(eq(tripMedia.tripId, input.tripId), eq(tripMedia.mediaId, input.mediaId)))
      .returning({ id: tripMedia.id });
    if (!gone) throw new MediaError('not_found', 'Foto tidak ada di galeri paket ini');
    await reorder(
      tx,
      input.tripId,
      (await tripPhotos(tx, input.tripId)).map((p) => p.mediaId),
    );
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'trip.photo_removed',
      entity: 'trip',
      entityId: input.tripId,
      before: { mediaId: input.mediaId },
    });
  });
}

/** Paket yang memakai foto ini di galerinya (untuk halaman detail foto). */
export async function mediaUsedBy(db: Executor, mediaId: string) {
  const [gallery, days, dest, docs] = await Promise.all([
    db
      .select({ id: trips.id, title: trips.title })
      .from(tripMedia)
      .innerJoin(trips, eq(trips.id, tripMedia.tripId))
      .where(eq(tripMedia.mediaId, mediaId)),
    db
      .select({ id: trips.id, title: trips.title, day: tripItineraryDays.dayNumber })
      .from(tripItineraryDays)
      .innerJoin(trips, eq(trips.id, tripItineraryDays.tripId))
      .where(
        or(
          eq(tripItineraryDays.mediaId, mediaId),
          sql`${tripItineraryDays.lodging}->>'mediaId' = ${mediaId}::text`,
        ),
      ),
    db
      .select({ id: destinations.id, name: destinations.name })
      .from(destinations)
      .where(eq(destinations.heroMediaId, mediaId)),
    db
      .select({ id: documentationItems.id, title: trips.title })
      .from(documentationItems)
      .innerJoin(trips, eq(trips.id, documentationItems.tripId))
      .where(and(eq(documentationItems.mediaId, mediaId), isNull(documentationItems.deletedAt))),
  ]);
  return { gallery, days, destinations: dest, documentation: docs };
}

/** Jumlah berkas dan total ukuran foto situs (judul halaman Pustaka Media). */
export async function mediaTotals(db: Executor) {
  const [row] = await db
    .select({ files: count(), bytes: sql<string>`coalesce(sum(${media.size}), 0)` })
    .from(media)
    .where(siteMedia);
  return { files: Number(row?.files ?? 0), bytes: Number(row?.bytes ?? 0) };
}

/** Nama staf pengunggah (null untuk foto bawaan). */
export async function mediaUploader(db: Executor, mediaId: string): Promise<string | null> {
  const [row] = await db
    .select({ name: users.name })
    .from(media)
    .innerJoin(users, eq(users.id, media.uploadedBy))
    .where(eq(media.id, mediaId));
  return row?.name ?? null;
}
