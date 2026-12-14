import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import { auditLogs, legalDocuments, users } from '../../src/server/db/schema';
import {
  LegalError,
  currentLegalVersions,
  discardLegalDraft,
  draftPreview,
  editableText,
  ensureLegalBaseline,
  legalDetail,
  legalOverview,
  publicLegal,
  publishLegalDraft,
  saveLegalDraft,
  staticBody,
} from '../../src/features/legal';
import { legalToText } from '../../src/features/legal/body';

const db = () => getDb();
const uid = () => uuidv7().slice(-12);
let owner: string;
let admin: string;

async function failure(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    if (e instanceof LegalError) return e;
    throw e;
  }
  throw new Error('seharusnya gagal');
}

const staff = async (role: 'owner' | 'admin_ops') => {
  const [u] = await db()
    .insert(users)
    .values({ email: `legal-${uid()}@uji.example`, name: `Staf ${role}`, role, status: 'active' })
    .returning();
  return u!.id;
};

beforeAll(async () => {
  // Mulai dari keadaan bersih: dokumen legal adalah data global.
  await db().delete(legalDocuments);
  owner = await staff('owner');
  admin = await staff('admin_ops');
});
afterAll(async () => {
  await db().delete(legalDocuments);
  await closeDb();
});

const termsText = () => legalToText(staticBody('terms'));
const edited = () =>
  termsText().replace(
    '# Definisi {#definisi}',
    '# Definisi {#definisi}\n\n1.0 Butir baru versi uji.',
  );
const day = (iso: string) => new Date(`${iso}T00:00:00+07:00`);

describe('dokumen legal berversi', () => {
  it('tanpa catatan: teks bawaan sebagai versi 1', async () => {
    expect(await currentLegalVersions(db())).toEqual({ terms: 1, privacy: 1, refund: 1 });
    const p = await publicLegal(db(), 'terms');
    expect(p!.version).toBe(1);
    expect(p!.doc.note).toMatch(/Draf untuk ditinjau/);
    expect(await publicLegal(db(), 'terms', { version: 2 })).toBeNull();
  });

  it('versi awal dicatat sekali dari teks bawaan', async () => {
    expect(await ensureLegalBaseline(db())).toBe(3);
    expect(await ensureLegalBaseline(db())).toBe(0);
    const rows = await db().select().from(legalDocuments);
    expect(rows).toHaveLength(3);
    for (const r of rows) {
      expect(r).toMatchObject({ version: 1, status: 'published', publishedBy: null });
      expect(r.effectiveAt!.toISOString()).toBe('2026-11-30T17:00:00.000Z');
    }
    const p = await publicLegal(db(), 'terms');
    expect(p!.version).toBe(1);
    expect(p!.doc.version).toBe('1.0');
    expect(p!.doc.effectiveDate).toBe('1 Des 2026');
    expect(p!.doc.note).toBeUndefined();
    expect(p!.doc.sections).toEqual(staticBody('terms').sections);
  });

  it('draf: isi tidak valid ditolak, satu draf per dokumen, simpan ulang tanpa perubahan tidak menulis', async () => {
    const bad = await failure(
      saveLegalDraft(db(), { type: 'terms', actorId: admin, text: 'teks lepas' }),
    );
    expect(bad.code).toBe('invalid_input');
    expect(bad.issues.isi).toMatch(/pasal/);

    const a = await saveLegalDraft(db(), { type: 'terms', actorId: admin, text: termsText() });
    expect(a).toMatchObject({ version: 2, changed: true });
    const b = await saveLegalDraft(db(), { type: 'terms', actorId: owner, text: edited() });
    expect(b).toMatchObject({ id: a.id, version: 2, changed: true });
    const c = await saveLegalDraft(db(), {
      type: 'terms',
      actorId: owner,
      text: edited() + '\n\n',
    });
    expect(c.changed).toBe(false);
    const drafts = await db()
      .select()
      .from(legalDocuments)
      .where(and(eq(legalDocuments.type, 'terms'), eq(legalDocuments.status, 'draft')));
    expect(drafts).toHaveLength(1);
    expect(drafts[0]!.createdBy).toBe(admin);
    expect(await editableText(db(), 'terms')).toBe(drafts[0]!.body);

    // Situs dan persetujuan booking belum berubah.
    expect((await currentLegalVersions(db())).terms).toBe(1);
    expect((await publicLegal(db(), 'terms'))!.version).toBe(1);
    const preview = await draftPreview(db(), 'terms');
    expect(preview!.version).toBe(2);
    expect(preview!.doc.sections[0]!.blocks[0]).toEqual({
      type: 'clause',
      no: '1.0',
      text: 'Butir baru versi uji.',
    });

    const audit = await db()
      .select({ action: auditLogs.action })
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, a.id), eq(auditLogs.action, 'legal.draft_saved')));
    expect(audit).toHaveLength(2);
  });

  it('menerbitkan: hanya Owner, catatan wajib, tanggal tidak lewat dan tidak terlalu jauh', async () => {
    const now = new Date('2026-12-04T03:00:00Z');
    const forb = await failure(
      publishLegalDraft(db(), {
        type: 'terms',
        actorId: admin,
        role: 'admin_ops',
        changeNote: 'Ubah',
        now,
      }),
    );
    expect(forb.code).toBe('forbidden');
    const bad = await failure(
      publishLegalDraft(db(), {
        type: 'terms',
        actorId: owner,
        role: 'owner',
        changeNote: 'ok',
        effectiveDate: '2026-12-01',
        now,
      }),
    );
    expect(Object.keys(bad.issues).sort()).toEqual(['berlaku', 'catatan']);
    const far = await failure(
      publishLegalDraft(db(), {
        type: 'terms',
        actorId: owner,
        role: 'owner',
        changeNote: 'Butir definisi baru.',
        effectiveDate: '2027-06-01',
        now,
      }),
    );
    expect(far.issues.berlaku).toMatch(/90 hari/);
    const none = await failure(
      publishLegalDraft(db(), {
        type: 'privacy',
        actorId: owner,
        role: 'owner',
        changeNote: 'Tidak ada draf.',
        now,
      }),
    );
    expect(none.code).toBe('no_draft');
  });

  it('terbit terjadwal: berlaku pada tanggalnya; versi lama tetap bisa dibaca', async () => {
    const now = new Date('2026-12-04T03:00:00Z');
    const r = await publishLegalDraft(db(), {
      type: 'terms',
      actorId: owner,
      role: 'owner',
      changeNote: 'Butir definisi baru.',
      effectiveDate: '2026-12-10',
      now,
    });
    expect(r.version).toBe(2);
    expect(r.effectiveAt.toISOString()).toBe(day('2026-12-10').toISOString());

    // Sebelum tanggal berlaku: versi 1 masih berlaku, dengan pemberitahuan versi baru.
    expect((await currentLegalVersions(db(), now)).terms).toBe(1);
    const before = await publicLegal(db(), 'terms', { now });
    expect(before).toMatchObject({ version: 1, current: true, next: { version: 2 } });
    const upcoming = await publicLegal(db(), 'terms', { version: 2, now });
    expect(upcoming).toMatchObject({
      version: 2,
      upcoming: true,
      current: false,
      currentVersion: 1,
    });
    expect(upcoming!.doc.effectiveDate).toBe('10 Des 2026');

    // Sesudahnya: versi 2 berlaku, versi 1 jadi arsip.
    const later = new Date('2026-12-10T01:00:00Z');
    expect(await currentLegalVersions(db(), later)).toEqual({ terms: 2, privacy: 1, refund: 1 });
    const old = await publicLegal(db(), 'terms', { version: 1, now: later });
    expect(old).toMatchObject({ version: 1, current: false, upcoming: false, currentVersion: 2 });
    expect(old!.history.map((h) => [h.version, h.current, h.upcoming])).toEqual([
      [2, true, false],
      [1, false, false],
    ]);

    const [row] = await db()
      .select()
      .from(legalDocuments)
      .where(and(eq(legalDocuments.type, 'terms'), eq(legalDocuments.version, 2)));
    expect(row).toMatchObject({
      status: 'published',
      publishedBy: owner,
      changeNote: 'Butir definisi baru.',
    });
    const audit = await db()
      .select({ action: auditLogs.action })
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, row!.id), eq(auditLogs.action, 'legal.published')));
    expect(audit).toHaveLength(1);
  });

  it('versi berikutnya tidak boleh berlaku mendahului versi sebelumnya', async () => {
    const now = new Date('2026-12-04T03:00:00Z');
    await saveLegalDraft(db(), { type: 'terms', actorId: admin, text: termsText() });
    const e = await failure(
      publishLegalDraft(db(), {
        type: 'terms',
        actorId: owner,
        role: 'owner',
        changeNote: 'Kembali ke awal.',
        now,
      }),
    );
    expect(e.issues.berlaku).toMatch(/10 Des 2026/);
    const d = await legalDetail(db(), 'terms', now);
    expect(d.draft!.version).toBe(3);
    expect(d.history.map((h) => [h.version, h.publishedByName])).toEqual([
      [2, 'Staf owner'],
      [1, 'Teks bawaan situs'],
    ]);
  });

  it('membuang draf; tanpa draf ditolak', async () => {
    await discardLegalDraft(db(), { type: 'terms', actorId: admin });
    expect((await legalDetail(db(), 'terms')).draft).toBeNull();
    expect((await failure(discardLegalDraft(db(), { type: 'terms', actorId: admin }))).code).toBe(
      'no_draft',
    );
    // Draf baru mendapat nomor berikutnya lagi (3), bukan bentrok dengan yang terbit.
    const again = await saveLegalDraft(db(), { type: 'terms', actorId: admin, text: termsText() });
    expect(again.version).toBe(3);
    await discardLegalDraft(db(), { type: 'terms', actorId: admin });
  });

  it('terbit hari ini langsung berlaku; ringkasan daftar', async () => {
    await saveLegalDraft(db(), {
      type: 'refund',
      actorId: admin,
      text: `* Ringkasan baru\n\n${legalToText({ ...staticBody('refund'), summary: [] })}`,
    });
    // Waktu dipatok sebelum 10 Des 2026 (tanggal berlaku versi 2 S&K di atas), supaya hasilnya tidak bergantung
    // pada tanggal tes dijalankan.
    const now = new Date('2026-12-04T03:00:00Z');
    await publishLegalDraft(db(), {
      type: 'refund',
      actorId: owner,
      role: 'owner',
      changeNote: 'Ringkasan dipersingkat.',
      now,
    });
    expect((await currentLegalVersions(db(), now)).refund).toBe(2);
    const p = await publicLegal(db(), 'refund', { now });
    expect(p!.doc.summary!.items).toEqual(['Ringkasan baru']);
    const overview = await legalOverview(db(), now);
    expect(overview.map((o) => [o.type, o.current?.version, o.draft?.version ?? null])).toEqual([
      ['terms', 1, null],
      ['privacy', 1, null],
      ['refund', 2, null],
    ]);
    expect(overview[0]!.upcoming!.version).toBe(2);
  });

  it('database: satu draf per jenis; versi terbit wajib bertanggal berlaku', async () => {
    await saveLegalDraft(db(), {
      type: 'privacy',
      actorId: admin,
      text: legalToText(staticBody('privacy')),
    });
    await expect(
      db().insert(legalDocuments).values({
        type: 'privacy',
        version: 99,
        title: 'x',
        body: 'x',
        status: 'draft',
      }),
    ).rejects.toThrow();
    await expect(
      db().insert(legalDocuments).values({
        type: 'privacy',
        version: 98,
        title: 'x',
        body: 'x',
        status: 'published',
      }),
    ).rejects.toThrow();
    await db()
      .delete(legalDocuments)
      .where(and(eq(legalDocuments.type, 'privacy'), inArray(legalDocuments.status, ['draft'])));
  });
});
