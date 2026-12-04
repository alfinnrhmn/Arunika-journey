import { and, asc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import type { Story, Topic } from '../../content/journal';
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
import { blocksOf } from './body';

/**
 * Bacaan publik Jurnal. Cerita tampil bila tidak dihapus dan berstatus `published`, atau `scheduled` yang waktu
 * terbitnya sudah lewat (tanpa perlu penyapu terjadwal). Tanggal tampil = tanggal terbit dalam WIB.
 */
type Db = ReturnType<typeof getDb>;
type Executor = Db | Parameters<Parameters<Db['transaction']>[0]>[0];

/** Sampul pengganti bila foto sampul dihapus dari Pustaka Media. */
export const FALLBACK_COVER = 'foto/bromo-lautan-kabut.webp';

export function visiblePost(now: Date): SQL {
  return and(
    isNull(posts.deletedAt),
    or(
      eq(posts.status, 'published'),
      and(eq(posts.status, 'scheduled'), sql`${posts.publishAt} <= ${now.toISOString()}`),
    ),
  )!;
}

const coverMedia = and(eq(media.id, posts.coverMediaId), isNull(media.deletedAt));

const baseColumns = {
  id: posts.id,
  slug: posts.slug,
  title: posts.title,
  titleEm: posts.titleEm,
  excerpt: posts.excerpt,
  coverKey: media.storageKey,
  coverAlt: media.alt,
  coverWidth: media.width,
  coverHeight: media.height,
  coverCaption: posts.coverCaption,
  destSlug: destinations.slug,
  destName: destinations.name,
  authorName: posts.authorName,
  authorUser: users.name,
  note: posts.note,
  featured: posts.featured,
  seo: posts.seo,
  status: posts.status,
  /** Tanggal terbit (WIB); null bila belum terbit. */
  date: sql<string | null>`case when ${posts.status} in ('published', 'scheduled')
    then to_char(coalesce(${posts.publishedAt}, ${posts.publishAt}) at time zone 'Asia/Jakarta', 'YYYY-MM-DD') end`,
  readMinutes: sql<number>`coalesce((${posts.body}->>'readMinutes')::int, 1)`,
};

type BaseRow = {
  id: string;
  slug: string;
  title: string;
  titleEm: string | null;
  excerpt: string | null;
  coverKey: string | null;
  coverAlt: string | null;
  coverWidth: number | null;
  coverHeight: number | null;
  coverCaption: string | null;
  destSlug: string | null;
  destName: string | null;
  authorName: string | null;
  authorUser: string | null;
  note: string | null;
  featured: boolean;
  seo: { title?: string; description?: string } | null;
  date: string | null;
  readMinutes: number;
};

async function topicsOf(db: Executor, postIds: string[]): Promise<Map<string, Topic[]>> {
  const out = new Map<string, Topic[]>();
  if (postIds.length === 0) return out;
  const rows = await db
    .select({
      postId: postTopics.postId,
      slug: topics.slug,
      name: topics.name,
      position: topics.position,
      showInFilter: topics.showInFilter,
    })
    .from(postTopics)
    .innerJoin(topics, eq(topics.id, postTopics.topicId))
    .where(inArray(postTopics.postId, postIds))
    .orderBy(asc(postTopics.position));
  for (const r of rows) {
    const list = out.get(r.postId) ?? [];
    list.push({ slug: r.slug, name: r.name, position: r.position, showInFilter: r.showInFilter });
    out.set(r.postId, list);
  }
  return out;
}

function toStory(r: BaseRow, topicList: Topic[]): Story {
  const hasCover = !!r.coverKey;
  return {
    slug: r.slug,
    title: r.title,
    titleEm: r.titleEm ?? undefined,
    excerpt: r.excerpt ?? '',
    cover: {
      foto: r.coverKey ?? FALLBACK_COVER,
      alt: hasCover ? (r.coverAlt ?? '') : '',
      caption: r.coverCaption ?? undefined,
      width: hasCover ? (r.coverWidth ?? undefined) : undefined,
      height: hasCover ? (r.coverHeight ?? undefined) : undefined,
    },
    topics: topicList,
    destinasi: r.destSlug && r.destName ? { slug: r.destSlug, name: r.destName } : null,
    publishedAt: r.date,
    readMinutes: Math.max(1, Number(r.readMinutes) || 1),
    author: r.authorName?.trim() || r.authorUser || null,
    note: r.note ?? undefined,
    featured: r.featured,
    seo: r.seo ?? undefined,
    sample: false,
    body: [],
  };
}

function baseQuery(db: Executor) {
  return db
    .select(baseColumns)
    .from(posts)
    .leftJoin(media, coverMedia)
    .leftJoin(destinations, eq(destinations.id, posts.destinationId))
    .leftJoin(users, eq(users.id, posts.authorId));
}

/** Daftar topik (untuk chip filter). */
export async function journalTopics(db: Executor): Promise<Topic[]> {
  return db
    .select({
      slug: topics.slug,
      name: topics.name,
      position: topics.position,
      showInFilter: topics.showInFilter,
    })
    .from(topics)
    .orderBy(asc(topics.position), asc(topics.name));
}

/** Semua cerita yang sudah terbit (tanpa isi), untuk daftar, "Berikutnya", dan "Baca juga". */
export async function publishedStories(db: Executor, now = new Date()): Promise<Story[]> {
  const rows = await baseQuery(db).where(visiblePost(now));
  const topicMap = await topicsOf(
    db,
    rows.map((r) => r.id),
  );
  return rows.map((r) => toStory(r, topicMap.get(r.id) ?? []));
}

async function withDetail(db: Executor, row: BaseRow & { body: unknown }): Promise<Story> {
  const topicMap = await topicsOf(db, [row.id]);
  const tripRows = await db
    .select({ slug: trips.slug })
    .from(postTrips)
    .innerJoin(trips, eq(trips.id, postTrips.tripId))
    .where(eq(postTrips.postId, row.id))
    .orderBy(asc(postTrips.position));
  return {
    ...toStory(row, topicMap.get(row.id) ?? []),
    tripSlugs: tripRows.map((t) => t.slug),
    body: blocksOf(row.body),
  };
}

/** Satu cerita yang sudah terbit, lengkap dengan isi; null bila tidak ada atau belum terbit. */
export async function publishedStory(
  db: Executor,
  slug: string,
  now = new Date(),
): Promise<Story | null> {
  if (!/^[a-z0-9-]{1,120}$/.test(slug)) return null;
  const [row] = await db
    .select({ ...baseColumns, body: posts.body })
    .from(posts)
    .leftJoin(media, coverMedia)
    .leftJoin(destinations, eq(destinations.id, posts.destinationId))
    .leftJoin(users, eq(users.id, posts.authorId))
    .where(and(eq(posts.slug, slug), visiblePost(now)))
    .limit(1);
  return row ? withDetail(db, row) : null;
}

/** Cerita apa pun statusnya (pratinjau dashboard), kecuali yang dihapus. */
export async function storyForPreview(db: Executor, id: string): Promise<Story | null> {
  const [row] = await db
    .select({ ...baseColumns, body: posts.body })
    .from(posts)
    .leftJoin(media, coverMedia)
    .leftJoin(destinations, eq(destinations.id, posts.destinationId))
    .leftJoin(users, eq(users.id, posts.authorId))
    .where(and(eq(posts.id, id), isNull(posts.deletedAt)))
    .limit(1);
  return row ? withDetail(db, row) : null;
}
