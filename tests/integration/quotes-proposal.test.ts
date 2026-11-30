import { afterAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import { auditLogs, outbox, proposals, quoteRequests, users } from '../../src/server/db/schema';
import {
  addDaysIso,
  approveProposal,
  currentDpPercent,
  expireStaleProposals,
  findProposalByAccess,
  isQuoteError,
  issueProposalAccess,
  jakartaToday,
  listProposalVersions,
  loadComposerBase,
  loadDraftInput,
  parseRequestInput,
  requestRevision,
  saveProposalDraft,
  sendProposal,
  startWork,
  submitQuoteRequest,
} from '../../src/features/quotes';
import { dpFor } from '../../src/features/pricing/pricing';

afterAll(async () => {
  await closeDb();
});

const db = () => getDb();
const uid = () => uuidv7().slice(-12);
const later = (days = 90) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

async function makeStaff() {
  const [u] = await db()
    .insert(users)
    .values({
      email: `prop-${uid()}@uji.example`,
      name: 'Staf Proposal',
      role: 'admin_ops',
      status: 'active',
    })
    .returning();
  return u!;
}

/** Permintaan berstatus Menyusun proposal (sudah di-start oleh `staff`). */
async function composing() {
  const staff = await makeStaff();
  const email = `prop-cust-${uid()}@example.com`;
  const saved = await submitQuoteRequest(
    db(),
    parseRequestInput({
      tujuan: ['Yogyakarta'],
      tanggal: later(),
      durasi: '3',
      dewasa: 2,
      anak: 1,
      nama: 'Pelanggan Rahasia',
      email,
      email2: email,
      telepon: '812 3456 7890',
      cerita: 'cerita pribadi yang tidak boleh bocor',
    }),
  );
  await startWork(db(), { id: saved.id, actorId: staff.id, role: 'admin_ops' });
  return { ...saved, email, staff };
}

/** Isian proposal yang lolos validasi kirim. */
const raw = (over: Record<string, unknown> = {}) => ({
  title: 'Proposal perjalanan Yogyakarta untuk',
  titleEm: 'keluarga Anda',
  destinationNote: 'Yogyakarta dan sekitarnya',
  paceNote: 'Santai, tidak terburu-buru',
  itinerary: [
    {
      title: 'Tiba di Yogyakarta',
      items: [
        { time: '8:30', title: 'Penjemputan di bandara', detail: 'Mobil keluarga' },
        { time: '11.00', title: 'Check-in hotel', detail: '' },
      ],
    },
    { title: 'Borobudur', items: [{ time: '06:30', title: 'Sarapan', detail: '' }] },
  ],
  included: ['Kendaraan privat', 'Hotel 2 malam'],
  excluded: ['Tiket pesawat'],
  stays: [{ kicker: 'Malam 1 dan 2', name: 'Hotel Contoh', description: 'Dekat kota', facts: '' }],
  priceLines: [
    { label: 'Akomodasi', amount: 9_000_000 },
    { label: 'Transportasi', amount: 5_500_000 },
  ],
  priceBasis: 'per rombongan',
  priceTotal: 14_500_000,
  validUntil: addDaysIso(jakartaToday(), 14),
  customerNote: 'Halo, ini proposal kami.',
  settlementNote: 'Pelunasan H-7',
  ...over,
});

const codeOf = (e: unknown) => (isQuoteError(e) ? e.code : 'bukan-QuoteError');
const fail = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e,
  );
const request = async (id: string) =>
  (await db().select().from(quoteRequests).where(eq(quoteRequests.id, id)))[0]!;
const proposalRows = (requestId: string) =>
  db().select().from(proposals).where(eq(proposals.quoteRequestId, requestId));
const auditActions = async (id: string) =>
  (await db().select().from(auditLogs).where(eq(auditLogs.entityId, id))).map((a) => a.action);

/** Permintaan dengan proposal yang sudah dikirim; mengembalikan token mentah. */
async function sent(over: Record<string, unknown> = {}) {
  const c = await composing();
  await saveProposalDraft(db(), { requestId: c.id, actorId: c.staff.id, raw: raw(over) });
  const s = await sendProposal(db(), { requestId: c.id, actorId: c.staff.id });
  return { ...c, token: s.token, code: s.code };
}

describe('saveProposalDraft', () => {
  it('membuat draf versi 1 dengan tanggal hari dari tanggal berangkat, fasilitas, dan isi', async () => {
    const c = await composing();
    const res = await saveProposalDraft(db(), { requestId: c.id, actorId: c.staff.id, raw: raw() });
    expect(res).toMatchObject({ version: 1, ready: true, issues: {} });
    const [row] = await proposalRows(c.id);
    expect(row).toMatchObject({ version: 1, status: 'draft', priceTotal: 14_500_000 });
    expect(row!.accessTokenHash).toBeNull();
    const days = row!.itinerary as {
      dayNo: number;
      date: string;
      title: string;
      items: { time: string }[];
    }[];
    expect(days.map((d) => d.dayNo)).toEqual([1, 2]);
    expect(days[1]!.date).toBe(addDaysIso((await request(c.id)).startDate!, 1));
    expect(days[0]!.items[0]!.time).toBe('08.30');
    expect(row!.inclusions).toEqual([
      { kind: 'included', text: 'Kendaraan privat' },
      { kind: 'included', text: 'Hotel 2 malam' },
      { kind: 'excluded', text: 'Tiket pesawat' },
    ]);
    expect(row!.validUntil.toISOString().endsWith('T16:59:59.000Z')).toBe(true);
    expect(await auditActions(c.id)).toContain('proposal.draft_saved');
  });

  it('menyimpan lagi memperbarui draf yang sama (tidak membuat versi baru)', async () => {
    const c = await composing();
    await saveProposalDraft(db(), { requestId: c.id, actorId: c.staff.id, raw: raw() });
    await saveProposalDraft(db(), {
      requestId: c.id,
      actorId: c.staff.id,
      raw: raw({ priceLines: [], priceTotal: 15_000_000 }),
    });
    const rows = await proposalRows(c.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.priceTotal).toBe(15_000_000);
    const loaded = await loadDraftInput(db(), c.id);
    expect(loaded!.input.priceTotal).toBe(15_000_000);
    expect(loaded!.input.itinerary[0]!.items[0]!.time).toBe('08.30');
    expect(loaded!.input.included).toEqual(['Kendaraan privat', 'Hotel 2 malam']);
  });

  it('draf setengah jadi boleh disimpan, dan hasilnya memberi tahu apa yang kurang untuk dikirim', async () => {
    const c = await composing();
    const res = await saveProposalDraft(db(), {
      requestId: c.id,
      actorId: c.staff.id,
      raw: { title: 'Baru judul' },
    });
    expect(res.ready).toBe(false);
    expect(Object.keys(res.issues)).toEqual(
      expect.arrayContaining(['itinerary', 'included', 'priceTotal']),
    );
  });

  it('bentuk salah ditolak tanpa mengubah apa pun', async () => {
    const c = await composing();
    const e = await fail(
      saveProposalDraft(db(), {
        requestId: c.id,
        actorId: c.staff.id,
        raw: raw({ priceTotal: Number.NaN }),
      }),
    );
    expect(codeOf(e)).toBe('invalid_proposal');
    expect((e as { detail: { issues: Record<string, string> } }).detail.issues.priceTotal).toMatch(
      /angka/,
    );
    expect(await proposalRows(c.id)).toHaveLength(0);
  });

  it('hanya untuk Menyusun proposal atau Revisi diminta; id tak dikenal request_not_found', async () => {
    const staff = await makeStaff();
    const email = `x-${uid()}@example.com`;
    const pending = await submitQuoteRequest(
      db(),
      parseRequestInput({
        tanggal: later(),
        durasi: '2',
        dewasa: 1,
        anak: 0,
        nama: 'Uji Dua',
        email,
        email2: email,
      }),
    );
    expect(
      codeOf(
        await fail(
          saveProposalDraft(db(), { requestId: pending.id, actorId: staff.id, raw: raw() }),
        ),
      ),
    ).toBe('invalid_state');
    expect(
      codeOf(
        await fail(saveProposalDraft(db(), { requestId: uuidv7(), actorId: staff.id, raw: raw() })),
      ),
    ).toBe('request_not_found');
    expect(
      codeOf(
        await fail(
          saveProposalDraft(db(), { requestId: 'bukan-uuid', actorId: staff.id, raw: raw() }),
        ),
      ),
    ).toBe('request_not_found');
  });
});

describe('sendProposal', () => {
  it('proposal belum lengkap ditolak dengan kunci bidang, status tetap, tidak ada token', async () => {
    const c = await composing();
    await saveProposalDraft(db(), {
      requestId: c.id,
      actorId: c.staff.id,
      raw: { title: 'Baru judul' },
    });
    const e = await fail(sendProposal(db(), { requestId: c.id, actorId: c.staff.id }));
    expect(codeOf(e)).toBe('invalid_proposal');
    expect(Object.keys((e as { detail: { issues: object } }).detail.issues)).toContain(
      'priceTotal',
    );
    expect((await request(c.id)).status).toBe('in_progress');
    const [row] = await proposalRows(c.id);
    expect(row).toMatchObject({ status: 'draft', accessTokenHash: null, sentAt: null });
  });

  it('tanpa draf ditolak', async () => {
    const c = await composing();
    expect(codeOf(await fail(sendProposal(db(), { requestId: c.id, actorId: c.staff.id })))).toBe(
      'invalid_state',
    );
  });

  it('mengirim: status berubah, hanya hash token tersimpan, email tautan diantrekan, audit tercatat', async () => {
    const c = await composing();
    await saveProposalDraft(db(), { requestId: c.id, actorId: c.staff.id, raw: raw() });
    const s = await sendProposal(db(), { requestId: c.id, actorId: c.staff.id });
    expect(s).toMatchObject({ code: c.code, version: 1 });
    expect(s.token.length).toBeGreaterThanOrEqual(40);

    expect((await request(c.id)).status).toBe('proposal_sent');
    const [row] = await proposalRows(c.id);
    expect(row).toMatchObject({ status: 'sent', version: 1 });
    expect(row!.sentAt).toBeInstanceOf(Date);
    expect(row!.accessTokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row!.accessTokenHash).not.toContain(s.token);

    const mails = await db().select().from(outbox).where(eq(outbox.toAddress, c.email));
    const mail = mails.find((m) => m.template === 'proposal_sent');
    expect(mail).toBeTruthy();
    expect((mail!.payload as { link: string }).link).toBe(
      `/private-trip/proposal/${c.code}?t=${s.token}`,
    );

    const audit = (await db().select().from(auditLogs).where(eq(auditLogs.entityId, c.id))).find(
      (a) => a.action === 'proposal.sent',
    );
    expect(audit).toMatchObject({ actorId: c.staff.id });
    const dump = JSON.stringify(audit!.diff);
    expect(dump).not.toContain(s.token);
    expect(dump).not.toContain(c.email);
  });

  it('tidak bisa dikirim dua kali, dan tidak bisa disunting setelah terkirim', async () => {
    const x = await sent();
    expect(codeOf(await fail(sendProposal(db(), { requestId: x.id, actorId: x.staff.id })))).toBe(
      'invalid_state',
    );
    expect(
      codeOf(
        await fail(saveProposalDraft(db(), { requestId: x.id, actorId: x.staff.id, raw: raw() })),
      ),
    ).toBe('invalid_state');
  });

  it('dikirim serentak: hanya satu yang berhasil', async () => {
    const c = await composing();
    await saveProposalDraft(db(), { requestId: c.id, actorId: c.staff.id, raw: raw() });
    const results = await Promise.allSettled([
      sendProposal(db(), { requestId: c.id, actorId: c.staff.id }),
      sendProposal(db(), { requestId: c.id, actorId: c.staff.id }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(codeOf(rejected!.reason)).toBe('invalid_state');
    const mails = await db().select().from(outbox).where(eq(outbox.toAddress, c.email));
    expect(mails.filter((m) => m.template === 'proposal_sent')).toHaveLength(1);
  });

  it('masa berlaku yang sudah lewat saat dikirim ditolak', async () => {
    const c = await composing();
    await saveProposalDraft(db(), { requestId: c.id, actorId: c.staff.id, raw: raw() });
    const far = new Date(Date.now() + 30 * 86_400_000);
    const e = await fail(sendProposal(db(), { requestId: c.id, actorId: c.staff.id }, far));
    expect(codeOf(e)).toBe('invalid_proposal');
    expect((e as { detail: { issues: Record<string, string> } }).detail.issues.validUntil).toMatch(
      /setelah hari ini/,
    );
  });
});

describe('findProposalByAccess', () => {
  it('tampilan pelanggan: isi proposal, DP dari rumus bersama, tanpa data pribadi', async () => {
    const x = await sent();
    const view = await findProposalByAccess(db(), x.code, x.token);
    expect(view).not.toBeNull();
    expect(view!.sample).toBe(false);
    expect(view!.request).toMatchObject({ code: x.code, status: 'proposal_sent', participants: 3 });
    expect(view!.proposal).toMatchObject({ version: 1, status: 'sent', priceTotal: 14_500_000 });
    expect(view!.content).toMatchObject({
      title: 'Proposal perjalanan Yogyakarta untuk',
      priceBasis: 'per rombongan',
      included: ['Kendaraan privat', 'Hotel 2 malam'],
      excluded: ['Tiket pesawat'],
      customerNote: 'Halo, ini proposal kami.',
      settlementNote: 'Pelunasan H-7',
    });
    expect(view!.content.itinerary).toHaveLength(2);
    expect(view!.content.priceLines).toEqual([
      { label: 'Akomodasi', amount: 9_000_000 },
      { label: 'Transportasi', amount: 5_500_000 },
    ]);
    const percent = await currentDpPercent(db());
    const dp = dpFor(14_500_000, percent);
    expect(view!.dp).toEqual({ amount: dp, balance: 14_500_000 - dp });

    const dump = JSON.stringify(view);
    for (const pribadi of [x.email, 'Pelanggan Rahasia', '0812345', 'cerita pribadi']) {
      expect(dump).not.toContain(pribadi);
    }
    expect(dump).not.toContain('accessTokenHash');
  });

  it('token salah, kode salah, dan token milik permintaan lain semuanya null', async () => {
    const a = await sent();
    const b = await sent();
    expect(await findProposalByAccess(db(), a.code, 'token-salah')).toBeNull();
    expect(await findProposalByAccess(db(), a.code, '')).toBeNull();
    expect(await findProposalByAccess(db(), b.code, a.token)).toBeNull();
    expect(await findProposalByAccess(db(), 'RQ-9999-9999', a.token)).toBeNull();
    expect(await findProposalByAccess(db(), "RQ-2611-0001' OR 1=1 --", a.token)).toBeNull();
    expect(await findProposalByAccess(db(), a.code, a.token)).not.toBeNull();
  });

  it('draf tidak pernah terlihat pelanggan', async () => {
    const c = await composing();
    await saveProposalDraft(db(), { requestId: c.id, actorId: c.staff.id, raw: raw() });
    expect(await issueProposalAccess(db(), c.code)).toBeNull();
  });
});

describe('approveProposal', () => {
  it('menyetujui: waktu dan IP tercatat, permintaan Disetujui, audit tanpa pelaku', async () => {
    const x = await sent();
    const res = await approveProposal(db(), { code: x.code, token: x.token, ip: '203.0.113.5' });
    expect(res.version).toBe(1);
    expect((await request(x.id)).status).toBe('approved');
    const [row] = await proposalRows(x.id);
    expect(row).toMatchObject({ status: 'approved', approvedIp: '203.0.113.5' });
    expect(row!.approvedAt).toBeInstanceOf(Date);
    const audit = (await db().select().from(auditLogs).where(eq(auditLogs.entityId, x.id))).find(
      (a) => a.action === 'proposal.approved',
    );
    expect(audit).toMatchObject({ actorId: null, ip: '203.0.113.5' });
    // Setelah disetujui tautan tetap bisa dibuka (halaman Disetujui).
    const view = await findProposalByAccess(db(), x.code, x.token);
    expect(view!.proposal.status).toBe('approved');
  });

  it('tanpa IP tetap tercatat dengan penanda (skema mewajibkan IP)', async () => {
    const x = await sent();
    await approveProposal(db(), { code: x.code, token: x.token });
    const [row] = await proposalRows(x.id);
    expect(row!.approvedIp).toBe('tidak-diketahui');
  });

  it('tidak bisa disetujui dua kali; dua klik serentak hanya satu yang berhasil', async () => {
    const x = await sent();
    const results = await Promise.allSettled([
      approveProposal(db(), { code: x.code, token: x.token, ip: '203.0.113.6' }),
      approveProposal(db(), { code: x.code, token: x.token, ip: '203.0.113.7' }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(codeOf(rejected!.reason)).toBe('invalid_state');
    expect((await auditActions(x.id)).filter((a) => a === 'proposal.approved')).toHaveLength(1);
  });

  it('token salah: proposal_not_found, tidak ada yang berubah', async () => {
    const x = await sent();
    expect(codeOf(await fail(approveProposal(db(), { code: x.code, token: 'salah' })))).toBe(
      'proposal_not_found',
    );
    expect((await request(x.id)).status).toBe('proposal_sent');
  });

  it('masa berlaku lewat: proposal_expired dan status tetap', async () => {
    const x = await sent();
    const far = new Date(Date.now() + 40 * 86_400_000);
    expect(codeOf(await fail(approveProposal(db(), { code: x.code, token: x.token }, far)))).toBe(
      'proposal_expired',
    );
    expect((await request(x.id)).status).toBe('proposal_sent');
  });
});

describe('requestRevision', () => {
  it('revisi: catatan tersimpan di proposal (bukan di audit), permintaan Revisi diminta', async () => {
    const x = await sent();
    await requestRevision(db(), {
      code: x.code,
      token: x.token,
      note: '  Mohon tambah opsi hotel dekat Malioboro  ',
      ip: '203.0.113.8',
    });
    expect((await request(x.id)).status).toBe('revision_requested');
    const [row] = await proposalRows(x.id);
    expect(row).toMatchObject({
      status: 'rejected',
      revisionNote: 'Mohon tambah opsi hotel dekat Malioboro',
    });
    const audits = await db().select().from(auditLogs).where(eq(auditLogs.entityId, x.id));
    expect(JSON.stringify(audits.map((a) => a.diff))).not.toContain('Malioboro');
    expect(audits.map((a) => a.action)).toContain('proposal.revision_requested');
    // Pelanggan masih bisa membuka tautannya untuk melihat statusnya.
    expect((await findProposalByAccess(db(), x.code, x.token))!.proposal.revisionNote).toMatch(
      /Malioboro/,
    );
  });

  it('catatan wajib 3 sampai 1000 karakter, dan tidak mengubah apa pun bila gagal', async () => {
    const x = await sent();
    for (const note of ['', '  ', 'ab', 'x'.repeat(1001)]) {
      expect(
        codeOf(await fail(requestRevision(db(), { code: x.code, token: x.token, note }))),
      ).toBe('reason_required');
    }
    expect((await request(x.id)).status).toBe('proposal_sent');
  });

  it('setuju dan revisi serentak: tepat satu yang menang, keadaan akhir konsisten', async () => {
    const x = await sent();
    const results = await Promise.allSettled([
      approveProposal(db(), { code: x.code, token: x.token, ip: '203.0.113.9' }),
      requestRevision(db(), { code: x.code, token: x.token, note: 'Mohon ubah itinerary' }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const req = await request(x.id);
    const [row] = await proposalRows(x.id);
    expect(
      (req.status === 'approved' && row!.status === 'approved') ||
        (req.status === 'revision_requested' && row!.status === 'rejected'),
    ).toBe(true);
  });

  it('masa berlaku lewat: proposal_expired', async () => {
    const x = await sent();
    const far = new Date(Date.now() + 40 * 86_400_000);
    expect(
      codeOf(
        await fail(
          requestRevision(db(), { code: x.code, token: x.token, note: 'Terlambat ya' }, far),
        ),
      ),
    ).toBe('proposal_expired');
  });
});

describe('versi baru setelah revisi', () => {
  it('admin menyusun versi 2, versi 1 digantikan dan tautannya mati, token baru berlaku', async () => {
    const x = await sent();
    await requestRevision(db(), {
      code: x.code,
      token: x.token,
      note: 'Mohon turunkan harga sedikit',
    });

    // Menyimpan draf saat Revisi diminta membuat versi 2 dan mengembalikan permintaan ke Menyusun proposal.
    const saved = await saveProposalDraft(db(), {
      requestId: x.id,
      actorId: x.staff.id,
      raw: raw({ priceLines: [], priceTotal: 13_900_000 }),
    });
    expect(saved).toMatchObject({ version: 2, ready: true });
    expect((await request(x.id)).status).toBe('in_progress');
    expect((await listProposalVersions(db(), x.id)).map((v) => [v.version, v.status])).toEqual([
      [2, 'draft'],
      [1, 'rejected'],
    ]);

    const second = await sendProposal(db(), { requestId: x.id, actorId: x.staff.id });
    expect(second.version).toBe(2);
    expect((await listProposalVersions(db(), x.id)).map((v) => [v.version, v.status])).toEqual([
      [2, 'sent'],
      [1, 'superseded'],
    ]);
    // Tautan versi 1 mati; tautan versi 2 hidup.
    expect(await findProposalByAccess(db(), x.code, x.token)).toBeNull();
    const view = await findProposalByAccess(db(), x.code, second.token);
    expect(view!.proposal).toMatchObject({ version: 2, priceTotal: 13_900_000 });
    expect((await request(x.id)).status).toBe('proposal_sent');
  });
});

describe('loadComposerBase', () => {
  it('belum ada versi: null (form memakai bawaan permintaan)', async () => {
    const c = await composing();
    expect(await loadComposerBase(db(), c.id)).toBeNull();
  });

  it('draf tersimpan menjadi titik awal', async () => {
    const c = await composing();
    await saveProposalDraft(db(), { requestId: c.id, actorId: c.staff.id, raw: raw() });
    const base = await loadComposerBase(db(), c.id);
    expect(base).toMatchObject({ version: 1, isDraft: true, basedOn: null });
    expect(base!.input.title).toBe('Proposal perjalanan Yogyakarta untuk');
  });

  it('setelah revisi, versi baru dimulai dari ISI versi sebelumnya dengan masa berlaku diatur ulang', async () => {
    const x = await sent();
    const old = addDaysIso(jakartaToday(), 3);
    await db()
      .update(proposals)
      .set({ validUntil: new Date(`${old}T16:59:59Z`) })
      .where(eq(proposals.quoteRequestId, x.id));
    await requestRevision(db(), { code: x.code, token: x.token, note: 'Mohon revisi itinerary' });

    const base = await loadComposerBase(db(), x.id);
    expect(base).toMatchObject({ version: 2, isDraft: false, basedOn: 1 });
    expect(base!.input.itinerary).toHaveLength(2);
    expect(base!.input.priceTotal).toBe(14_500_000);
    expect(base!.input.included).toEqual(['Kendaraan privat', 'Hotel 2 malam']);
    expect(base!.input.validUntil).toBe(addDaysIso(jakartaToday(), 14));

    // Setelah disimpan, ia menjadi draf versi 2 dan tidak membuat versi ketiga.
    await saveProposalDraft(db(), {
      requestId: x.id,
      actorId: x.staff.id,
      raw: raw({ priceLines: [], priceTotal: 13_000_000 }),
    });
    expect(await loadComposerBase(db(), x.id)).toMatchObject({ version: 2, isDraft: true });
    expect((await listProposalVersions(db(), x.id)).map((v) => v.version)).toEqual([2, 1]);
  });
});

describe('issueProposalAccess', () => {
  it('menerbitkan token baru dan mencabut yang lama', async () => {
    const x = await sent();
    const fresh = await issueProposalAccess(db(), x.code);
    expect(fresh).toBeTruthy();
    expect(fresh).not.toBe(x.token);
    expect(await findProposalByAccess(db(), x.code, x.token)).toBeNull();
    expect(await findProposalByAccess(db(), x.code, fresh!)).not.toBeNull();
  });

  it('juga untuk proposal yang disetujui atau diminta revisi; null untuk kode tak dikenal', async () => {
    const approved = await sent();
    await approveProposal(db(), { code: approved.code, token: approved.token, ip: '203.0.113.1' });
    expect(await issueProposalAccess(db(), approved.code)).toBeTruthy();
    expect(await issueProposalAccess(db(), 'RQ-9999-9999')).toBeNull();
    expect(await issueProposalAccess(db(), 'bukan-kode')).toBeNull();
  });
});

describe('expireStaleProposals', () => {
  it('permintaan yang proposalnya lewat masa berlaku menjadi Kedaluwarsa; idempotent', async () => {
    const x = await sent();
    const fresh = await sent();
    const far = new Date(Date.now() + 40 * 86_400_000);
    const n = await expireStaleProposals(db(), far, 500);
    expect(n).toBeGreaterThanOrEqual(2);
    expect((await request(x.id)).status).toBe('expired');
    expect((await request(fresh.id)).status).toBe('expired');
    expect(await auditActions(x.id)).toContain('quote_request.expired');
    expect(await expireStaleProposals(db(), far, 500)).toBe(0);
  });

  it('tidak menyentuh proposal yang masih berlaku, sudah disetujui, atau diminta revisi', async () => {
    const live = await sent();
    const approved = await sent();
    await approveProposal(db(), { code: approved.code, token: approved.token, ip: '203.0.113.2' });
    const revision = await sent();
    await requestRevision(db(), {
      code: revision.code,
      token: revision.token,
      note: 'Mohon revisi',
    });

    await expireStaleProposals(db(), new Date(), 500);
    expect((await request(live.id)).status).toBe('proposal_sent');
    const far = new Date(Date.now() + 40 * 86_400_000);
    await expireStaleProposals(db(), far, 500);
    expect((await request(approved.id)).status).toBe('approved');
    expect((await request(revision.id)).status).toBe('revision_requested');
  });
});
