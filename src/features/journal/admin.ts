import { and, asc, count, desc, eq, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import {
  destinations,
  media,
  posts,
  postTopics,
  postTrips,
  topics,
  trips,
  users,
} from '../../server/db/schema';
import { slugify } from '../destinations/admin';
import { formatDuration, formatRupiah } from '../../lib/format';
import { seatLabel } from '../schedules/seats';
import { listOpenTrips } from '../trips/queries';
import { mediaChoices, siteMediaIds } from '../media';
import { blocksOf, bodyImageKeys, bodyToText, parseBody, readMinutesOf, storedBody } from './body';

/**
 * Jurnal di dashboard (izin `konten.kelola`, diperiksa pemanggil): daftar, tulis/ubah, terbitkan sekarang, jadwalkan,
 * tarik ke draf, arsipkan, dan hapus (lunak). Semua keputusan di sini; form hanya mengirim isian. Audit hanya memuat
 * slug dan status, bukan isi.
 *
 * Status: `draft` (tidak tampil), `scheduled` (tampil otomatis begitu `publish_at` lewat), `published`, `archived`
 * (tidak tampil, disimpan). Menyimpan cerita yang sudah terbit langsung mengubah halaman publiknya.
 */
type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type Executor = Db | Tx;

export type PostErrorCode = 'invalid_input' | 'post_not_found' | 'invalid_state';
export class PostError extends Error {
  readonly code: PostErrorCode;
  readonly issues: Record<string, string>;
  constructor(code: PostErrorCode, message: string, issues: Record<string, string> = {}) {
    super(message);
    this.name = 'PostError';
    this.code = code;
    this.issues = issues;
  }
}
export const isPostError = (e: unknown): e is PostError => e instanceof PostError;

export const LIMITS = {
  title: 160,
  titleEm: 60,
  slug: 120,
  excerpt: 300,
  caption: 200,
  author: 80,
  note: 200,
  seoTitle: 70,
  seoDescription: 160,
  extraTopics: 2,
  trips: 3,
} as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DATETIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

/** Isian form yang sudah dirapikan (belum diperiksa ke database). */
export interface PostInput {
  title: string;
  titleEm: string;
  slug: string;
  excerpt: string;
  coverMediaId: string | null;
  coverCaption: string;
  primaryTopic: string;
  extraTopics: string[];
  destinationId: string | null;
  authorName: string;
  note: string;
  featured: boolean;
  tripIds: string[];
  bodyText: string;
  seoTitle: string;
  seoDescription: string;
  /** Waktu terbit terjadwal (ISO), dari kolom tanggal-jam WIB. */
  publishAt: string | null;
}

export type PostAction = 'simpan' | 'terbitkan' | 'jadwalkan';

/** "2026-12-10T08:30" (WIB) -> Date; null bila bentuknya salah atau tanggalnya tidak ada. */
export function wibDateTime(value: string): Date | null {
  const m = DATETIME.exec(value.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi] = m.map(Number) as number[];
  const utc = Date.UTC(y!, mo! - 1, d!, h! - 7, mi!);
  const back = new Date(utc + 7 * 3600_000);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo! - 1 || back.getUTCDate() !== d)
    return null;
  if (h! > 23 || mi! > 59) return null;
  return new Date(utc);
}

/** Date -> "2026-12-10T08:30" (WIB) untuk kolom tanggal-jam. */
export function toWibInput(date: Date | null): string {
  if (!date) return '';
  return new Date(date.getTime() + 7 * 3600_000).toISOString().slice(0, 16);
}

type FormLike = { get(name: string): unknown; getAll(name: string): unknown[] };

/** Membaca form mentah (FormData) menjadi `PostInput`, atau melempar `invalid_input` dengan pesan per bidang. */
export function parsePostForm(form: FormLike): PostInput {
  const str = (k: string, max: number) => {
    const v = form.get(k);
    return typeof v === 'string' ? v.trim().slice(0, max + 1) : '';
  };
  const issues: Record<string, string> = {};
  const title = str('judul', LIMITS.title).replace(/\s+/g, ' ');
  if (title.length < 3) issues.judul = 'Tulis judul post (minimal 3 karakter).';
  else if (title.length > LIMITS.title) issues.judul = `Judul maksimal ${LIMITS.title} karakter.`;

  const titleEm = str('miring', LIMITS.titleEm);
  if (titleEm && !title.includes(titleEm))
    issues.miring = 'Kata miring harus persis ada di dalam judul.';
  else if (titleEm.length > LIMITS.titleEm) issues.miring = `Maksimal ${LIMITS.titleEm} karakter.`;

  const slugRaw = str('slug', LIMITS.slug).toLowerCase();
  const slug = slugRaw || slugify(title).slice(0, LIMITS.slug).replace(/-+$/g, '');
  if (!slug || !SLUG.test(slug) || slug.length > LIMITS.slug) {
    issues.slug = 'Slug hanya huruf kecil, angka, dan tanda hubung, mis. fajar-di-bromo.';
  }

  const excerpt = str('ringkasan', LIMITS.excerpt);
  if (excerpt.length > LIMITS.excerpt)
    issues.ringkasan = `Ringkasan maksimal ${LIMITS.excerpt} karakter.`;

  const cover = str('sampul', 40);
  if (cover && !UUID.test(cover)) issues.sampul = 'Pilih foto sampul dari daftar.';
  const coverCaption = str('keterangan_sampul', LIMITS.caption);
  if (coverCaption.length > LIMITS.caption)
    issues.keterangan_sampul = `Maksimal ${LIMITS.caption} karakter.`;

  const primaryTopic = str('topik', 60);
  const extraTopics = [
    ...new Set(
      form
        .getAll('topik_lain')
        .filter((v): v is string => typeof v === 'string')
        .map((v) => v.trim())
        .filter((v) => v && v !== primaryTopic),
    ),
  ];
  if (extraTopics.length > LIMITS.extraTopics) {
    issues.topik_lain = `Pilih paling banyak ${LIMITS.extraTopics} topik tambahan.`;
  }
  if (!primaryTopic && extraTopics.length > 0) issues.topik = 'Pilih topik utama lebih dulu.';

  const dest = str('destinasi', 40);
  if (dest && !UUID.test(dest)) issues.destinasi = 'Pilih destinasi dari daftar.';

  const authorName = str('penulis', LIMITS.author);
  if (authorName.length > LIMITS.author) issues.penulis = `Maksimal ${LIMITS.author} karakter.`;
  const note = str('catatan', LIMITS.note);
  if (note.length > LIMITS.note) issues.catatan = `Maksimal ${LIMITS.note} karakter.`;

  const tripIds = [
    ...new Set(
      form.getAll('trip').filter((v): v is string => typeof v === 'string' && UUID.test(v)),
    ),
  ];
  if (tripIds.length > LIMITS.trips)
    issues.trip = `Pilih paling banyak ${LIMITS.trips} trip terkait.`;

  const bodyRaw = form.get('isi');
  const bodyText = typeof bodyRaw === 'string' ? bodyRaw.slice(0, 70_000) : '';
  const parsed = parseBody(bodyText);
  if (parsed.errors.length > 0) issues.isi = parsed.errors.slice(0, 5).join(' ');

  const seoTitle = str('seo_judul', LIMITS.seoTitle);
  if (seoTitle.length > LIMITS.seoTitle) issues.seo_judul = `Maksimal ${LIMITS.seoTitle} karakter.`;
  const seoDescription = str('seo_deskripsi', LIMITS.seoDescription);
  if (seoDescription.length > LIMITS.seoDescription) {
    issues.seo_deskripsi = `Maksimal ${LIMITS.seoDescription} karakter.`;
  }

  const jadwal = str('jadwal', 20);
  const at = jadwal ? wibDateTime(jadwal) : null;
  if (jadwal && !at) issues.jadwal = 'Tanggal dan jam terbit belum benar.';

  const input: PostInput = {
    title,
    titleEm,
    slug,
    excerpt,
    coverMediaId: cover || null,
    coverCaption,
    primaryTopic,
    extraTopics,
    destinationId: dest || null,
    authorName,
    note,
    featured: form.get('pilihan') === 'ya',
    tripIds,
    bodyText,
    seoTitle,
    seoDescription,
    publishAt: at ? at.toISOString() : null,
  };
  if (Object.keys(issues).length > 0) {
    throw new PostError('invalid_input', 'Isian belum valid', issues);
  }
  return input;
}

/** Memeriksa rujukan ke database dan syarat terbit; mengembalikan id topik berurutan dan blok isi. */
async function resolve(tx: Tx, id: string | null, input: PostInput, action: PostAction, now: Date) {
  const issues: Record<string, string> = {};
  const blocks = parseBody(input.bodyText).blocks;

  const [taken] = await tx
    .select({ id: posts.id })
    .from(posts)
    .where(id ? and(eq(posts.slug, input.slug), ne(posts.id, id)) : eq(posts.slug, input.slug))
    .limit(1);
  if (taken) issues.slug = 'Slug sudah dipakai post lain.';

  const wantedTopics = [input.primaryTopic, ...input.extraTopics].filter(Boolean);
  const topicRows = wantedTopics.length
    ? await tx
        .select({ id: topics.id, slug: topics.slug })
        .from(topics)
        .where(inArray(topics.slug, wantedTopics))
    : [];
  const topicIds = wantedTopics.map((s) => topicRows.find((t) => t.slug === s)?.id);
  if (topicIds.some((t) => !t)) issues.topik = 'Topik tidak dikenal. Muat ulang halaman.';

  if (input.coverMediaId) {
    const ok = await siteMediaIds(tx, [input.coverMediaId]);
    if (!ok.has(input.coverMediaId)) issues.sampul = 'Foto sampul tidak ada lagi di Pustaka Media.';
  }
  if (input.destinationId) {
    const [d] = await tx
      .select({ id: destinations.id })
      .from(destinations)
      .where(and(eq(destinations.id, input.destinationId), isNull(destinations.deletedAt)))
      .limit(1);
    if (!d) issues.destinasi = 'Destinasi tidak ditemukan.';
  }
  if (input.tripIds.length) {
    const rows = await tx
      .select({ id: trips.id })
      .from(trips)
      .where(and(inArray(trips.id, input.tripIds), isNull(trips.deletedAt)));
    if (rows.length !== input.tripIds.length)
      issues.trip = 'Ada trip terkait yang tidak ditemukan.';
  }
  const keys = bodyImageKeys(blocks);
  if (keys.length) {
    const rows = await tx
      .select({ key: media.storageKey })
      .from(media)
      .where(and(inArray(media.storageKey, keys), isNull(media.deletedAt)));
    const found = new Set(rows.map((r) => r.key));
    const missing = keys.filter((k) => !found.has(k));
    if (missing.length) {
      issues.isi = `Foto tidak ada di Pustaka Media: ${missing.slice(0, 3).join(', ')}.`;
    }
  }

  if (action !== 'simpan') {
    if (!input.excerpt) issues.ringkasan = 'Ringkasan wajib diisi sebelum terbit.';
    if (!input.coverMediaId) issues.sampul = 'Pilih foto sampul sebelum terbit.';
    if (!input.primaryTopic) issues.topik = 'Pilih topik utama sebelum terbit.';
    if (blocks.length === 0) issues.isi = 'Isi post masih kosong.';
  }
  if (action === 'jadwalkan') {
    if (!input.publishAt) issues.jadwal = 'Isi tanggal dan jam terbit.';
    else if (new Date(input.publishAt) <= now) issues.jadwal = 'Waktu terbit harus di masa depan.';
  }
  if (Object.keys(issues).length > 0)
    throw new PostError('invalid_input', 'Isian belum valid', issues);
  return { topicIds: topicIds as string[], blocks };
}

/**
 * Membuat (`id` null) atau mengubah cerita, lalu (opsional) menerbitkan atau menjadwalkannya, dalam satu transaksi.
 * Cerita pilihan hanya satu: memilih cerita ini melepas pilihan sebelumnya. Mengembalikan id cerita.
 */
export async function savePost(
  db: Db,
  args: { id: string | null; actorId: string; input: PostInput; action: PostAction; now?: Date },
): Promise<string> {
  const now = args.now ?? new Date();
  const { input, action } = args;
  return db.transaction(async (tx) => {
    let current: { status: string; publishedAt: Date | null; slug: string } | null = null;
    if (args.id) {
      const [row] = await tx
        .select({ status: posts.status, publishedAt: posts.publishedAt, slug: posts.slug })
        .from(posts)
        .where(and(eq(posts.id, args.id), isNull(posts.deletedAt)))
        .for('update')
        .limit(1);
      if (!row) throw new PostError('post_not_found', 'Post tidak ditemukan');
      current = row;
    }
    const { topicIds, blocks } = await resolve(tx, args.id, input, action, now);

    if (action === 'jadwalkan' && current?.status === 'published') {
      throw new PostError(
        'invalid_state',
        'Post sudah terbit. Tarik ke draf dulu bila ingin menjadwalkannya ulang.',
      );
    }
    const status =
      action === 'terbitkan'
        ? 'published'
        : action === 'jadwalkan'
          ? 'scheduled'
          : ((current?.status as 'draft' | 'scheduled' | 'published' | 'archived' | undefined) ??
            'draft');
    const publishedAt =
      action === 'terbitkan'
        ? (current?.publishedAt ?? now)
        : action === 'jadwalkan'
          ? null
          : undefined;
    const publishAt =
      action === 'jadwalkan'
        ? new Date(input.publishAt!)
        : action === 'terbitkan'
          ? null
          : undefined;

    if (input.featured) {
      await tx
        .update(posts)
        .set({ featured: false, updatedAt: now })
        .where(and(eq(posts.featured, true), args.id ? ne(posts.id, args.id) : sql`true`));
    }

    const values = {
      slug: input.slug,
      title: input.title,
      titleEm: input.titleEm || null,
      excerpt: input.excerpt || null,
      body: storedBody(blocks),
      coverMediaId: input.coverMediaId,
      coverCaption: input.coverCaption || null,
      authorName: input.authorName || null,
      topicId: topicIds[0] ?? null,
      destinationId: input.destinationId,
      note: input.note || null,
      featured: input.featured,
      seo:
        input.seoTitle || input.seoDescription
          ? {
              ...(input.seoTitle ? { title: input.seoTitle } : {}),
              ...(input.seoDescription ? { description: input.seoDescription } : {}),
            }
          : null,
      status,
      ...(publishedAt !== undefined ? { publishedAt } : {}),
      ...(publishAt !== undefined ? { publishAt } : {}),
      updatedAt: now,
    };

    let id = args.id;
    if (id) {
      await tx.update(posts).set(values).where(eq(posts.id, id));
      await tx.delete(postTopics).where(eq(postTopics.postId, id));
      await tx.delete(postTrips).where(eq(postTrips.postId, id));
    } else {
      const [row] = await tx
        .insert(posts)
        .values({ ...values, authorId: args.actorId, createdAt: now })
        .returning({ id: posts.id });
      id = row!.id;
    }
    if (topicIds.length) {
      await tx
        .insert(postTopics)
        .values(topicIds.map((topicId, position) => ({ postId: id!, topicId, position })));
    }
    if (input.tripIds.length) {
      await tx
        .insert(postTrips)
        .values(input.tripIds.map((tripId, position) => ({ postId: id!, tripId, position })));
    }

    await writeAudit(tx, {
      actorId: args.actorId,
      action: args.id ? 'post.updated' : 'post.created',
      entity: 'post',
      entityId: id,
      before: current ? { slug: current.slug, status: current.status } : undefined,
      after: { slug: input.slug, status },
    });
    if (action !== 'simpan' && current?.status !== status) {
      await writeAudit(tx, {
        actorId: args.actorId,
        action: action === 'terbitkan' ? 'post.published' : 'post.scheduled',
        entity: 'post',
        entityId: id,
        after: { slug: input.slug, ...(publishAt ? { publishAt: publishAt.toISOString() } : {}) },
      });
    }
    return id;
  });
}

/** Tarik ke draf atau arsipkan. Status yang sama ditolak `invalid_state`. */
export async function setPostStatus(
  db: Db,
  args: { id: string; actorId: string; to: 'draft' | 'archived'; now?: Date },
) {
  const now = args.now ?? new Date();
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ status: posts.status, slug: posts.slug })
      .from(posts)
      .where(and(eq(posts.id, args.id), isNull(posts.deletedAt)))
      .for('update')
      .limit(1);
    if (!row) throw new PostError('post_not_found', 'Post tidak ditemukan');
    if (row.status === args.to) throw new PostError('invalid_state', 'Status post sudah berubah');
    await tx
      .update(posts)
      .set({
        status: args.to,
        publishAt: null,
        // Cerita yang diarsipkan atau ditarik tidak lagi menjadi cerita pilihan.
        featured: false,
        updatedAt: now,
      })
      .where(eq(posts.id, args.id));
    await writeAudit(tx, {
      actorId: args.actorId,
      action: args.to === 'archived' ? 'post.archived' : 'post.unpublished',
      entity: 'post',
      entityId: args.id,
      before: { slug: row.slug, status: row.status },
      after: { slug: row.slug, status: args.to },
    });
  });
}

/** Hapus lunak. Slug dilepas (diberi akhiran) agar bisa dipakai cerita baru. */
export async function deletePost(db: Db, args: { id: string; actorId: string; now?: Date }) {
  const now = args.now ?? new Date();
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ status: posts.status, slug: posts.slug })
      .from(posts)
      .where(and(eq(posts.id, args.id), isNull(posts.deletedAt)))
      .for('update')
      .limit(1);
    if (!row) throw new PostError('post_not_found', 'Post tidak ditemukan');
    const freed = `${row.slug.slice(0, 90)}-dihapus-${args.id.slice(-8)}`;
    await tx
      .update(posts)
      .set({ deletedAt: now, featured: false, slug: freed, updatedAt: now })
      .where(eq(posts.id, args.id));
    await writeAudit(tx, {
      actorId: args.actorId,
      action: 'post.deleted',
      entity: 'post',
      entityId: args.id,
      before: { slug: row.slug, status: row.status },
    });
  });
}

// ------------------------------------------------------------------------------------------------
// Daftar dan form

export const POST_TABS = ['semua', 'terbit', 'terjadwal', 'draf', 'arsip'] as const;
export type PostTab = (typeof POST_TABS)[number];
export const POST_TAB_LABEL: Record<PostTab, string> = {
  semua: 'Semua',
  terbit: 'Terbit',
  terjadwal: 'Terjadwal',
  draf: 'Draf',
  arsip: 'Arsip',
};
export const parsePostTab = (v: string | null): PostTab =>
  (POST_TABS as readonly string[]).includes(v ?? '') ? (v as PostTab) : 'semua';

/** Status tampilan: terjadwal yang waktunya sudah lewat dianggap terbit. */
export type PostView = 'terbit' | 'terjadwal' | 'draf' | 'arsip';
export const POST_VIEW_LABEL: Record<PostView, string> = {
  terbit: 'Terbit',
  terjadwal: 'Terjadwal',
  draf: 'Draf',
  arsip: 'Arsip',
};
export function postView(status: string, publishAt: Date | null, now: Date): PostView {
  if (status === 'published') return 'terbit';
  if (status === 'scheduled') return publishAt && publishAt <= now ? 'terbit' : 'terjadwal';
  if (status === 'archived') return 'arsip';
  return 'draf';
}

function tabCondition(tab: PostTab, now: Date): SQL | undefined {
  const due = sql`${posts.publishAt} <= ${now.toISOString()}`;
  switch (tab) {
    case 'terbit':
      return or(eq(posts.status, 'published'), and(eq(posts.status, 'scheduled'), due));
    case 'terjadwal':
      return and(eq(posts.status, 'scheduled'), sql`${posts.publishAt} > ${now.toISOString()}`);
    case 'draf':
      return eq(posts.status, 'draft');
    case 'arsip':
      return eq(posts.status, 'archived');
    default:
      return undefined;
  }
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, '\\$&');

export async function listPosts(
  db: Executor,
  filters: {
    tab?: PostTab;
    q?: string;
    /** Slug topik (utama atau tambahan). */
    topic?: string;
    page?: number;
    pageSize?: number;
    now?: Date;
  } = {},
) {
  const now = filters.now ?? new Date();
  const tab = filters.tab ?? 'semua';
  const pageSize = Math.min(Math.max(filters.pageSize ?? 20, 1), 100);
  const text = (filters.q ?? '').trim().slice(0, 80);
  const search = text
    ? or(
        sql`${posts.title} ilike ${`%${escapeLike(text)}%`}`,
        sql`${posts.slug} ilike ${`%${escapeLike(text)}%`}`,
      )
    : undefined;
  // Nama tabel ditulis lengkap: Drizzle membuang awalan tabel pada subquery berkorelasi.
  const byTopic = filters.topic
    ? sql`exists (select 1 from post_topics pt join topics t on t.id = pt.topic_id where pt.post_id = "posts"."id" and t.slug = ${filters.topic})`
    : undefined;
  const base = and(isNull(posts.deletedAt), search, byTopic);
  const where = and(base, tabCondition(tab, now));

  const [totalRow] = await db.select({ n: count() }).from(posts).where(where);
  const total = Number(totalRow?.n ?? 0);
  const lastPage = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(Math.trunc(filters.page ?? 1) || 1, 1), lastPage);

  const items = await db
    .select({
      id: posts.id,
      slug: posts.slug,
      title: posts.title,
      status: posts.status,
      featured: posts.featured,
      publishAt: posts.publishAt,
      publishedAt: posts.publishedAt,
      updatedAt: posts.updatedAt,
      topicName: topics.name,
      topicNames: sql<
        string[]
      >`array(select t.name from post_topics pt join topics t on t.id = pt.topic_id where pt.post_id = "posts"."id" order by pt.position)`,
      authorName: posts.authorName,
      authorUser: users.name,
      body: posts.body,
      destinationName: destinations.name,
      coverKey: sql<
        string | null
      >`coalesce(${media.variants}->'thumb'->>'key', ${media.storageKey})`,
    })
    .from(posts)
    .leftJoin(topics, eq(topics.id, posts.topicId))
    .leftJoin(users, eq(users.id, posts.authorId))
    .leftJoin(destinations, eq(destinations.id, posts.destinationId))
    .leftJoin(media, eq(media.id, posts.coverMediaId))
    .where(where)
    .orderBy(desc(posts.updatedAt), desc(posts.id))
    .limit(pageSize)
    .offset((page - 1) * pageSize);

  const counts = {} as Record<PostTab, number>;
  for (const t of POST_TABS) {
    const [row] = await db
      .select({ n: count() })
      .from(posts)
      .where(and(base, tabCondition(t, now)));
    counts[t] = Number(row?.n ?? 0);
  }
  return {
    items: items.map(({ body, ...r }) => ({
      ...r,
      readMinutes: readMinutesOf(blocksOf(body)),
      view: postView(r.status, r.publishAt, now),
    })),
    total,
    page,
    pageSize,
    counts,
  };
}

/** Nilai form dari cerita yang ada (atau null bila tidak ada / dihapus). */
export async function getPostForEdit(db: Executor, id: string) {
  if (!UUID.test(id)) return null;
  const [row] = await db
    .select({
      id: posts.id,
      slug: posts.slug,
      title: posts.title,
      titleEm: posts.titleEm,
      excerpt: posts.excerpt,
      body: posts.body,
      coverMediaId: posts.coverMediaId,
      coverCaption: posts.coverCaption,
      authorName: posts.authorName,
      authorUser: users.name,
      destinationId: posts.destinationId,
      note: posts.note,
      featured: posts.featured,
      seo: posts.seo,
      status: posts.status,
      publishAt: posts.publishAt,
      publishedAt: posts.publishedAt,
      createdAt: posts.createdAt,
      updatedAt: posts.updatedAt,
    })
    .from(posts)
    .leftJoin(users, eq(users.id, posts.authorId))
    .where(and(eq(posts.id, id), isNull(posts.deletedAt)))
    .limit(1);
  if (!row) return null;
  const topicRows = await db
    .select({ slug: topics.slug })
    .from(postTopics)
    .innerJoin(topics, eq(topics.id, postTopics.topicId))
    .where(eq(postTopics.postId, id))
    .orderBy(asc(postTopics.position));
  const tripRows = await db
    .select({ id: postTrips.tripId })
    .from(postTrips)
    .where(eq(postTrips.postId, id))
    .orderBy(asc(postTrips.position));
  const [primary = '', ...extra] = topicRows.map((t) => t.slug);
  return {
    ...row,
    primaryTopic: primary,
    extraTopics: extra,
    tripIds: tripRows.map((t) => t.id),
    bodyText: bodyToText(blocksOf(row.body)),
  };
}

export type PostForEdit = NonNullable<Awaited<ReturnType<typeof getPostForEdit>>>;

/** Pilihan untuk form: topik, destinasi, trip, dan foto Pustaka Media. */
export async function postFormOptions(db: Executor) {
  const [topicList, destList, tripList, photos, open] = await Promise.all([
    db
      .select({ slug: topics.slug, name: topics.name })
      .from(topics)
      .orderBy(asc(topics.position), asc(topics.name)),
    db
      .select({ id: destinations.id, name: destinations.name })
      .from(destinations)
      .where(isNull(destinations.deletedAt))
      .orderBy(asc(destinations.name)),
    db
      .select({
        id: trips.id,
        title: trips.title,
        status: trips.status,
        durationDays: trips.durationDays,
        nights: trips.nights,
        basePrice: trips.basePrice,
      })
      .from(trips)
      .where(isNull(trips.deletedAt))
      .orderBy(asc(trips.title)),
    mediaChoices(db),
    listOpenTrips(db, { limit: 500 }),
  ]);
  const next = new Map(open.items.map((t) => [t.id, t.next]));
  return {
    topics: topicList,
    destinations: destList,
    // `detail` dan `seats` dipakai kartu trip di editor (sama dengan kartu di akhir artikel).
    trips: tripList.map(({ durationDays, nights, basePrice, ...t }) => ({
      ...t,
      detail: `Open Trip · ${formatDuration(durationDays, nights)}${basePrice === null ? '' : ` · ${formatRupiah(basePrice)} per orang`}`,
      seats: next.get(t.id) ? seatLabel(next.get(t.id)!.seatsLeft) : '',
    })),
    photos,
  };
}

/** Topik beserta jumlah cerita (panel Topik di daftar Jurnal). */
export async function topicOverview(db: Executor) {
  const rows = await db
    .select({
      slug: topics.slug,
      name: topics.name,
      showInFilter: topics.showInFilter,
      stories: sql<number>`(select count(*) from post_topics pt join posts p on p.id = pt.post_id where pt.topic_id = "topics"."id" and p.deleted_at is null)::int`,
    })
    .from(topics)
    .orderBy(asc(topics.position), asc(topics.name));
  return rows.map((r) => ({ ...r, stories: Number(r.stories) }));
}
