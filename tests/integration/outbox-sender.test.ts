import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { outbox } from '../../src/server/db/schema';
import { queueEmail } from '../../src/server/outbox';
import {
  BACKOFF_MINUTES,
  EmailSendError,
  MAX_ATTEMPTS,
  processOutbox,
  type EmailTransport,
  type OutgoingEmail,
} from '../../src/server/email';

afterAll(async () => {
  await closeDb();
});

const db = () => getDb();
const SITE = 'https://arunika.example';
const FROM = 'Arunika Journey <halo@arunika.example>';

// Tes integrasi berjalan berurutan; antrean dikosongkan agar hitungan tidak bercampur dengan berkas lain.
afterEach(() => {
  vi.useRealTimers();
});

beforeEach(async () => {
  await db().delete(outbox);
});

function fake(behavior: (e: OutgoingEmail) => void | Promise<void> = () => {}) {
  const sent: OutgoingEmail[] = [];
  const transport: EmailTransport = {
    name: 'fake',
    async send(e) {
      await behavior(e);
      sent.push(e);
    },
  };
  return { transport, sent };
}
const run = (
  transport: EmailTransport,
  extra: { now?: Date; batch?: number; maxAttempts?: number } = {},
) => processOutbox(db(), { transport, from: FROM, siteUrl: SITE, ...extra });
const rowOf = async (to: string) =>
  (await db().select().from(outbox).where(eq(outbox.toAddress, to)))[0]!;

const proposalMail = (to: string) =>
  queueEmail(db(), {
    template: 'proposal_sent',
    to,
    payload: {
      code: 'RQ-2611-0001',
      name: 'Sinta',
      link: '/private-trip/proposal/RQ-2611-0001?t=TOKEN-RAHASIA',
      validUntil: '2026-12-10T16:59:59.000Z',
    },
  });

describe('processOutbox', () => {
  it('mengirim email tertunda, menandai sent, dan menghapus tautan bertoken dari payload', async () => {
    await proposalMail('a@uji.example');
    const { transport, sent } = fake();
    const r = await run(transport);
    expect(r).toEqual({ sent: 1, retried: 0, failed: 0 });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ from: FROM, to: 'a@uji.example' });
    expect(sent[0]!.headers).toBeUndefined();
    expect(sent[0]!.text).toContain(`${SITE}/private-trip/proposal/RQ-2611-0001?t=TOKEN-RAHASIA`);

    const row = await rowOf('a@uji.example');
    expect(row).toMatchObject({ status: 'sent', attempts: 1, lastError: null });
    expect(row.sentAt).toBeInstanceOf(Date);
    expect(row.payload).not.toHaveProperty('link');
    expect(JSON.stringify(row.payload)).not.toContain('TOKEN-RAHASIA');
    expect(row.payload).toMatchObject({ code: 'RQ-2611-0001' });
  });

  it('tautan berhenti Beri tahu saya ikut terkirim lalu dihapus dari payload', async () => {
    await queueEmail(db(), {
      template: 'waitlist_schedule_open',
      to: 'wl@uji.example',
      payload: {
        paket: 'Bromo',
        link: '/trips/bromo#pesan',
        unsubscribe: '/beri-tahu/berhenti?t=ID.TANDA-RAHASIA',
      },
    });
    const { transport, sent } = fake();
    await run(transport);
    expect(sent[0]!.text).toContain(`${SITE}/beri-tahu/berhenti?t=ID.TANDA-RAHASIA`);
    expect(sent[0]!.headers).toEqual({
      'List-Unsubscribe': `<${SITE}/beri-tahu/satu-klik?t=ID.TANDA-RAHASIA>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
    const row = await rowOf('wl@uji.example');
    expect(row.payload).not.toHaveProperty('unsubscribe');
    expect(JSON.stringify(row.payload)).not.toContain('TANDA-RAHASIA');
    expect(row.payload).toMatchObject({ paket: 'Bromo' });
  });

  it('tidak mengirim dua kali: baris sent tidak diambil lagi', async () => {
    await proposalMail('b@uji.example');
    const { transport, sent } = fake();
    await run(transport);
    await run(transport);
    expect(sent).toHaveLength(1);
  });

  it('email yang dijadwalkan nanti belum dikirim', async () => {
    await queueEmail(db(), {
      template: 'quote_request_received',
      to: 'c@uji.example',
      payload: { code: 'RQ-2611-0002', name: 'C' },
      scheduledAt: new Date(Date.now() + 3_600_000),
    });
    const { transport, sent } = fake();
    expect(await run(transport)).toEqual({ sent: 0, retried: 0, failed: 0 });
    expect(sent).toHaveLength(0);
    expect((await rowOf('c@uji.example')).status).toBe('pending');
  });

  it('gagal sementara: tetap pending, percobaan naik, jadwal digeser, galat singkat tanpa isi', async () => {
    await proposalMail('d@uji.example');
    // Jam JS diberi selisih ke depan: scheduled_at bermikrodetik, new Date() hanya milidetik (lihat tes jam tertinggal).
    const now = new Date(Date.now() + 1000);
    const { transport } = fake(() => {
      throw new EmailSendError('penyedia email menjawab 503', true);
    });
    expect(await run(transport, { now })).toEqual({ sent: 0, retried: 1, failed: 0 });
    const row = await rowOf('d@uji.example');
    expect(row).toMatchObject({
      status: 'pending',
      attempts: 1,
      lastError: 'penyedia email menjawab 503',
    });
    expect(row.scheduledAt.getTime()).toBe(now.getTime() + BACKOFF_MINUTES[0]! * 60_000);
    expect(row.payload).toHaveProperty('link');

    // Belum jatuh tempo: tidak dicoba lagi di pemanggilan berikutnya.
    expect(await run(transport, { now })).toEqual({ sent: 0, retried: 0, failed: 0 });
    // Setelah jatuh tempo dicoba lagi, dan sukses kali ini.
    const ok = fake();
    const later = new Date(now.getTime() + 2 * 60_000);
    expect(await run(ok.transport, { now: later })).toEqual({ sent: 1, retried: 0, failed: 0 });
    expect(await rowOf('d@uji.example')).toMatchObject({
      status: 'sent',
      attempts: 2,
      lastError: null,
    });
  });

  it('gagal permanen langsung failed; tidak diulang', async () => {
    await proposalMail('e@uji.example');
    const { transport } = fake(() => {
      throw new EmailSendError('penyedia email menjawab 422', false);
    });
    expect(await run(transport)).toEqual({ sent: 0, retried: 0, failed: 1 });
    expect(await rowOf('e@uji.example')).toMatchObject({ status: 'failed', attempts: 1 });
    expect(await run(transport)).toEqual({ sent: 0, retried: 0, failed: 0 });
  });

  it('percobaan melewati batas menjadi failed', async () => {
    await proposalMail('f@uji.example');
    const { transport } = fake(() => {
      throw new EmailSendError('penyedia email menjawab 500', true);
    });
    let now = new Date(Date.now() + 1000);
    for (let i = 0; i < MAX_ATTEMPTS - 1; i++) {
      expect((await run(transport, { now })).retried).toBe(1);
      now = new Date(now.getTime() + 24 * 3_600_000);
    }
    expect((await run(transport, { now })).failed).toBe(1);
    expect(await rowOf('f@uji.example')).toMatchObject({
      status: 'failed',
      attempts: MAX_ATTEMPTS,
    });
  });

  it('galat tak dikenal diperlakukan dapat diulang dan pesannya tidak bocor', async () => {
    await proposalMail('g@uji.example');
    const { transport } = fake(() => {
      throw new Error('detail internal TOKEN-RAHASIA g@uji.example');
    });
    expect((await run(transport)).retried).toBe(1);
    const row = await rowOf('g@uji.example');
    expect(row.lastError).toBe('pengiriman gagal');
  });

  it('template tidak dikenal: failed tanpa memanggil penyedia', async () => {
    await queueEmail(db(), { template: 'tidak_ada', to: 'h@uji.example', payload: {} });
    const { transport, sent } = fake();
    expect(await run(transport)).toEqual({ sent: 0, retried: 0, failed: 1 });
    expect(sent).toHaveLength(0);
    expect(await rowOf('h@uji.example')).toMatchObject({
      status: 'failed',
      lastError: 'template tidak dikenal',
    });
  });

  it('baris yang baru diantrekan langsung jatuh tempo walau jam JavaScript tertinggal sub-milidetik dari jam database', async () => {
    // scheduled_at bermikrodetik (jam database), sedangkan new Date() hanya milidetik: pada mesin cepat (runner CI) pengirim
    // yang memakai jam JavaScript menganggap baris yang baru masuk belum jatuh tempo. Jam JS dimundurkan di sini untuk
    // meniru keadaan itu secara pasti, bukan berharap kebetulan waktu.
    await proposalMail('lag@uji.example');
    const [{ scheduledAt }] = await db().select({ scheduledAt: outbox.scheduledAt }).from(outbox);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(scheduledAt!.getTime() - 5));
    const { transport, sent } = fake();
    expect(await run(transport)).toEqual({ sent: 1, retried: 0, failed: 0 });
    expect(sent).toHaveLength(1);
  });

  it('kanal bukan email tidak disentuh', async () => {
    await db()
      .insert(outbox)
      .values({ channel: 'whatsapp', template: 'x', toAddress: 'i@uji.example', payload: {} });
    const { transport, sent } = fake();
    await run(transport);
    expect(sent).toHaveLength(0);
    expect((await rowOf('i@uji.example')).status).toBe('pending');
  });

  it('batas per putaran dihormati dan urutan paling lama dahulu', async () => {
    const t0 = Date.now() - 10_000;
    for (let i = 0; i < 3; i++) {
      await queueEmail(db(), {
        template: 'quote_request_received',
        to: `urut${i}@uji.example`,
        payload: { code: `RQ-2611-000${i}`, name: 'U' },
        scheduledAt: new Date(t0 + i * 1000),
      });
    }
    const { transport, sent } = fake();
    expect(await run(transport, { batch: 2 })).toEqual({ sent: 2, retried: 0, failed: 0 });
    expect(sent.map((s) => s.to)).toEqual(['urut0@uji.example', 'urut1@uji.example']);
    expect((await rowOf('urut2@uji.example')).status).toBe('pending');
  });

  it('dua pengirim bersamaan tidak mengirim email yang sama dua kali', async () => {
    for (let i = 0; i < 6; i++) {
      await queueEmail(db(), {
        template: 'quote_request_received',
        to: `par${i}@uji.example`,
        payload: { code: `RQ-2611-010${i}`, name: 'P' },
      });
    }
    const { transport, sent } = fake(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    const [a, b] = await Promise.all([run(transport), run(transport)]);
    expect(a.sent + b.sent).toBe(6);
    expect(new Set(sent.map((s) => s.to)).size).toBe(6);
    expect(sent).toHaveLength(6);
  });
});
