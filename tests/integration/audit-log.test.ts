import { afterAll, describe, expect, it } from 'vitest';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import { auditLogs, users } from '../../src/server/db/schema';
import { writeAudit } from '../../src/server/audit';
import {
  PAGE_SIZE,
  auditCsv,
  auditDiffLines,
  auditFacets,
  auditSummary,
  csvCell,
  hasAuditFilter,
  listAudit,
  listAuditForExport,
  parseAuditFilter,
  type AuditFilter,
} from '../../src/features/audit/log';
import { makeBooking, makeSchedule, makeTrip } from './factories';

afterAll(async () => {
  await closeDb();
});

const db = () => getDb();
const uniq = () => uuidv7().slice(-10);

async function actor(name = 'Staf Audit', role: 'owner' | 'admin_ops' = 'admin_ops') {
  const [u] = await db()
    .insert(users)
    .values({ email: `aud-${uniq()}@uji.example`, name, role, status: 'active' })
    .returning();
  return u!;
}

const base: AuditFilter = { actor: '', action: '', entity: '', from: '', to: '', page: 1 };
const params = (o: Record<string, string>) => new URLSearchParams(o);

describe('parseAuditFilter', () => {
  it('menerima nilai sah dan membuang yang tidak sah', () => {
    const id = uuidv7();
    expect(
      parseAuditFilter(
        params({
          aktor: id,
          aksi: 'trip.updated',
          entitas: 'trip',
          dari: '2026-03-01',
          sampai: '2026-03-31',
          hal: '3',
        }),
      ),
    ).toEqual({
      actor: id,
      action: 'trip.updated',
      entity: 'trip',
      from: '2026-03-01',
      to: '2026-03-31',
      page: 3,
    });
    expect(
      parseAuditFilter(
        params({ aktor: "x'; drop", aksi: 'A B', entitas: '1; --', dari: '2026-02-30', hal: '-4' }),
      ),
    ).toEqual(base);
    expect(parseAuditFilter(params({ aktor: 'sistem' })).actor).toBe('sistem');
    expect(parseAuditFilter(params({ hal: 'abc' })).page).toBe(1);
  });

  it('tanggal terbalik ditukar; hasAuditFilter hanya benar bila ada filter (halaman tidak dihitung)', () => {
    const f = parseAuditFilter(params({ dari: '2026-03-31', sampai: '2026-03-01' }));
    expect([f.from, f.to]).toEqual(['2026-03-01', '2026-03-31']);
    expect(hasAuditFilter(base)).toBe(false);
    expect(hasAuditFilter({ ...base, page: 4 })).toBe(false);
    expect(hasAuditFilter({ ...base, entity: 'trip' })).toBe(true);
  });
});

describe('ringkasan, diff, dan CSV', () => {
  it('auditSummary: perubahan, dibuat, dihapus, dan jumlah lainnya', () => {
    expect(auditSummary({ status: 'open' }, { status: 'closed' })).toBe('Status: open → closed');
    expect(auditSummary({ basePrice: 1_200_000 }, { basePrice: 1_250_000 })).toMatch(
      /^Harga per orang: Rp.*1\.200\.000 → Rp.*1\.250\.000$/,
    );
    expect(auditSummary(undefined, { status: 'draft', title: 'Bromo' })).toBe(
      'Dibuat (Status: draft, Nama: Bromo)',
    );
    expect(auditSummary({ title: 'Bromo', status: 'draft' }, undefined)).toBe('Dihapus (Bromo)');
    expect(auditSummary({ a: 1, b: 1, c: 1, d: 1, e: 1 }, { a: 2, b: 2, c: 2, d: 2, e: 2 })).toBe(
      'a: 1 → 2; b: 1 → 2; c: 1 → 2 (+2 lainnya)',
    );
    expect(auditSummary({ a: 1 }, { a: 1 })).toBe('Tanpa perubahan nilai');
    // Kunci yang baru muncul (mis. alasan penolakan) ikut tampil, tidak tertutup oleh perubahan status.
    expect(auditSummary({ status: 'new' }, { status: 'declined', reason: 'tidak sesuai' })).toBe(
      'Status: new → declined; Alasan: tidak sesuai',
    );
    expect(auditSummary(undefined, undefined)).toBe('Tanpa perubahan nilai');
  });

  it('auditDiffLines: tetap, hapus, dan tambah; nilai bukan objek tetap terbaca', () => {
    expect(auditDiffLines({ x: 1, y: 'a' }, { x: 1, y: 'b', z: true })).toEqual([
      { kind: 'ctx', text: 'x: 1' },
      { kind: 'del', text: 'y: a' },
      { kind: 'add', text: 'y: b' },
      { kind: 'add', text: 'z: ya' },
    ]);
    expect(auditDiffLines(5, 6)).toEqual([
      { kind: 'del', text: 'nilai: 5' },
      { kind: 'add', text: 'nilai: 6' },
    ]);
    expect(auditDiffLines(undefined, undefined)).toEqual([]);
  });

  it('csvCell: rumus spreadsheet dinetralkan, koma/petik/baris baru dibungkus', () => {
    expect(csvCell('=HYPERLINK("http://x")')).toBe(`"'=HYPERLINK(""http://x"")"`);
    expect(csvCell('+62812')).toBe("'+62812");
    expect(csvCell('-1')).toBe("'-1");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('baris\nbaru')).toBe('"baris\nbaru"');
    expect(csvCell('biasa')).toBe('biasa');
  });
});

describe('listAudit: filter, rentang tanggal WIB, halaman, nama entitas', () => {
  it('menyaring per aktor, aksi, dan entitas; urut terbaru; aktor tanpa user tidak ikut', async () => {
    const a = await actor('Salsa Audit');
    const b = await actor('Rizky Audit');
    const eid = uuidv7();
    await writeAudit(db(), {
      actorId: a.id,
      action: 'trip.updated',
      entity: 'trip',
      entityId: eid,
      before: { status: 'draft' },
      after: { status: 'published' },
    });
    await writeAudit(db(), {
      actorId: a.id,
      action: 'trip.deleted',
      entity: 'trip',
      entityId: eid,
      before: { title: 'X' },
    });
    await writeAudit(db(), {
      actorId: b.id,
      action: 'trip.updated',
      entity: 'trip',
      entityId: uuidv7(),
    });

    const all = await listAudit(db(), { ...base, actor: a.id });
    expect(all.total).toBe(2);
    expect(all.items.map((r) => r.action)).toEqual(['trip.deleted', 'trip.updated']);
    expect(all.items[0]).toMatchObject({
      actorName: 'Salsa Audit',
      actorRole: 'admin_ops',
      summary: 'Dihapus (X)',
    });
    expect(all.items[1]!.summary).toBe('Status: draft → published');

    expect((await listAudit(db(), { ...base, actor: a.id, action: 'trip.updated' })).total).toBe(1);
    expect((await listAudit(db(), { ...base, actor: a.id, entity: 'booking' })).total).toBe(0);
    expect((await listAudit(db(), { ...base, actor: uuidv7() })).total).toBe(0);
  });

  it('aktor "sistem" = baris tanpa aktor', async () => {
    const eid = `sys-${uniq()}`;
    await writeAudit(db(), {
      action: 'booking.expired',
      entity: 'booking',
      entityId: eid,
      before: { status: 'pending_payment' },
      after: { status: 'expired' },
    });
    const r = await listAudit(db(), { ...base, actor: 'sistem', action: 'booking.expired' });
    const mine = r.items.find((x) => x.entityId === eid);
    expect(mine).toMatchObject({ actorId: null, actorName: null, actorRole: null });
  });

  it('rentang tanggal dibaca sebagai hari kalender WIB (batas 00.00 WIB = 17.00 UTC hari sebelumnya)', async () => {
    const a = await actor();
    const ins = (iso: string) =>
      db()
        .insert(auditLogs)
        .values({
          actorId: a.id,
          action: 'trip.updated',
          entity: 'trip',
          entityId: uniq(),
          createdAt: new Date(iso),
        });
    await ins('2026-03-10T16:59:59Z'); // 10 Mar 23.59 WIB
    await ins('2026-03-10T17:00:00Z'); // 11 Mar 00.00 WIB
    await ins('2026-03-11T16:59:59Z'); // 11 Mar 23.59 WIB
    const n = (from: string, to: string) =>
      listAudit(db(), { ...base, actor: a.id, from, to }).then((r) => r.total);
    expect(await n('2026-03-10', '2026-03-10')).toBe(1);
    expect(await n('2026-03-11', '2026-03-11')).toBe(2);
    expect(await n('2026-03-10', '2026-03-11')).toBe(3);
    expect(await n('2026-03-12', '2026-03-12')).toBe(0);
    expect(await n('2026-03-11', '')).toBe(2);
    expect(await n('', '2026-03-10')).toBe(1);
  });

  it('halaman: ukuran tetap, halaman melewati batas dipangkas ke terakhir, tanpa baris ganda', async () => {
    const a = await actor();
    const extra = 7;
    for (let i = 0; i < PAGE_SIZE + extra; i++)
      await writeAudit(db(), {
        actorId: a.id,
        action: 'schedule.updated',
        entity: 'schedule',
        entityId: `p-${i}`,
      });
    const p1 = await listAudit(db(), { ...base, actor: a.id, page: 1 });
    expect(p1.total).toBe(PAGE_SIZE + extra);
    expect(p1.lastPage).toBe(2);
    expect(p1.items).toHaveLength(PAGE_SIZE);
    const p2 = await listAudit(db(), { ...base, actor: a.id, page: 2 });
    expect(p2.items).toHaveLength(extra);
    const ids = new Set([...p1.items, ...p2.items].map((r) => r.id));
    expect(ids.size).toBe(PAGE_SIZE + extra);
    const far = await listAudit(db(), { ...base, actor: a.id, page: 99 });
    expect(far.page).toBe(2);
    expect(far.items).toHaveLength(extra);
  });

  it('nama entitas: paket, booking, jadwal; id yang bukan UUID atau tidak ada tidak membuat query gagal', async () => {
    const a = await actor();
    const trip = await makeTrip({ title: `Paket Audit ${uniq()}` });
    const sched = await makeSchedule(trip.id);
    const booking = await makeBooking(sched.id);
    await writeAudit(db(), {
      actorId: a.id,
      action: 'trip.updated',
      entity: 'trip',
      entityId: trip.id,
    });
    await writeAudit(db(), {
      actorId: a.id,
      action: 'schedule.updated',
      entity: 'schedule',
      entityId: sched.id,
    });
    await writeAudit(db(), {
      actorId: a.id,
      action: 'booking.created',
      entity: 'booking',
      entityId: booking.id,
    });
    await writeAudit(db(), {
      actorId: a.id,
      action: 'settings.updated',
      entity: 'settings',
      entityId: 'booking',
    });
    await writeAudit(db(), {
      actorId: a.id,
      action: 'trip.updated',
      entity: 'trip',
      entityId: uuidv7(),
    });

    const r = await listAudit(db(), { ...base, actor: a.id });
    const by = (action: string, entity: string) =>
      r.items.filter((x) => x.action === action && x.entity === entity);
    expect(by('trip.updated', 'trip').some((x) => x.ref.title === trip.title)).toBe(true);
    expect(by('trip.updated', 'trip').some((x) => x.ref.title === null)).toBe(true);
    expect(by('schedule.updated', 'schedule')[0]!.ref).toEqual({
      title: 'Sab, 12 Des 2026',
      sub: trip.title,
    });
    expect(by('booking.created', 'booking')[0]!.ref.title).toBe(booking.code);
    expect(by('settings.updated', 'settings')[0]!.ref).toEqual({ title: null, sub: null });
  });

  it('facets memuat aktor, aksi, dan entitas yang pernah tercatat', async () => {
    const a = await actor('Facet Audit', 'owner');
    await writeAudit(db(), {
      actorId: a.id,
      action: 'destination.created',
      entity: 'destination',
      entityId: uniq(),
    });
    const f = await auditFacets(db());
    expect(f.actors).toContainEqual({ id: a.id, name: 'Facet Audit', role: 'owner' });
    expect(f.actions).toContain('destination.created');
    expect(f.entities).toContain('destination');
  });
});

describe('ekspor CSV', () => {
  it('mengikuti filter, menetralkan rumus pada isi, dan tidak memuat data di luar filter', async () => {
    const a = await actor('=cmd|calc');
    const eid = uniq();
    await writeAudit(db(), {
      actorId: a.id,
      action: 'quote_request.declined',
      entity: 'quote_request',
      entityId: eid,
      before: { status: 'new' },
      after: { status: 'declined', reason: '+62 minta ditutup, "tes"' },
      ip: '10.0.0.1',
    });
    await writeAudit(db(), {
      actorId: await actor().then((u) => u.id),
      action: 'trip.updated',
      entity: 'trip',
      entityId: uniq(),
    });

    const { items, truncated } = await listAuditForExport(db(), { ...base, actor: a.id });
    expect(truncated).toBe(false);
    expect(items).toHaveLength(1);
    const csv = auditCsv(items);
    const lines = csv.replace(/^﻿/, '').trimEnd().split('\r\n');
    expect(lines[0]).toBe(
      'Waktu (WIB),Aktor,Peran,Aksi,Kode aksi,Entitas,Nama entitas,ID entitas,Ringkasan,IP',
    );
    expect(csv.startsWith('﻿')).toBe(true);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("'=cmd|calc"); // nama aktor tidak menjadi rumus
    expect(lines[1]).toContain('Menutup request');
    expect(lines[1]).toContain('10.0.0.1');
    expect(lines[1]).toContain('""tes""'); // petik digandakan
  });
});
