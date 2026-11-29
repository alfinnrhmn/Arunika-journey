import { afterAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import { auditLogs, quoteRequests, users } from '../../src/server/db/schema';
import {
  claimRequest,
  countPendingRequests,
  declineRequest,
  getRequestDetail,
  isQuoteError,
  listRequests,
  parseRequestInput,
  QuoteError,
  releaseRequest,
  startWork,
  submitQuoteRequest,
} from '../../src/features/quotes';

afterAll(async () => {
  await closeDb();
});

const db = () => getDb();
const uid = () => uuidv7().slice(-12);
const later = () => new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10);

async function makeStaff(role: 'owner' | 'admin_ops' = 'admin_ops', name = 'Staf Uji') {
  const [u] = await db()
    .insert(users)
    .values({ email: `staf-${uid()}@uji.example`, name, role, status: 'active' })
    .returning();
  return u!;
}

/** Permintaan baru dengan tanda unik di nama, supaya pencarian tes tidak tercampur data tes lain. */
async function makeRequest(over: Record<string, unknown> = {}) {
  const email = `rqa-${uid()}@example.com`;
  const tag = `Tanda${uid()}`;
  const input = parseRequestInput({
    tujuan: ['Bromo'],
    tanggal: later(),
    durasi: '3',
    dewasa: 2,
    anak: 1,
    nama: `Pelanggan ${tag}`,
    email,
    email2: email,
    ...over,
  });
  const saved = await submitQuoteRequest(db(), input);
  return { ...saved, tag, email };
}

const statusOf = async (id: string) =>
  (await db().select().from(quoteRequests).where(eq(quoteRequests.id, id)))[0]!;
const auditOf = (id: string) => db().select().from(auditLogs).where(eq(auditLogs.entityId, id));
const codeOf = (e: unknown) => (isQuoteError(e) ? e.code : 'bukan-QuoteError');
const fail = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e,
  );

describe('listRequests', () => {
  it('mencari lewat kode, nama, email, dan tujuan; menghitung per tab', async () => {
    const a = await makeRequest({ tujuan: ['Karimunjawa'] });
    const b = await makeRequest();
    await startWork(db(), { id: b.id, actorId: (await makeStaff()).id });

    const byTag = await listRequests(db(), { q: a.tag });
    expect(byTag.items.map((i) => i.id)).toEqual([a.id]);
    expect(byTag.counts).toMatchObject({ semua: 1, pending_review: 1, menyusun: 0 });

    expect((await listRequests(db(), { q: a.code })).items.map((i) => i.id)).toEqual([a.id]);
    expect((await listRequests(db(), { q: a.email.toUpperCase() })).total).toBe(1);

    const byTab = await listRequests(db(), { q: b.tag, tab: 'menyusun' });
    expect(byTab.items.map((i) => i.id)).toEqual([b.id]);
    expect(byTab.items[0]).toMatchObject({ status: 'in_progress', children: 1, participants: 3 });
    expect((await listRequests(db(), { q: b.tag, tab: 'pending_review' })).total).toBe(0);
  });

  it('karakter khusus LIKE dalam pencarian diperlakukan sebagai teks biasa', async () => {
    const r = await makeRequest();
    expect((await listRequests(db(), { q: '%' })).items.some((i) => i.id === r.id)).toBe(false);
    expect((await listRequests(db(), { q: '_' })).items.some((i) => i.id === r.id)).toBe(false);
  });

  it('paginasi: halaman di luar batas dijepit, urutan stabil', async () => {
    const q = `Tanda${uid()}`;
    for (let i = 0; i < 3; i++) await makeRequest({ nama: `Pelanggan ${q} ${i}` });
    const p1 = await listRequests(db(), { q, pageSize: 2, page: 1 });
    const p2 = await listRequests(db(), { q, pageSize: 2, page: 2 });
    const far = await listRequests(db(), { q, pageSize: 2, page: 99 });
    expect(p1.total).toBe(3);
    expect(p1.items).toHaveLength(2);
    expect(p2.items).toHaveLength(1);
    expect(far.page).toBe(2);
    const ids = [...p1.items, ...p2.items].map((i) => i.id);
    expect(new Set(ids).size).toBe(3);
  });

  it('menampilkan nama PIC', async () => {
    const r = await makeRequest();
    const staff = await makeStaff('admin_ops', 'Dewi Uji');
    await claimRequest(db(), { id: r.id, actorId: staff.id });
    const list = await listRequests(db(), { q: r.tag });
    expect(list.items[0]).toMatchObject({ assignedTo: staff.id, assigneeName: 'Dewi Uji' });
  });
});

describe('countPendingRequests', () => {
  it('hanya menghitung Pending Review', async () => {
    const before = await countPendingRequests(db());
    const r = await makeRequest();
    expect(await countPendingRequests(db())).toBe(before + 1);
    await startWork(db(), { id: r.id, actorId: (await makeStaff()).id });
    expect(await countPendingRequests(db())).toBe(before);
  });
});

describe('getRequestDetail', () => {
  it('memuat permintaan, PIC, dan riwayat berurutan dengan alasan penutupan', async () => {
    const r = await makeRequest();
    const staff = await makeStaff('admin_ops', 'Reza Uji');
    await startWork(db(), { id: r.id, actorId: staff.id });
    await declineRequest(db(), {
      id: r.id,
      actorId: staff.id,
      reason: 'Di luar jangkauan layanan',
    });

    const d = await getRequestDetail(db(), r.id);
    expect(d!.request).toMatchObject({ code: r.code, status: 'declined', children: 1 });
    expect(d!.assignee).toEqual({ id: staff.id, name: 'Reza Uji' });
    expect(d!.proposalCount).toBe(0);
    expect(d!.events.map((e) => e.action)).toEqual([
      'quote_request.submitted',
      'quote_request.work_started',
      'quote_request.declined',
    ]);
    expect(d!.events[1]).toMatchObject({ actorName: 'Reza Uji', reason: null });
    expect(d!.events[2]).toMatchObject({ reason: 'Di luar jangkauan layanan' });
  });

  it('mengembalikan null untuk id tidak ada atau bukan UUID', async () => {
    expect(await getRequestDetail(db(), uuidv7())).toBeNull();
    expect(await getRequestDetail(db(), 'bukan-uuid')).toBeNull();
    expect(await getRequestDetail(db(), "x' OR 1=1 --")).toBeNull();
  });
});

describe('claimRequest dan releaseRequest', () => {
  it('mengambil PIC dan mencatat audit dengan pelaku', async () => {
    const r = await makeRequest();
    const staff = await makeStaff();
    await claimRequest(db(), { id: r.id, actorId: staff.id });
    expect((await statusOf(r.id)).assignedTo).toBe(staff.id);
    const audit = (await auditOf(r.id)).find((a) => a.action === 'quote_request.claimed');
    expect(audit).toMatchObject({ actorId: staff.id, entity: 'quote_request' });
  });

  it('dua admin menekan Ambil bersamaan: satu menang, satunya already_assigned', async () => {
    const r = await makeRequest();
    const [a, b] = [await makeStaff(), await makeStaff()];
    const results = await Promise.allSettled([
      claimRequest(db(), { id: r.id, actorId: a.id }),
      claimRequest(db(), { id: r.id, actorId: b.id }),
    ]);
    const ok = results.filter((x) => x.status === 'fulfilled');
    const bad = results.filter((x): x is PromiseRejectedResult => x.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(bad).toHaveLength(1);
    expect(codeOf(bad[0]!.reason)).toBe('already_assigned');
    const winner = (await statusOf(r.id)).assignedTo;
    expect([a.id, b.id]).toContain(winner);
    expect((await auditOf(r.id)).filter((x) => x.action === 'quote_request.claimed')).toHaveLength(
      1,
    );
  });

  it('mengambil permintaan yang sudah jadi milik sendiri tetap ditolak dengan penanda mine', async () => {
    const r = await makeRequest();
    const staff = await makeStaff();
    await claimRequest(db(), { id: r.id, actorId: staff.id });
    const e = await fail(claimRequest(db(), { id: r.id, actorId: staff.id }));
    expect(codeOf(e)).toBe('already_assigned');
    expect((e as QuoteError).detail).toEqual({ mine: true });
  });

  it('PIC dapat melepas; admin lain tidak; Owner dapat', async () => {
    const r = await makeRequest();
    const [pic, other, owner] = [await makeStaff(), await makeStaff(), await makeStaff('owner')];
    await claimRequest(db(), { id: r.id, actorId: pic.id });

    expect(
      codeOf(await fail(releaseRequest(db(), { id: r.id, actorId: other.id, role: 'admin_ops' }))),
    ).toBe('forbidden');
    expect((await statusOf(r.id)).assignedTo).toBe(pic.id);

    await releaseRequest(db(), { id: r.id, actorId: owner.id, role: 'owner' });
    expect((await statusOf(r.id)).assignedTo).toBeNull();

    await claimRequest(db(), { id: r.id, actorId: pic.id });
    await releaseRequest(db(), { id: r.id, actorId: pic.id, role: 'admin_ops' });
    expect((await statusOf(r.id)).assignedTo).toBeNull();
  });

  it('melepas permintaan tanpa PIC ditolak', async () => {
    const r = await makeRequest();
    const staff = await makeStaff();
    expect(
      codeOf(await fail(releaseRequest(db(), { id: r.id, actorId: staff.id, role: 'owner' }))),
    ).toBe('invalid_state');
  });

  it('tidak bisa mengambil atau melepas setelah permintaan ditutup', async () => {
    const r = await makeRequest();
    const staff = await makeStaff();
    await declineRequest(db(), { id: r.id, actorId: staff.id, reason: 'Tidak sesuai' });
    expect(codeOf(await fail(claimRequest(db(), { id: r.id, actorId: staff.id })))).toBe(
      'invalid_state',
    );
  });

  it('id tidak ada: request_not_found', async () => {
    const staff = await makeStaff();
    expect(codeOf(await fail(claimRequest(db(), { id: uuidv7(), actorId: staff.id })))).toBe(
      'request_not_found',
    );
    expect(codeOf(await fail(claimRequest(db(), { id: 'bukan-uuid', actorId: staff.id })))).toBe(
      'request_not_found',
    );
  });
});

describe('startWork', () => {
  it('Pending Review menjadi Menyusun proposal dan pelaku otomatis menjadi PIC', async () => {
    const r = await makeRequest();
    const staff = await makeStaff();
    const res = await startWork(db(), { id: r.id, actorId: staff.id });
    expect(res.assignedTo).toBe(staff.id);
    expect(await statusOf(r.id)).toMatchObject({ status: 'in_progress', assignedTo: staff.id });
  });

  it('PIC yang sudah ada tidak ditimpa', async () => {
    const r = await makeRequest();
    const [pic, other] = [await makeStaff(), await makeStaff()];
    await claimRequest(db(), { id: r.id, actorId: pic.id });
    await startWork(db(), { id: r.id, actorId: other.id });
    expect(await statusOf(r.id)).toMatchObject({ status: 'in_progress', assignedTo: pic.id });
  });

  it('hanya dari Pending Review; menekan dua kali serentak hanya berhasil sekali', async () => {
    const r = await makeRequest();
    const [a, b] = [await makeStaff(), await makeStaff()];
    const results = await Promise.allSettled([
      startWork(db(), { id: r.id, actorId: a.id }),
      startWork(db(), { id: r.id, actorId: b.id }),
    ]);
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((x): x is PromiseRejectedResult => x.status === 'rejected');
    expect(codeOf(rejected!.reason)).toBe('invalid_state');
    expect(
      (await auditOf(r.id)).filter((x) => x.action === 'quote_request.work_started'),
    ).toHaveLength(1);
  });
});

describe('declineRequest', () => {
  it('menutup dari Pending Review dan dari Menyusun proposal, alasan tersimpan di audit', async () => {
    const staff = await makeStaff();
    const a = await makeRequest();
    await declineRequest(db(), {
      id: a.id,
      actorId: staff.id,
      reason: '  Peserta terlalu sedikit  ',
    });
    expect((await statusOf(a.id)).status).toBe('declined');
    const audit = (await auditOf(a.id)).find((x) => x.action === 'quote_request.declined');
    expect(audit!.diff).toMatchObject({
      after: { status: 'declined', reason: 'Peserta terlalu sedikit' },
    });

    const b = await makeRequest();
    await startWork(db(), { id: b.id, actorId: staff.id });
    await declineRequest(db(), { id: b.id, actorId: staff.id, reason: 'Tanggal tidak tersedia' });
    expect((await statusOf(b.id)).status).toBe('declined');
  });

  it('alasan wajib 3 sampai 500 karakter dan tidak mengubah apa pun bila gagal', async () => {
    const staff = await makeStaff();
    const r = await makeRequest();
    for (const reason of ['', '  ', 'ab', 'x'.repeat(501)]) {
      expect(
        codeOf(await fail(declineRequest(db(), { id: r.id, actorId: staff.id, reason }))),
      ).toBe('reason_required');
    }
    expect((await statusOf(r.id)).status).toBe('pending_review');
    expect((await auditOf(r.id)).map((a) => a.action)).toEqual(['quote_request.submitted']);
    await declineRequest(db(), { id: r.id, actorId: staff.id, reason: 'x'.repeat(500) });
  });

  it('tidak bisa menutup dua kali atau menutup yang sudah punya proposal terkirim', async () => {
    const staff = await makeStaff();
    const r = await makeRequest();
    await declineRequest(db(), { id: r.id, actorId: staff.id, reason: 'Sudah cukup' });
    expect(
      codeOf(await fail(declineRequest(db(), { id: r.id, actorId: staff.id, reason: 'Lagi' }))),
    ).toBe('invalid_state');

    const sent = await makeRequest();
    await db()
      .update(quoteRequests)
      .set({ status: 'proposal_sent' })
      .where(eq(quoteRequests.id, sent.id));
    expect(
      codeOf(
        await fail(declineRequest(db(), { id: sent.id, actorId: staff.id, reason: 'Coba tutup' })),
      ),
    ).toBe('invalid_state');
    expect((await statusOf(sent.id)).status).toBe('proposal_sent');
  });
});
