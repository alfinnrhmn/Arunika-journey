import { afterAll, describe, expect, it } from 'vitest';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import { proposals } from '../../src/server/db/schema';
import {
  findRequestForLookup,
  parseRequestInput,
  submitQuoteRequest,
} from '../../src/features/quotes';

afterAll(async () => {
  await closeDb();
});

const db = () => getDb();
const uid = () => uuidv7().slice(-12);
const later = () => new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10);

async function makeRequest(over: Record<string, unknown> = {}) {
  const email = `cs-${uid()}@example.com`;
  const input = parseRequestInput({
    tujuan: ['Bromo', 'Dieng'],
    tanggal: later(),
    durasi: '3',
    dewasa: 2,
    anak: 1,
    nama: 'Rahasia Pelanggan',
    email,
    email2: email,
    telepon: '812 3456 7890',
    cerita: 'cerita pribadi yang tidak boleh bocor',
    ...over,
  });
  const saved = await submitQuoteRequest(db(), input);
  return { email, code: saved.code, id: saved.id };
}

type ProposalStatus = 'draft' | 'sent' | 'approved' | 'rejected' | 'superseded';
async function makeProposal(
  quoteRequestId: string,
  version: number,
  status: ProposalStatus,
  over: Partial<typeof proposals.$inferInsert> = {},
) {
  const sent = status === 'draft' ? null : new Date(Date.now() - 3600_000 * version);
  await db()
    .insert(proposals)
    .values({
      quoteRequestId,
      version,
      status,
      priceTotal: 4_800_000,
      validUntil: new Date(Date.now() + 7 * 86_400_000),
      sentAt: sent,
      ...(status === 'approved' ? { approvedAt: new Date(), approvedIp: '203.0.113.1' } : {}),
      ...over,
    });
}

describe('findRequestForLookup', () => {
  it('menemukan permintaan dengan kode dan email yang cocok (huruf besar dan spasi diabaikan)', async () => {
    const r = await makeRequest();
    const view = await findRequestForLookup(db(), {
      code: ` ${r.code.toLowerCase()} `,
      email: `  ${r.email.toUpperCase()} `,
    });
    expect(view).not.toBeNull();
    expect(view!.request).toMatchObject({
      code: r.code,
      status: 'pending_review',
      destination: 'Bromo, Dieng',
      participants: 3,
      durationDays: 3,
    });
    expect(view!.proposal).toBeNull();
    expect(view!.sample).toBe(false);
    expect(view!.headline).toEqual({ lead: 'Bromo, Dieng untuk', em: 'Anda' });
  });

  it('tidak membocorkan data pribadi (nama, email, telepon, cerita)', async () => {
    const r = await makeRequest();
    const view = await findRequestForLookup(db(), { code: r.code, email: r.email });
    const dump = JSON.stringify(view);
    for (const pribadi of [r.email, 'Rahasia Pelanggan', '0812345', 'cerita pribadi']) {
      expect(dump).not.toContain(pribadi);
    }
  });

  it('kode salah, email salah, dan email milik permintaan lain semuanya null (tidak bisa dibedakan)', async () => {
    const a = await makeRequest();
    const b = await makeRequest();
    const ok = await findRequestForLookup(db(), { code: a.code, email: a.email });
    expect(ok).not.toBeNull();
    expect(
      await findRequestForLookup(db(), { code: a.code, email: 'lain@example.com' }),
    ).toBeNull();
    expect(await findRequestForLookup(db(), { code: a.code, email: b.email })).toBeNull();
    expect(await findRequestForLookup(db(), { code: 'RQ-9999-9999', email: a.email })).toBeNull();
  });

  it('kode salah bentuk dan email kosong ditolak tanpa mengakses database', async () => {
    const a = await makeRequest();
    for (const code of ['', 'ARJ-2611-0001', 'rq-2611', "RQ-2611-0001' OR 1=1 --", a.code + 'x']) {
      expect(await findRequestForLookup(db(), { code, email: a.email })).toBeNull();
    }
    expect(await findRequestForLookup(db(), { code: a.code, email: '' })).toBeNull();
    expect(await findRequestForLookup(db(), { code: a.code, email: '   ' })).toBeNull();
  });

  it('tanpa tujuan, judul memakai kalimat netral', async () => {
    const r = await makeRequest({ tujuan: [] });
    const view = await findRequestForLookup(db(), { code: r.code, email: r.email });
    expect(view!.headline.lead).toBe('Perjalanan untuk');
  });

  it('tujuan yang sangat panjang dipotong di judul', async () => {
    const r = await makeRequest({
      tujuan: Array.from({ length: 8 }, (_, i) => `Destinasi-${i}-panjang`),
    });
    const view = await findRequestForLookup(db(), { code: r.code, email: r.email });
    expect(view!.headline.lead.length).toBeLessThanOrEqual(60 + ' untuk'.length);
    expect(view!.headline.lead).toContain('...');
  });

  describe('proposal yang ikut', () => {
    it('draf dan versi yang sudah digantikan disembunyikan', async () => {
      const r = await makeRequest();
      await makeProposal(r.id, 1, 'superseded');
      await makeProposal(r.id, 2, 'draft');
      const view = await findRequestForLookup(db(), { code: r.code, email: r.email });
      expect(view!.proposal).toBeNull();
    });

    it('menampilkan versi tertinggi yang sudah dikirim, bukan draf yang lebih baru', async () => {
      const r = await makeRequest();
      await makeProposal(r.id, 1, 'sent');
      await makeProposal(r.id, 2, 'sent');
      await makeProposal(r.id, 3, 'draft');
      const view = await findRequestForLookup(db(), { code: r.code, email: r.email });
      expect(view!.proposal).toMatchObject({ version: 2, approvedAt: null });
      expect(view!.proposal!.sentAt).toBeInstanceOf(Date);
      expect(view!.proposal!.validUntil).toBeInstanceOf(Date);
    });

    it('proposal yang disetujui membawa waktu persetujuan, tanpa harga atau IP', async () => {
      const r = await makeRequest();
      await makeProposal(r.id, 1, 'approved');
      const view = await findRequestForLookup(db(), { code: r.code, email: r.email });
      expect(view!.proposal!.approvedAt).toBeInstanceOf(Date);
      const dump = JSON.stringify(view);
      expect(dump).not.toContain('4800000');
      expect(dump).not.toContain('203.0.113.1');
      expect(Object.keys(view!.proposal!).sort()).toEqual(
        ['approvedAt', 'sentAt', 'validUntil', 'version'].sort(),
      );
    });

    it('proposal permintaan lain tidak ikut', async () => {
      const a = await makeRequest();
      const b = await makeRequest();
      await makeProposal(b.id, 1, 'sent');
      const view = await findRequestForLookup(db(), { code: a.code, email: a.email });
      expect(view!.proposal).toBeNull();
    });
  });
});
