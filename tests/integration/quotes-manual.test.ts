import { afterAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import { auditLogs, outbox, quoteRequests, users } from '../../src/server/db/schema';
import {
  MAX_REQUESTS_PER_EMAIL_PER_DAY,
  manualSourceLabel,
  parseRequestInput,
  submitQuoteRequest,
} from '../../src/features/quotes';

afterAll(async () => {
  await closeDb();
});

const db = () => getDb();
const uid = () => uuidv7().slice(-12);
const later = () => new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10);

function input(email = `rqm-${uid()}@uji.example`) {
  return parseRequestInput({
    tujuan: ['Bromo'],
    tanggal: later(),
    fleksibel: false,
    durasi: '3',
    dewasa: 2,
    anak: 0,
    anggaran: 'belum-tahu',
    cerita: 'Dipesan lewat telepon.',
    nama: 'Nadia Putri',
    email,
    email2: email,
    telepon: '0812 3456 7890',
    sumber: '',
  });
}

async function staff() {
  const [u] = await db()
    .insert(users)
    .values({
      email: `rqm-${uid()}@uji.example`,
      name: 'Staf Uji',
      role: 'admin_ops',
      status: 'active',
    })
    .returning();
  return u!;
}

describe('request Private Trip dicatat staf', () => {
  it('tersimpan sebagai pending_review dengan sumber saluran staf, pencatat menjadi PIC, audit dan email penerimaan', async () => {
    const s = await staff();
    const data = input();
    const row = await submitQuoteRequest(db(), data, {
      manual: { actorId: s.id, channel: 'telepon' },
    });
    expect(row.code).toMatch(/^RQ-\d{4}-\d{4}$/);
    expect(row.status).toBe('pending_review');

    const [saved] = await db().select().from(quoteRequests).where(eq(quoteRequests.id, row.id));
    expect(saved?.source).toBe('staf-telepon');
    expect(saved?.assignedTo).toBe(s.id);
    expect(saved?.contactEmail).toBe(data.email);
    expect(manualSourceLabel(saved!.source)).toBe('Dicatat staf (Telepon)');

    const [log] = await db()
      .select()
      .from(auditLogs)
      .where(
        and(eq(auditLogs.entityId, row.id), eq(auditLogs.action, 'quote_request.created_manual')),
      );
    expect(log?.actorId).toBe(s.id);
    const text = JSON.stringify(log!.diff);
    expect(text).toContain('telepon');
    for (const secret of ['Nadia', data.email, '081234567890', 'Dipesan lewat telepon']) {
      expect(text).not.toContain(secret);
    }
    const mails = await db()
      .select()
      .from(outbox)
      .where(and(eq(outbox.toAddress, data.email), eq(outbox.template, 'quote_request_received')));
    expect(mails).toHaveLength(1);
  });

  it('tidak kena batas per email, sedangkan form publik tetap kena batas', async () => {
    const s = await staff();
    const email = `rqm-${uid()}@uji.example`;
    for (let i = 0; i < MAX_REQUESTS_PER_EMAIL_PER_DAY + 2; i++) {
      await submitQuoteRequest(db(), input(email), {
        manual: { actorId: s.id, channel: 'whatsapp' },
      });
    }
    const all = await db()
      .select({ id: quoteRequests.id })
      .from(quoteRequests)
      .where(eq(quoteRequests.contactEmail, email));
    expect(all).toHaveLength(MAX_REQUESTS_PER_EMAIL_PER_DAY + 2);
    await expect(submitQuoteRequest(db(), input(email))).rejects.toMatchObject({
      code: 'too_many_requests',
    });
  });

  it('permintaan web biasa tetap tanpa PIC dan memakai sumber dari form', async () => {
    const row = await submitQuoteRequest(db(), { ...input(), sumber: 'journal' });
    const [saved] = await db().select().from(quoteRequests).where(eq(quoteRequests.id, row.id));
    expect(saved?.assignedTo).toBeNull();
    expect(saved?.source).toBe('journal');
    const [log] = await db()
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, row.id), eq(auditLogs.action, 'quote_request.submitted')));
    expect(log?.actorId).toBeNull();
  });

  it('label sumber hanya untuk saluran yang dikenal', () => {
    expect(manualSourceLabel('staf-langsung')).toBe('Dicatat staf (Datang langsung)');
    expect(manualSourceLabel('staf-<script>')).toBeNull();
    expect(manualSourceLabel('journal')).toBeNull();
    expect(manualSourceLabel(null)).toBeNull();
  });
});
