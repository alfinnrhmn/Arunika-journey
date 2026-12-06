import { and, desc, eq, sql } from 'drizzle-orm';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import type { Executor } from '../../server/db/codes';
import { pageVersions, pages, users } from '../../server/db/schema';
import { aboutFaq } from '../../content/about';
import { faqCategories, faqs as helpFaqs } from '../../content/help';
import { faqToText, parseFaqText, type FaqEntry } from './faq';

/**
 * Halaman yang bisa disunting dari dashboard (izin `konten.kelola`, diperiksa pemanggil). Setiap halaman punya kunci
 * tetap dan skema isi tetap (bukan page builder). Aturan:
 *  - Bawaan = isi di kode (src/content). Selama belum pernah diterbitkan, atau setelah "kembali ke bawaan", situs
 *    memakai bawaan.
 *  - Terbit = isi diurai dan divalidasi di server, disimpan di `pages` (status published) dan satu baris
 *    `page_versions` (nomor naik satu). Riwayat tidak pernah dihapus; memulihkan versi lama = menerbitkan teksnya
 *    sebagai versi baru.
 *  - Kembali ke bawaan = status `draft` (isi dan riwayat tetap ada). Semua perubahan satu transaksi + audit (kunci,
 *    versi, jumlah butir; bukan isi).
 */
type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export const PAGE_KEYS = ['help-faq', 'about-faq'] as const;
export type PageKey = (typeof PAGE_KEYS)[number];
export const isPageKey = (v: unknown): v is PageKey =>
  typeof v === 'string' && (PAGE_KEYS as readonly string[]).includes(v);

export interface PageSpec {
  title: string;
  /** Alamat halaman di situs. */
  path: string;
  /** Kategori FAQ yang sah; kosong = tanpa kategori. */
  categories: readonly string[];
  /** Penjelasan format untuk editor. */
  help: string;
  defaults: () => FaqEntry[];
}

const HELP_CATEGORIES = faqCategories.filter((c) => c.id !== 'all').map((c) => c.id);

export const PAGES: Record<PageKey, PageSpec> = {
  'help-faq': {
    title: 'FAQ Pusat Bantuan',
    path: '/help',
    categories: HELP_CATEGORIES,
    help: `Awali tiap pertanyaan dengan "## kategori | Pertanyaan". Kategori: ${HELP_CATEGORIES.join(', ')}. Jawaban di baris berikutnya; boleh memakai **tebal**, *miring*, dan [teks](/jalur).`,
    defaults: () => helpFaqs.map((f) => ({ category: f.category, q: f.q, a: f.a })),
  },
  'about-faq': {
    title: 'FAQ Tentang Kami',
    path: '/about',
    categories: [],
    help: 'Awali tiap pertanyaan dengan "## Pertanyaan". Jawaban di baris berikutnya, teks polos.',
    defaults: () => aboutFaq.items.map((f) => ({ q: f.q, a: f.a })),
  },
};

export class PageError extends Error {
  readonly code: 'not_found' | 'invalid_input';
  readonly detail: Record<string, unknown>;
  constructor(
    code: 'not_found' | 'invalid_input',
    message: string,
    detail: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'PageError';
    this.code = code;
    this.detail = detail;
  }
}
export const isPageError = (e: unknown): e is PageError => e instanceof PageError;

const lock = (tx: Tx, key: PageKey) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`page:${key}`}))`);

const asItems = (content: unknown): FaqEntry[] | null => {
  const items = (content as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return null;
  const ok = items.every(
    (i) =>
      i &&
      typeof i === 'object' &&
      typeof (i as FaqEntry).q === 'string' &&
      typeof (i as FaqEntry).a === 'string',
  );
  return ok ? (items as FaqEntry[]) : null;
};

/** Isi untuk situs: yang diterbitkan, atau bawaan bila belum ada. Gagal memuat = bawaan (halaman tidak boleh rusak). */
export async function publicFaq(db: Executor, key: PageKey): Promise<FaqEntry[]> {
  try {
    const [row] = await db
      .select({ content: pages.content })
      .from(pages)
      .where(and(eq(pages.key, key), eq(pages.status, 'published')));
    const items = row ? asItems(row.content) : null;
    if (items && items.length > 0) return items;
  } catch {
    /* pakai bawaan */
  }
  return PAGES[key].defaults();
}

export interface PageOverview {
  key: PageKey;
  title: string;
  path: string;
  /** true = situs memakai isi terbitan dashboard; false = bawaan. */
  custom: boolean;
  version: number | null;
  updatedAt: Date | null;
}

export async function pageOverview(db: Executor): Promise<PageOverview[]> {
  const rows = await db
    .select({
      key: pages.key,
      status: pages.status,
      updatedAt: pages.updatedAt,
      version: sql<
        number | null
      >`(select max(version) from page_versions pv where pv.page_id = "pages"."id")`,
    })
    .from(pages);
  return PAGE_KEYS.map((key) => {
    const r = rows.find((x) => x.key === key);
    return {
      key,
      title: PAGES[key].title,
      path: PAGES[key].path,
      custom: r?.status === 'published',
      version: r?.version ?? null,
      updatedAt: r?.updatedAt ?? null,
    };
  });
}

export interface PageVersionRow {
  version: number;
  createdAt: Date;
  by: string | null;
  items: number;
}

/** Teks untuk editor (terbitan terakhir, atau bawaan) dan riwayat versi, terbaru dulu. */
export async function pageDetail(db: Executor, key: PageKey) {
  const spec = PAGES[key];
  const [row] = await db.select().from(pages).where(eq(pages.key, key));
  const live = row?.status === 'published' ? asItems(row.content) : null;
  const history = row
    ? await db
        .select({
          version: pageVersions.version,
          createdAt: pageVersions.createdAt,
          by: users.name,
          content: pageVersions.content,
        })
        .from(pageVersions)
        .leftJoin(users, eq(users.id, pageVersions.createdBy))
        .where(eq(pageVersions.pageId, row.id))
        .orderBy(desc(pageVersions.version))
        .limit(30)
    : [];
  const withCat = spec.categories.length > 0;
  return {
    spec,
    custom: !!live,
    text: faqToText(live ?? spec.defaults(), withCat),
    defaultText: faqToText(spec.defaults(), withCat),
    history: history.map((h): PageVersionRow => ({
      version: h.version,
      createdAt: h.createdAt,
      by: h.by,
      items: asItems(h.content)?.length ?? 0,
    })),
  };
}

export async function versionText(
  db: Executor,
  key: PageKey,
  version: number,
): Promise<string | null> {
  const [page] = await db.select({ id: pages.id }).from(pages).where(eq(pages.key, key));
  if (!page) return null;
  const [v] = await db
    .select({ content: pageVersions.content })
    .from(pageVersions)
    .where(and(eq(pageVersions.pageId, page.id), eq(pageVersions.version, version)));
  const items = v ? asItems(v.content) : null;
  return items ? faqToText(items, PAGES[key].categories.length > 0) : null;
}

/** Terbitkan teks editor sebagai versi baru. Galat isi: PageError('invalid_input', { errors }). */
export async function publishPage(
  db: Db,
  input: { key: PageKey; text: string; actorId: string },
): Promise<{ version: number; items: number }> {
  const spec = PAGES[input.key];
  const parsed = parseFaqText(input.text, spec.categories);
  if (parsed.errors.length > 0) {
    throw new PageError('invalid_input', 'Isi belum benar', { errors: parsed.errors });
  }
  return db.transaction(async (tx) => {
    await lock(tx, input.key);
    const content = { items: parsed.items } as unknown as Record<string, unknown>;
    const now = new Date();
    let [page] = await tx.select().from(pages).where(eq(pages.key, input.key));
    if (!page) {
      [page] = await tx
        .insert(pages)
        .values({ key: input.key, content, status: 'published', publishedAt: now })
        .returning();
    } else {
      await tx
        .update(pages)
        .set({ content, status: 'published', publishedAt: now })
        .where(eq(pages.id, page.id));
    }
    const [{ next }] = (await tx
      .select({ next: sql<number>`coalesce(max(${pageVersions.version}), 0) + 1` })
      .from(pageVersions)
      .where(eq(pageVersions.pageId, page!.id))) as [{ next: number }];
    const version = Number(next);
    await tx
      .insert(pageVersions)
      .values({ pageId: page!.id, version, content, createdBy: input.actorId });
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'page.published',
      entity: 'page',
      entityId: page!.id,
      after: { key: input.key, version, items: parsed.items.length },
    });
    return { version, items: parsed.items.length };
  });
}

/** Situs kembali memakai isi bawaan; isi terakhir dan riwayat tetap tersimpan. */
export async function resetPage(db: Db, input: { key: PageKey; actorId: string }) {
  return db.transaction(async (tx) => {
    await lock(tx, input.key);
    const [page] = await tx.select().from(pages).where(eq(pages.key, input.key));
    if (!page || page.status !== 'published')
      throw new PageError('not_found', 'Halaman sudah memakai isi bawaan');
    await tx.update(pages).set({ status: 'draft' }).where(eq(pages.id, page.id));
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'page.reset',
      entity: 'page',
      entityId: page.id,
      before: { key: input.key },
    });
  });
}
