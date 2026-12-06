import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import { auditLogs, pageVersions, pages, users } from '../../src/server/db/schema';
import {
  PAGES,
  isPageError,
  pageDetail,
  pageOverview,
  publicFaq,
  publishPage,
  resetPage,
  versionText,
} from '../../src/features/pages';

afterAll(async () => {
  await closeDb();
});

const db = () => getDb();
const code = (e: unknown) => (isPageError(e) ? e.code : 'bukan-PageError');
const fail = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e,
  );

beforeAll(async () => {
  // Basis uji sekali pakai: mulai dari keadaan "belum pernah diterbitkan".
  await db()
    .delete(pages)
    .where(inArray(pages.key, ['help-faq', 'about-faq']));
});

async function actor() {
  const [u] = await db()
    .insert(users)
    .values({
      email: `hal-${uuidv7().slice(-10)}@uji.example`,
      name: 'Staf Konten',
      role: 'admin_ops',
      status: 'active',
    })
    .returning();
  return u!;
}

const HELP =
  '## umum | Apakah perlu membuat akun?\nTidak perlu, cukup isi data pemesan.\n\n## open | Bagaimana cara bayar?\nTransfer bank lalu unggah bukti.';

describe('halaman FAQ', () => {
  it('belum terbit: situs memakai bawaan; ikhtisar menandai isi bawaan', async () => {
    expect(await publicFaq(db(), 'help-faq')).toEqual(PAGES['help-faq'].defaults());
    const o = (await pageOverview(db())).find((r) => r.key === 'help-faq')!;
    expect(o).toMatchObject({ custom: false, version: null });
    const d = await pageDetail(db(), 'help-faq');
    expect(d.custom).toBe(false);
    expect(d.text).toBe(d.defaultText);
    expect(d.history).toEqual([]);
  });

  it('terbit: versi naik, situs memakai isi baru, riwayat dan teks versi lama tersedia, audit tanpa isi', async () => {
    const u = await actor();
    const v1 = await publishPage(db(), { key: 'help-faq', text: HELP, actorId: u.id });
    expect(v1).toEqual({ version: 1, items: 2 });
    expect(await publicFaq(db(), 'help-faq')).toEqual([
      {
        category: 'umum',
        q: 'Apakah perlu membuat akun?',
        a: 'Tidak perlu, cukup isi data pemesan.',
      },
      { category: 'open', q: 'Bagaimana cara bayar?', a: 'Transfer bank lalu unggah bukti.' },
    ]);

    const v2 = await publishPage(db(), {
      key: 'help-faq',
      text: '## umum | Pertanyaan tunggal yang sah?\nJawaban tunggal yang cukup panjang.',
      actorId: u.id,
    });
    expect(v2.version).toBe(2);
    expect((await publicFaq(db(), 'help-faq')).length).toBe(1);

    const d = await pageDetail(db(), 'help-faq');
    expect(d.custom).toBe(true);
    expect(d.history.map((h) => [h.version, h.items, h.by])).toEqual([
      [2, 1, 'Staf Konten'],
      [1, 2, 'Staf Konten'],
    ]);
    expect(await versionText(db(), 'help-faq', 1)).toBe(HELP);
    expect(await versionText(db(), 'help-faq', 99)).toBeNull();
    expect(await versionText(db(), 'about-faq', 1)).toBeNull();

    const logs = await db().select().from(auditLogs).where(eq(auditLogs.actorId, u.id));
    expect(logs.filter((l) => l.action === 'page.published')).toHaveLength(2);
    expect(JSON.stringify(logs)).not.toContain('Jawaban tunggal');
  });

  it('isi tidak sah ditolak dengan daftar galat berbaris dan tidak mengubah apa pun', async () => {
    const u = await actor();
    const before = await db().select().from(pageVersions);
    const e = await fail(
      publishPage(db(), { key: 'about-faq', text: '## x\nsingkat', actorId: u.id }),
    );
    expect(code(e)).toBe('invalid_input');
    expect((e as { detail: { errors: { line: number }[] } }).detail.errors.length).toBeGreaterThan(
      0,
    );
    // Kategori wajib di FAQ Bantuan.
    expect(
      code(
        await fail(
          publishPage(db(), {
            key: 'help-faq',
            text: '## Tanpa kategori ya?\nJawaban cukup panjang.',
            actorId: u.id,
          }),
        ),
      ),
    ).toBe('invalid_input');
    expect(await db().select().from(pageVersions)).toHaveLength(before.length);
    expect(await publicFaq(db(), 'about-faq')).toEqual(PAGES['about-faq'].defaults());
  });

  it('kembali ke bawaan: situs memakai bawaan, riwayat tetap; ulang = not_found; terbit lagi = versi berikutnya', async () => {
    const u = await actor();
    await resetPage(db(), { key: 'help-faq', actorId: u.id });
    expect(await publicFaq(db(), 'help-faq')).toEqual(PAGES['help-faq'].defaults());
    const d = await pageDetail(db(), 'help-faq');
    expect(d.custom).toBe(false);
    expect(d.history.length).toBe(2);
    expect(code(await fail(resetPage(db(), { key: 'help-faq', actorId: u.id })))).toBe('not_found');
    expect(code(await fail(resetPage(db(), { key: 'about-faq', actorId: u.id })))).toBe(
      'not_found',
    );

    const v3 = await publishPage(db(), { key: 'help-faq', text: HELP, actorId: u.id });
    expect(v3.version).toBe(3);
  });

  it('dua penerbitan bersamaan tidak bentrok nomor versi', async () => {
    const u = await actor();
    const text = '## Pertanyaan bersamaan?\nJawaban bersamaan cukup panjang.';
    const rs = await Promise.all([
      publishPage(db(), { key: 'about-faq', text, actorId: u.id }),
      publishPage(db(), { key: 'about-faq', text, actorId: u.id }),
      publishPage(db(), { key: 'about-faq', text, actorId: u.id }),
    ]);
    expect(rs.map((r) => r.version).sort()).toEqual([1, 2, 3]);
  });

  it('isi rusak di database tidak merusak situs: kembali ke bawaan', async () => {
    await db()
      .update(pages)
      .set({ content: { items: 'bukan-daftar' } })
      .where(eq(pages.key, 'about-faq'));
    expect(await publicFaq(db(), 'about-faq')).toEqual(PAGES['about-faq'].defaults());
  });
});
