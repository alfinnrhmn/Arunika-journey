import { afterAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import { auditLogs, media, posts, postTopics, users } from '../../src/server/db/schema';
import {
  PostError,
  deletePost,
  getPostForEdit,
  listPosts,
  parsePostForm,
  savePost,
  setPostStatus,
  type PostAction,
} from '../../src/features/journal/admin';
import {
  publishedStories,
  publishedStory,
  storyForPreview,
} from '../../src/features/journal/public';
import { makeTrip } from './factories';

const db = () => getDb();
const uid = () => uuidv7().slice(-12);

afterAll(async () => {
  await closeDb();
});

const staff = async () => {
  const [u] = await db()
    .insert(users)
    .values({
      email: `jr-staf-${uid()}@uji.example`,
      name: 'Penulis Uji',
      role: 'admin_ops',
      status: 'active',
    })
    .returning();
  return u!;
};

const photo = async () => {
  const [m] = await db()
    .insert(media)
    .values({
      storageKey: `media/uji/jr-${uid()}.webp`,
      mime: 'image/webp',
      size: 1000,
      width: 1600,
      height: 1000,
      alt: 'Kabut pagi di kaldera',
    })
    .returning();
  return m!;
};

function form(fields: Record<string, string | string[]>) {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) for (const x of [v].flat()) f.append(k, x);
  return f;
}

async function ready(over: Record<string, string | string[]> = {}) {
  const cover = await photo();
  const fields = {
    judul: `Cerita Uji ${uid()}`,
    ringkasan: 'Ringkasan cerita uji.',
    sampul: cover.id,
    topik: 'alam',
    isi: `>> Pembuka.\n\n## Bagian satu\n\nParagraf isi.\n\n![Kabut](${cover.storageKey} "Keterangan")`,
    ...over,
  };
  return { cover, input: parsePostForm(form(fields)) };
}

const save = (
  actorId: string,
  input: ReturnType<typeof parsePostForm>,
  action: PostAction,
  id: string | null = null,
  now?: Date,
) => savePost(db(), { id, actorId, input, action, now });

async function issuesOf(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    if (e instanceof PostError) return e;
    throw e;
  }
  throw new Error('seharusnya gagal');
}

describe('Jurnal: tulis, terbitkan, dan tampil di situs', () => {
  it('draf tidak tampil; terbit tampil lengkap dengan topik, trip, dan isi', async () => {
    const u = await staff();
    const trip = await makeTrip({ status: 'published' });
    const { cover, input } = await ready({ topik_lain: ['budaya'], trip: [trip.id], penulis: '' });
    const id = await save(u.id, input, 'simpan');

    expect(await publishedStory(db(), input.slug)).toBeNull();
    expect((await storyForPreview(db(), id))?.publishedAt).toBeNull();

    await save(u.id, input, 'terbitkan', id);
    const story = await publishedStory(db(), input.slug);
    expect(story).not.toBeNull();
    expect(story!.topics.map((t) => t.slug)).toEqual(['alam', 'budaya']);
    expect(story!.tripSlugs).toEqual([trip.slug]);
    expect(story!.author).toBe('Penulis Uji');
    expect(story!.cover).toMatchObject({
      foto: cover.storageKey,
      alt: 'Kabut pagi di kaldera',
      width: 1600,
    });
    expect(story!.body.map((b) => b.type)).toEqual(['lead', 'heading', 'paragraph', 'image']);
    expect((await publishedStories(db())).some((s) => s.slug === input.slug)).toBe(true);

    const [row] = await db().select().from(posts).where(eq(posts.id, id));
    expect(row!.status).toBe('published');
    expect(row!.authorId).toBe(u.id);
    const firstPublished = row!.publishedAt;

    // Menyimpan ulang cerita yang sudah terbit tidak menggeser tanggal terbit.
    await save(u.id, { ...input, title: `${input.title} (revisi)` }, 'terbitkan', id);
    const [again] = await db().select().from(posts).where(eq(posts.id, id));
    expect(again!.publishedAt).toEqual(firstPublished);

    const audit = await db()
      .select({ action: auditLogs.action })
      .from(auditLogs)
      .where(eq(auditLogs.entityId, id));
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(['post.created', 'post.updated', 'post.published']),
    );
    // Audit hanya slug dan status, bukan isi.
    expect(JSON.stringify(audit)).not.toContain('Paragraf isi');
  });

  it('terbit butuh ringkasan, sampul, topik, dan isi; draf boleh kosong', async () => {
    const u = await staff();
    const input = parsePostForm(form({ judul: `Draf Kosong ${uid()}` }));
    const id = await save(u.id, input, 'simpan');
    expect(id).toBeTruthy();
    const e = await issuesOf(save(u.id, input, 'terbitkan', id));
    expect(Object.keys(e.issues).sort()).toEqual(['isi', 'ringkasan', 'sampul', 'topik']);
  });

  it('terjadwal tampil otomatis setelah waktunya lewat', async () => {
    const u = await staff();
    const now = new Date();
    const at = new Date(now.getTime() + 3600_000);
    const { input } = await ready();
    const scheduled = { ...input, publishAt: at.toISOString() };
    const id = await save(u.id, scheduled, 'jadwalkan', null, now);

    expect(await publishedStory(db(), input.slug, now)).toBeNull();
    const later = new Date(at.getTime() + 60_000);
    expect((await publishedStory(db(), input.slug, later))?.slug).toBe(input.slug);

    const list = await listPosts(db(), { tab: 'terjadwal', q: input.slug, now });
    expect(list.items.map((r) => r.id)).toEqual([id]);
    const listLater = await listPosts(db(), { tab: 'terbit', q: input.slug, now: later });
    expect(listLater.items[0]?.view).toBe('terbit');

    const past = await issuesOf(
      save(
        u.id,
        { ...input, publishAt: new Date(now.getTime() - 60_000).toISOString() },
        'jadwalkan',
        id,
        now,
      ),
    );
    expect(past.issues.jadwal).toMatch(/masa depan/);
  });

  it('hanya satu cerita pilihan', async () => {
    const u = await staff();
    const a = await ready({ pilihan: 'ya' });
    const idA = await save(u.id, a.input, 'terbitkan');
    const b = await ready({ pilihan: 'ya' });
    const idB = await save(u.id, b.input, 'terbitkan');
    const rows = await db().select({ id: posts.id }).from(posts).where(eq(posts.featured, true));
    expect(rows.map((r) => r.id)).toEqual([idB]);
    expect(idA).not.toBe(idB);
  });

  it('slug unik, rujukan diperiksa, dan foto isi harus ada di Pustaka Media', async () => {
    const u = await staff();
    const { input } = await ready();
    await save(u.id, input, 'simpan');
    const dup = await issuesOf(save(u.id, { ...input }, 'simpan'));
    expect(dup.issues.slug).toMatch(/sudah dipakai/);

    const missing = await issuesOf(
      save(
        u.id,
        { ...input, slug: `lain-${uid()}`, bodyText: '![Hilang](media/uji/tidak-ada.webp)' },
        'simpan',
      ),
    );
    expect(missing.issues.isi).toMatch(/tidak ada di Pustaka Media/);

    const unknown = await issuesOf(
      save(
        u.id,
        {
          ...input,
          slug: `lain-${uid()}`,
          primaryTopic: 'tidak-ada',
          destinationId: uuidv7(),
          tripIds: [uuidv7()],
          coverMediaId: uuidv7(),
        },
        'simpan',
      ),
    );
    expect(Object.keys(unknown.issues).sort()).toEqual(['destinasi', 'sampul', 'topik', 'trip']);
  });

  it('tarik ke draf, arsip, dan hapus menyembunyikan cerita; slug bisa dipakai lagi', async () => {
    const u = await staff();
    const { input } = await ready({ pilihan: 'ya' });
    const id = await save(u.id, input, 'terbitkan');

    await setPostStatus(db(), { id, actorId: u.id, to: 'archived' });
    expect(await publishedStory(db(), input.slug)).toBeNull();
    const [archived] = await db().select().from(posts).where(eq(posts.id, id));
    expect(archived!.featured).toBe(false);
    const same = await issuesOf(setPostStatus(db(), { id, actorId: u.id, to: 'archived' }));
    expect(same.code).toBe('invalid_state');

    await setPostStatus(db(), { id, actorId: u.id, to: 'draft' });
    expect((await getPostForEdit(db(), id))?.status).toBe('draft');

    await deletePost(db(), { id, actorId: u.id });
    expect(await getPostForEdit(db(), id)).toBeNull();
    expect(await storyForPreview(db(), id)).toBeNull();
    const gone = await issuesOf(save(u.id, input, 'simpan', id));
    expect(gone.code).toBe('post_not_found');

    // Slug cerita yang dihapus bisa dipakai cerita baru.
    const fresh = await save(u.id, input, 'simpan');
    expect(fresh).not.toBe(id);
    const topicsLeft = await db()
      .select()
      .from(postTopics)
      .where(and(eq(postTopics.postId, fresh)));
    expect(topicsLeft).toHaveLength(1);
  });

  it('form ubah memuat ulang isian, termasuk isi sebagai teks bertanda', async () => {
    const u = await staff();
    const { input } = await ready({ topik_lain: ['budaya', 'kuliner'], seo_judul: 'Judul SEO' });
    const id = await save(u.id, input, 'simpan');
    const p = await getPostForEdit(db(), id);
    expect(p).toMatchObject({
      primaryTopic: 'alam',
      extraTopics: ['budaya', 'kuliner'],
      seo: { title: 'Judul SEO' },
    });
    expect(parsePostForm(form({ judul: p!.title, isi: p!.bodyText })).bodyText).toContain(
      '## Bagian satu',
    );
  });
});
