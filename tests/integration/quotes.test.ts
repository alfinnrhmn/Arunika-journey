import { afterAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import { auditLogs, outbox, quoteRequests } from '../../src/server/db/schema';
import {
  isQuoteError,
  MAX_REQUESTS_PER_EMAIL_PER_DAY,
  parseRequestInput,
  QuoteError,
  submitQuoteRequest,
} from '../../src/features/quotes';

afterAll(async () => {
  await closeDb();
});

const db = () => getDb();
const uid = () => uuidv7().slice(-12);
const today = () => new Date().toISOString().slice(0, 10);
/** Tanggal berangkat 90 hari ke depan (selalu sah terhadap jam asli). */
const later = () => new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10);

function input(over: Record<string, unknown> = {}) {
  const email = `rq-${uid()}@example.com`;
  return parseRequestInput({
    tujuan: ['Bromo', 'Dieng'],
    tanggal: later(),
    fleksibel: true,
    durasi: '3',
    dewasa: 2,
    anak: 1,
    anggaran: 'belum-tahu',
    cerita: 'Ingin sunrise dan kebun teh.',
    nama: 'Nadia Putri',
    email,
    email2: email,
    telepon: '812 3456 7890',
    sumber: 'journal',
    ...over,
  });
}

describe('submitQuoteRequest', () => {
  it('menyimpan permintaan berstatus pending_review dengan kode RQ dan semua isian', async () => {
    const data = input();
    const saved = await submitQuoteRequest(db(), data, { ip: '203.0.113.7' });
    expect(saved.code).toMatch(/^RQ-\d{4}-\d{4}$/);
    expect(saved.status).toBe('pending_review');

    const [row] = await db().select().from(quoteRequests).where(eq(quoteRequests.id, saved.id));
    expect(row).toMatchObject({
      code: saved.code,
      status: 'pending_review',
      contactName: 'Nadia Putri',
      contactEmail: data.email,
      contactPhone: '081234567890',
      destination: 'Bromo, Dieng',
      startDate: data.tanggal,
      flexibleDates: true,
      participants: 3,
      children: 1,
      durationDays: 3,
      budget: 'belum-tahu',
      notes: 'Ingin sunrise dan kebun teh.',
      source: 'journal',
      assignedTo: null,
    });
  });

  it('isian kosong disimpan sebagai null, bukan string kosong (kecuali telepon yang wajib ada kolomnya)', async () => {
    const saved = await submitQuoteRequest(
      db(),
      input({ tujuan: [], anggaran: '', cerita: '', sumber: '', telepon: '' }),
    );
    const [row] = await db().select().from(quoteRequests).where(eq(quoteRequests.id, saved.id));
    expect(row).toMatchObject({
      destination: null,
      budget: null,
      notes: null,
      source: null,
      contactPhone: '',
    });
  });

  it('nomor permintaan berurutan dan tidak pernah kembar', async () => {
    const a = await submitQuoteRequest(db(), input());
    const b = await submitQuoteRequest(db(), input());
    expect(a.code).not.toBe(b.code);
    const n = (c: string) => Number(c.slice(-4));
    expect(n(b.code)).toBe(n(a.code) + 1);
  });

  it('menulis audit tanpa data pribadi dan mengantrekan email penerimaan', async () => {
    const data = input({ nama: 'Rahasia Pelanggan', cerita: 'cerita pribadi panjang' });
    const saved = await submitQuoteRequest(db(), data, { ip: '203.0.113.9' });

    const audit = await db().select().from(auditLogs).where(eq(auditLogs.entityId, saved.id));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: 'quote_request.submitted',
      entity: 'quote_request',
      actorId: null,
      ip: '203.0.113.9',
    });
    const dump = JSON.stringify(audit[0]!.diff);
    expect(dump).toContain(saved.code);
    for (const pribadi of [data.email, 'Rahasia Pelanggan', 'cerita pribadi', '0812345']) {
      expect(dump).not.toContain(pribadi);
    }

    const mails = await db().select().from(outbox).where(eq(outbox.toAddress, data.email));
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({
      channel: 'email',
      template: 'quote_request_received',
      status: 'pending',
    });
    expect(mails[0]!.payload).toMatchObject({ code: saved.code });
  });

  it(`membatasi ${MAX_REQUESTS_PER_EMAIL_PER_DAY} permintaan per email per 24 jam, email lain tidak terpengaruh`, async () => {
    const email = `rq-${uid()}@example.com`;
    const make = () => input({ email, email2: email });
    for (let i = 0; i < MAX_REQUESTS_PER_EMAIL_PER_DAY; i++) {
      await submitQuoteRequest(db(), make());
    }
    const blocked = await submitQuoteRequest(db(), make()).catch((e: unknown) => e);
    expect(blocked).toBeInstanceOf(QuoteError);
    expect(isQuoteError(blocked) && blocked.code).toBe('too_many_requests');

    // Email lain tetap bisa.
    await expect(submitQuoteRequest(db(), input())).resolves.toBeTruthy();
    // Huruf besar pada email tidak menghindari batas (email sudah dinormalkan huruf kecil oleh validasi).
    const upper = parseRequestInput({
      ...make(),
      email: email.toUpperCase(),
      email2: email.toUpperCase(),
    });
    await expect(submitQuoteRequest(db(), upper)).rejects.toBeInstanceOf(QuoteError);
  });

  it('jendela batas 24 jam: permintaan lama tidak lagi dihitung', async () => {
    const email = `rq-${uid()}@example.com`;
    const make = () => input({ email, email2: email });
    for (let i = 0; i < MAX_REQUESTS_PER_EMAIL_PER_DAY; i++) {
      await submitQuoteRequest(db(), make());
    }
    await expect(submitQuoteRequest(db(), make())).rejects.toBeInstanceOf(QuoteError);
    const besok = new Date(Date.now() + 25 * 3600_000);
    await expect(submitQuoteRequest(db(), make(), { now: besok })).resolves.toBeTruthy();
  });

  it('pengiriman serentak dari email yang sama tidak melewati batas', async () => {
    const email = `rq-${uid()}@example.com`;
    const total = MAX_REQUESTS_PER_EMAIL_PER_DAY + 3;
    const results = await Promise.allSettled(
      Array.from({ length: total }, () =>
        submitQuoteRequest(db(), input({ email, email2: email })),
      ),
    );
    const ok = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(ok).toHaveLength(MAX_REQUESTS_PER_EMAIL_PER_DAY);
    expect(rejected).toHaveLength(3);
    for (const r of rejected) {
      expect(isQuoteError((r as PromiseRejectedResult).reason)).toBe(true);
    }
    const rows = await db()
      .select({ code: quoteRequests.code })
      .from(quoteRequests)
      .where(eq(quoteRequests.contactEmail, email));
    expect(rows).toHaveLength(MAX_REQUESTS_PER_EMAIL_PER_DAY);
    // Nomor dari pengiriman yang ditolak ikut batal (satu transaksi): tidak ada lubang di antara kode yang jadi.
    const nums = rows.map((r) => Number(r.code.slice(-4))).sort((a, b) => a - b);
    expect(new Set(nums).size).toBe(nums.length);
  });

  it('galat validasi tidak menyisakan baris apa pun', async () => {
    const before = await db().select({ id: quoteRequests.id }).from(quoteRequests);
    expect(() => input({ tanggal: '2020-01-01' })).toThrow(QuoteError);
    const after = await db().select({ id: quoteRequests.id }).from(quoteRequests);
    expect(after).toHaveLength(before.length);
  });
});

describe('constraint tabel quote_requests', () => {
  const base = () => ({
    code: `RQ-T-${uid()}`,
    contactName: 'Uji',
    contactEmail: `uji-${uid()}@example.com`,
    contactPhone: '',
    participants: 2,
    startDate: today(),
  });

  it('jumlah anak harus lebih kecil dari total peserta (minimal 1 dewasa)', async () => {
    await expect(
      db()
        .insert(quoteRequests)
        .values({ ...base(), children: 2 }),
    ).rejects.toThrow();
    await expect(
      db()
        .insert(quoteRequests)
        .values({ ...base(), children: -1 }),
    ).rejects.toThrow();
    await expect(
      db()
        .insert(quoteRequests)
        .values({ ...base(), children: 1 }),
    ).resolves.toBeTruthy();
  });
});
