import { afterAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import { auditLogs, contactMessages, outbox, users } from '../../src/server/db/schema';
import {
  ContactError,
  MAX_MESSAGES_PER_EMAIL_PER_DAY,
  countNewMessages,
  deleteMessage,
  getMessage,
  listMessages,
  parseContactInput,
  setMessageReplied,
  submitContactMessage,
} from '../../src/features/contact';
import { makeBooking, makeSchedule, makeTrip } from './factories';

const db = () => getDb();
const uid = () => uuidv7().slice(-12);

afterAll(async () => {
  await closeDb();
});

const input = (email: string, over: Record<string, string> = {}) =>
  parseContactInput({
    topik: 'Pembayaran',
    nama: 'Pengirim Uji',
    email,
    pesan: 'Bukti transfer saya belum diverifikasi, mohon dicek.',
    ...over,
  });

const staff = async (role: 'owner' | 'admin_ops' = 'admin_ops') => {
  const [u] = await db()
    .insert(users)
    .values({ email: `ct-staf-${uid()}@uji.example`, name: 'Staf Uji', role, status: 'active' })
    .returning();
  return u!;
};

const errorCode = async (op: Promise<unknown>) => {
  try {
    await op;
  } catch (e) {
    if (e instanceof ContactError) return e.code;
    throw e;
  }
  return null;
};

describe('submitContactMessage', () => {
  it('menyimpan pesan, menulis audit tanpa data pribadi, dan mengantre email tanda terima', async () => {
    const email = `ct-${uid()}@uji.example`;
    const saved = await submitContactMessage(db(), input(email, { whatsapp: '0812 3456 7890' }), {
      ip: '203.0.113.9',
    });

    const [row] = await db().select().from(contactMessages).where(eq(contactMessages.id, saved.id));
    expect(row).toMatchObject({
      email,
      phone: '081234567890',
      topic: 'Pembayaran',
      bookingCode: null,
      status: 'new',
      repliedAt: null,
    });

    const [audit] = await db()
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, saved.id), eq(auditLogs.action, 'contact.received')));
    expect(audit).toBeDefined();
    const diff = JSON.stringify(audit!.diff);
    expect(diff).not.toContain(email);
    expect(diff).not.toContain('Pengirim Uji');
    expect(diff).not.toContain('Bukti transfer');

    const mails = await db().select().from(outbox).where(eq(outbox.toAddress, email));
    expect(mails.map((m) => m.template)).toEqual(['contact_received']);
    expect(JSON.stringify(mails[0]!.payload)).not.toContain('Bukti transfer');
  });

  it('membatasi jumlah pesan per email dalam 24 jam (huruf besar-kecil tidak berpengaruh)', async () => {
    const email = `ct-batas-${uid()}@uji.example`;
    for (let i = 0; i < MAX_MESSAGES_PER_EMAIL_PER_DAY; i++) {
      await submitContactMessage(db(), input(email));
    }
    expect(await errorCode(submitContactMessage(db(), input(email.toUpperCase())))).toBe(
      'too_many_messages',
    );
    // Sehari kemudian boleh lagi.
    const tomorrow = new Date(Date.now() + 25 * 3600_000);
    await expect(
      submitContactMessage(db(), input(email), { now: tomorrow }),
    ).resolves.toBeDefined();
  });
});

describe('kotak masuk', () => {
  it('daftar per tab, pencarian, tandai dibalas, buka lagi, dan hitungan', async () => {
    const tag = `ct-list-${uid()}`;
    const a = await submitContactMessage(db(), input(`${tag}-a@uji.example`));
    const b = await submitContactMessage(db(), input(`${tag}-b@uji.example`));
    const admin = await staff();

    const before = await listMessages(db(), { tab: 'baru', q: tag });
    expect(before.items.map((i) => i.id).sort()).toEqual([a.id, b.id].sort());
    expect(before.counts).toEqual({ baru: 2, dibalas: 0, semua: 2 });
    const totalNew = await countNewMessages(db());
    expect(totalNew).toBeGreaterThanOrEqual(2);

    await setMessageReplied(db(), { id: a.id, actorId: admin.id, replied: true });
    const after = await listMessages(db(), { tab: 'dibalas', q: tag });
    expect(after.items.map((i) => i.id)).toEqual([a.id]);
    expect(after.counts).toEqual({ baru: 1, dibalas: 1, semua: 2 });

    const detail = await getMessage(db(), a.id);
    expect(detail).toMatchObject({ status: 'replied', repliedByName: 'Staf Uji' });
    expect(detail!.repliedAt).toBeInstanceOf(Date);

    // Menandai dua kali ditolak (status sudah berubah).
    expect(
      await errorCode(setMessageReplied(db(), { id: a.id, actorId: admin.id, replied: true })),
    ).toBe('invalid_state');

    await setMessageReplied(db(), { id: a.id, actorId: admin.id, replied: false });
    expect(await getMessage(db(), a.id)).toMatchObject({
      status: 'new',
      repliedAt: null,
      repliedByName: null,
    });

    const actions = await db()
      .select({ action: auditLogs.action })
      .from(auditLogs)
      .where(eq(auditLogs.entityId, a.id));
    expect(actions.map((r) => r.action).sort()).toEqual(
      ['contact.received', 'contact.reopened', 'contact.replied'].sort(),
    );
  });

  it('kode yang disebut ditautkan hanya bila booking memang ada', async () => {
    const trip = await makeTrip({ slug: `ct-${uid()}`, title: `Kontak ${uid()}` });
    const schedule = await makeSchedule(trip.id);
    // Kode berformat asli (faktori memakai ARJ-T-...), angka acak agar tidak bentrok dengan kode lain.
    const code = `ARJ-0001-${String(Math.floor(Math.random() * 900_000) + 100_000)}`;
    const booking = await makeBooking(schedule.id, { code });

    const found = await submitContactMessage(
      db(),
      input(`ct-kode-${uid()}@uji.example`, { kode: booking.code }),
    );
    expect((await getMessage(db(), found.id))!.linked).toEqual({
      kind: 'booking',
      id: booking.id,
      code: booking.code,
    });

    const missing = await submitContactMessage(
      db(),
      input(`ct-kode-${uid()}@uji.example`, { kode: 'ARJ-0002-0000' }),
    );
    const m = await getMessage(db(), missing.id);
    expect(m!.bookingCode).toBe('ARJ-0002-0000');
    expect(m!.linked).toBeNull();
  });

  it('hanya Owner yang menghapus pesan; hapus tercatat di audit', async () => {
    const msg = await submitContactMessage(db(), input(`ct-hapus-${uid()}@uji.example`));
    const admin = await staff('admin_ops');
    const owner = await staff('owner');

    expect(
      await errorCode(deleteMessage(db(), { id: msg.id, actorId: admin.id, role: 'admin_ops' })),
    ).toBe('forbidden');
    expect(await getMessage(db(), msg.id)).not.toBeNull();

    await deleteMessage(db(), { id: msg.id, actorId: owner.id, role: 'owner' });
    expect(await getMessage(db(), msg.id)).toBeNull();
    expect(
      await errorCode(deleteMessage(db(), { id: msg.id, actorId: owner.id, role: 'owner' })),
    ).toBe('message_not_found');

    const [audit] = await db()
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, msg.id), eq(auditLogs.action, 'contact.deleted')));
    expect(audit?.actorId).toBe(owner.id);
  });
});
