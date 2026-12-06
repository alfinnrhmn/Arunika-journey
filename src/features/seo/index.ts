import { and, eq, isNull } from 'drizzle-orm';
import type { getDb } from '../../server/db';
import { posts, trips } from '../../server/db/schema';
import { LEGAL_DOCS } from '../legal';
import { visiblePost } from '../journal/public';

/**
 * robots.txt dan sitemap.xml. Alamat situs diambil dari `PUBLIC_SITE_URL` (alamat pasti di balik proxy), bukan
 * ditebak dari permintaan, kecuali variabel itu kosong (pengembangan lokal). Sitemap hanya memuat halaman publik yang
 * boleh diindeks: bukan dashboard, booking, status pesanan, proposal, ulasan, dan halaman bertoken lain.
 */
type Db = ReturnType<typeof getDb>;

export function siteOrigin(env: { PUBLIC_SITE_URL?: string }, requestUrl: URL): string {
  const raw = env.PUBLIC_SITE_URL?.trim();
  try {
    return new URL(raw || requestUrl.origin).origin;
  } catch {
    return requestUrl.origin;
  }
}

/** Halaman tetap yang boleh diindeks. */
export const STATIC_PATHS = [
  '/',
  '/trips',
  '/private-trip',
  '/private-trip/request',
  '/dokumentasi',
  '/about',
  '/contact',
  '/help',
  '/journal',
  '/legal/legalitas',
  ...Object.values(LEGAL_DOCS).map((d) => `/legal/${d.slug}`),
] as const;

/** Jalur yang tidak boleh dirayapi (berisi data pribadi atau bertoken). */
export const DISALLOWED_PATHS = [
  '/dashboard',
  '/booking',
  '/pesanan',
  '/cek-status',
  '/private-trip/proposal',
  '/private-trip/request/konfirmasi',
  '/ulasan',
  '/beri-tahu',
  '/healthz',
  '/readyz',
] as const;

export function robotsTxt(origin: string): string {
  return [
    'User-agent: *',
    ...DISALLOWED_PATHS.map((p) => `Disallow: ${p}`),
    '',
    `Sitemap: ${origin}/sitemap.xml`,
    '',
  ].join('\n');
}

export interface SitemapEntry {
  path: string;
  lastmod?: Date | null;
}

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function buildSitemap(origin: string, entries: readonly SitemapEntry[]): string {
  const seen = new Set<string>();
  const urls = entries
    .filter((e) => (seen.has(e.path) ? false : (seen.add(e.path), true)))
    .map((e) => {
      const lastmod =
        e.lastmod && !Number.isNaN(e.lastmod.getTime())
          ? `<lastmod>${e.lastmod.toISOString().slice(0, 10)}</lastmod>`
          : '';
      return `<url><loc>${esc(origin + e.path)}</loc>${lastmod}</url>`;
    });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`;
}

/** Halaman tetap + Open Trip terbit + cerita Jurnal yang sudah tampil. */
export async function sitemapEntries(db: Db, now = new Date()): Promise<SitemapEntry[]> {
  const [tripRows, postRows] = await Promise.all([
    db
      .select({ slug: trips.slug, updatedAt: trips.updatedAt })
      .from(trips)
      .where(and(eq(trips.type, 'open'), eq(trips.status, 'published'), isNull(trips.deletedAt))),
    db.select({ slug: posts.slug, updatedAt: posts.updatedAt }).from(posts).where(visiblePost(now)),
  ]);
  return [
    ...STATIC_PATHS.map((path) => ({ path })),
    ...tripRows.map((t) => ({
      path: `/trips/${encodeURIComponent(t.slug)}`,
      lastmod: t.updatedAt,
    })),
    ...postRows.map((p) => ({
      path: `/journal/${encodeURIComponent(p.slug)}`,
      lastmod: p.updatedAt,
    })),
  ];
}
