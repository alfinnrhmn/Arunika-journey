import { afterAll, describe, expect, it } from 'vitest';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import { posts } from '../../src/server/db/schema';
import { STATIC_PATHS, sitemapEntries } from '../../src/features/seo';
import { makeTrip } from './factories';

afterAll(async () => {
  await closeDb();
});

const db = () => getDb();
const uniq = () => uuidv7().slice(-10);

describe('sitemapEntries', () => {
  it('memuat halaman tetap, Open Trip terbit, dan cerita tampil; tidak memuat draf, Private, terhapus, terjadwal', async () => {
    const now = new Date('2031-06-10T05:00:00Z');
    const open = await makeTrip({ slug: `sm-open-${uniq()}`, status: 'published' });
    const draft = await makeTrip({ slug: `sm-draf-${uniq()}`, status: 'draft' });
    const priv = await makeTrip({
      slug: `sm-priv-${uniq()}`,
      type: 'private',
      status: 'published',
    });
    const gone = await makeTrip({
      slug: `sm-hapus-${uniq()}`,
      status: 'published',
      deletedAt: new Date(),
    });
    const post = (slug: string, over: Partial<typeof posts.$inferInsert>) =>
      db()
        .insert(posts)
        .values({ slug, title: slug, ...over });
    const pub = `sm-cerita-${uniq()}`;
    const later = `sm-nanti-${uniq()}`;
    const past = `sm-lewat-${uniq()}`;
    const dr = `sm-draf-cerita-${uniq()}`;
    const del = `sm-hapus-cerita-${uniq()}`;
    await post(pub, { status: 'published' });
    await post(later, { status: 'scheduled', publishAt: new Date('2031-07-01T00:00:00Z') });
    await post(past, { status: 'scheduled', publishAt: new Date('2031-06-01T00:00:00Z') });
    await post(dr, { status: 'draft' });
    await post(del, { status: 'published', deletedAt: new Date() });

    const paths = (await sitemapEntries(db(), now)).map((e) => e.path);
    for (const p of STATIC_PATHS) expect(paths).toContain(p);
    expect(paths).toContain(`/trips/${open.slug}`);
    expect(paths).toContain(`/journal/${pub}`);
    expect(paths).toContain(`/journal/${past}`);
    for (const slug of [draft.slug, priv.slug, gone.slug]) {
      expect(paths).not.toContain(`/trips/${slug}`);
    }
    for (const slug of [later, dr, del]) expect(paths).not.toContain(`/journal/${slug}`);
    expect(new Set(paths).size).toBe(paths.length);
  });
});
