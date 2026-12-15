import { afterAll, describe, expect, it } from 'vitest';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import {
  auditLogs,
  outbox,
  scheduleWaitlist,
  tripSchedules,
  users,
} from '../../src/server/db/schema';
import { todayInJakarta } from '../../src/lib/format';
import { addDaysIso } from '../../src/features/quotes/proposal-schemas';
import {
  joinWaitlist,
  listWaitlist,
  lookupUnsubscribe,
  unsubscribeWaitlist,
  waitlistCsv,
  MAX_ACTIVE_PER_EMAIL,
  notifyWaitlist,
  removeWaitlistEntry,
  waitingCounts,
  WaitlistError,
} from '../../src/features/waitlist';
import { readUnsubscribeToken, unsubscribeToken } from '../../src/features/waitlist/unsubscribe';
import { makeSchedule, makeTrip } from './factories';

const db = () => getDb();
const uid = () => uuidv7().slice(-12);
const TODAY = todayInJakarta();

afterAll(async () => {
  await closeDb();
});

const openTrip = (over: Parameters<typeof makeTrip>[0] = {}) =>
  makeTrip({ slug: `wl-${uid()}`, title: `Waitlist ${uid()}`, status: 'published', ...over });

const schedule = (tripId: string, over: Parameters<typeof makeSchedule>[1] = {}) => {
  const dep = addDaysIso(TODAY, 30);
  return makeSchedule(tripId, {
    departureDate: dep,
    returnDate: addDaysIso(dep, 1),
    capacity: 4,
    seatsTaken: 0,
    status: 'open',
    bookingCutoffDays: 0,
    ...over,
  });
};

const entries = (tripId: string) =>
  db()
    .select()
    .from(scheduleWaitlist)
    .where(eq(scheduleWaitlist.tripId, tripId))
    .orderBy(asc(scheduleWaitlist.createdAt));
const mailsTo = (emails: string[]) =>
  db()
    .select()
    .from(outbox)
    .where(and(inArray(outbox.toAddress, emails), eq(outbox.template, 'waitlist_schedule_open')))
    .orderBy(asc(outbox.createdAt), asc(outbox.id));

async function rejects(op: Promise<unknown>, code: string) {
  const err = await op.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err, `seharusnya ${code}`).toBeInstanceOf(WaitlistError);
  expect((err as WaitlistError).code).toBe(code);
}

describe('waitlist Beri tahu saya', () => {
  it('mendaftar: email dinormalkan, persetujuan tercatat, daftar ulang idempoten, audit tanpa email', async () => {
    const trip = await openTrip();
    const email = `wl-${uid()}@uji.example`;
    expect(
      await joinWaitlist(db(), {
        slug: trip.slug,
        email: ` ${email.toUpperCase()} `,
        consent: true,
      }),
    ).toEqual({
      status: 'joined',
    });
    await joinWaitlist(db(), { slug: trip.slug, email, consent: true });
    const rows = await entries(trip.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.email).toBe(email);
    expect(rows[0]!.consentAt).toBeInstanceOf(Date);
    expect(rows[0]!.notifiedAt).toBeNull();

    const logs = await db()
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, trip.id), eq(auditLogs.action, 'waitlist.joined')));
    expect(logs).toHaveLength(1);
    expect(JSON.stringify(logs[0]!.diff)).not.toContain('@');
    expect((await waitingCounts(db())).get(trip.id)).toBe(1);
  });

  it('menerima saat semua jadwal penuh; menolak bila ada jadwal yang bisa dipesan', async () => {
    const full = await openTrip();
    await schedule(full.id, { capacity: 2, seatsTaken: 2 });
    await joinWaitlist(db(), { slug: full.slug, email: `wl-${uid()}@uji.example`, consent: true });
    expect(await entries(full.id)).toHaveLength(1);

    const open = await openTrip();
    await schedule(open.id);
    await rejects(
      joinWaitlist(db(), { slug: open.slug, email: `wl-${uid()}@uji.example`, consent: true }),
      'schedule_open',
    );
  });

  it('batas tutup H-5: berangkat 5 hari lagi sudah tutup (bisa daftar), 6 hari lagi masih bisa dipesan', async () => {
    const closed = await openTrip();
    const d5 = addDaysIso(TODAY, 5);
    await schedule(closed.id, {
      departureDate: d5,
      returnDate: addDaysIso(d5, 1),
      bookingCutoffDays: 5,
    });
    await joinWaitlist(db(), {
      slug: closed.slug,
      email: `wl-${uid()}@uji.example`,
      consent: true,
    });
    expect(await entries(closed.id)).toHaveLength(1);

    const stillOpen = await openTrip();
    const d6 = addDaysIso(TODAY, 6);
    await schedule(stillOpen.id, {
      departureDate: d6,
      returnDate: addDaysIso(d6, 1),
      bookingCutoffDays: 5,
    });
    await rejects(
      joinWaitlist(db(), { slug: stillOpen.slug, email: `wl-${uid()}@uji.example`, consent: true }),
      'schedule_open',
    );
  });

  it('menolak: tanpa persetujuan, email salah, paket draf, Private Trip, slug tak dikenal', async () => {
    const trip = await openTrip();
    await rejects(
      joinWaitlist(db(), { slug: trip.slug, email: `wl-${uid()}@uji.example`, consent: false }),
      'consent_required',
    );
    await rejects(
      joinWaitlist(db(), { slug: trip.slug, email: 'bukan-email', consent: true }),
      'email_invalid',
    );
    const draft = await openTrip({ status: 'draft' });
    const priv = await openTrip({ type: 'private' });
    for (const slug of [draft.slug, priv.slug, `tidak-ada-${uid()}`]) {
      await rejects(
        joinWaitlist(db(), { slug, email: `wl-${uid()}@uji.example`, consent: true }),
        'trip_not_found',
      );
    }
    expect(await entries(trip.id)).toHaveLength(0);
  });

  it(`paling banyak ${MAX_ACTIVE_PER_EMAIL} pendaftaran aktif per email`, async () => {
    const email = `wl-banyak-${uid()}@uji.example`;
    for (let i = 0; i < MAX_ACTIVE_PER_EMAIL; i++) {
      const t = await openTrip();
      await joinWaitlist(db(), { slug: t.slug, email, consent: true });
    }
    const extra = await openTrip();
    await rejects(joinWaitlist(db(), { slug: extra.slug, email, consent: true }), 'too_many');
  });

  it('penyapu: memberi tahu sekali, hanya saat ada jadwal yang benar-benar bisa dipesan', async () => {
    const trip = await openTrip();
    const a = `wl-a-${uid()}@uji.example`;
    const b = `wl-b-${uid()}@uji.example`;
    await joinWaitlist(db(), { slug: trip.slug, email: a, consent: true });
    await joinWaitlist(db(), { slug: trip.slug, email: b, consent: true });

    // Belum ada jadwal: tidak ada email.
    await notifyWaitlist(db());
    expect(await mailsTo([a, b])).toHaveLength(0);

    // Jadwal terbuka tetapi sudah lewat batas pesan: belum dianggap bisa dipesan.
    const cut = await schedule(trip.id, { bookingCutoffDays: 40 });
    await notifyWaitlist(db());
    expect(await mailsTo([a, b])).toHaveLength(0);

    // Jadwal yang benar-benar bisa dipesan: keduanya diberi tahu (masing-masing sekali).
    await schedule(trip.id, {
      departureDate: addDaysIso(cut.departureDate, 7),
      returnDate: addDaysIso(cut.departureDate, 8),
    });
    await notifyWaitlist(db());
    const mails = await mailsTo([a, b]);
    // Kedua email dibuat dalam satu transaksi (created_at sama), jadi urutan baris outbox tidak bisa dijadikan patokan.
    expect(mails.map((m) => m.toAddress).sort()).toEqual([a, b].sort());
    expect(mails[0]!.payload).toMatchObject({
      paket: trip.title,
      link: `/trips/${trip.slug}#pesan`,
    });
    expect((await entries(trip.id)).every((e) => e.notifiedAt !== null)).toBe(true);
    expect((await waitingCounts(db())).get(trip.id)).toBeUndefined();

    // Idempoten: tidak dikirim lagi.
    await notifyWaitlist(db());
    expect(await mailsTo([a, b])).toHaveLength(2);
  });

  it('daftar lagi setelah diberi tahu mengaktifkan ulang pemberitahuan', async () => {
    const trip = await openTrip();
    const email = `wl-ulang-${uid()}@uji.example`;
    await joinWaitlist(db(), { slug: trip.slug, email, consent: true });
    const s = await schedule(trip.id);
    await notifyWaitlist(db());
    expect(await mailsTo([email])).toHaveLength(1);

    // Jadwal penuh lagi, pelanggan mendaftar ulang, lalu kursi kembali tersedia.
    await db()
      .update(tripSchedules)
      .set({ seatsTaken: s.capacity })
      .where(eq(tripSchedules.id, s.id));
    await joinWaitlist(db(), { slug: trip.slug, email, consent: true });
    expect((await entries(trip.id))[0]!.notifiedAt).toBeNull();
    await db().update(tripSchedules).set({ seatsTaken: 0 }).where(eq(tripSchedules.id, s.id));
    await notifyWaitlist(db());
    expect(await mailsTo([email])).toHaveLength(2);
  });

  it('staf: daftar (menunggu dulu) dan hapus pendaftar hanya pada paketnya, audit tanpa email', async () => {
    const [staff] = await db()
      .insert(users)
      .values({
        email: `wl-staf-${uid()}@uji.example`,
        name: 'Staf',
        role: 'admin_ops',
        status: 'active',
      })
      .returning();
    const trip = await openTrip();
    const other = await openTrip();
    const a = `wl-a-${uid()}@uji.example`;
    const b = `wl-b-${uid()}@uji.example`;
    await joinWaitlist(db(), { slug: trip.slug, email: a, consent: true });
    await db()
      .update(scheduleWaitlist)
      .set({ notifiedAt: new Date() })
      .where(eq(scheduleWaitlist.email, a));
    await joinWaitlist(db(), { slug: trip.slug, email: b, consent: true });

    const list = await listWaitlist(db(), trip.id);
    expect(list.items.map((w) => w.email)).toEqual([b, a]);
    expect(list).toMatchObject({ total: 2, waiting: 1 });

    const target = list.items[0]!;
    // Id milik paket lain tidak tersentuh.
    expect(
      await removeWaitlistEntry(db(), { tripId: other.id, entryId: target.id, actorId: staff!.id }),
    ).toBe(false);
    expect(
      await removeWaitlistEntry(db(), { tripId: trip.id, entryId: target.id, actorId: staff!.id }),
    ).toBe(true);
    expect(
      await removeWaitlistEntry(db(), { tripId: trip.id, entryId: target.id, actorId: staff!.id }),
    ).toBe(false);
    expect((await listWaitlist(db(), trip.id)).items.map((w) => w.email)).toEqual([a]);

    const [log] = await db()
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, trip.id), eq(auditLogs.action, 'waitlist.removed')));
    expect(log!.actorId).toBe(staff!.id);
    expect(JSON.stringify(log!.diff)).not.toContain('@');
  });
});

describe('berhenti lewat tautan email dan ekspor CSV', () => {
  const SECRET = process.env.BETTER_AUTH_SECRET!;

  it('email pemberitahuan membawa tautan berhenti milik pendaftar itu sendiri', async () => {
    const trip = await openTrip();
    const email = `wl-stop-${uid()}@uji.example`;
    await joinWaitlist(db(), { slug: trip.slug, email, consent: true });
    await schedule(trip.id);
    await notifyWaitlist(db());
    const [mail] = await mailsTo([email]);
    const link = String((mail!.payload as Record<string, unknown>).unsubscribe);
    expect(link).toMatch(/^\/beri-tahu\/berhenti\?t=/);
    const token = decodeURIComponent(link.split('?t=')[1]!);
    expect(readUnsubscribeToken(token, SECRET)).toBe((await entries(trip.id))[0]!.id);
  });

  it('konfirmasi lalu hapus: hanya baris itu, klik ulang "gone", token palsu "invalid", audit tanpa email', async () => {
    const trip = await openTrip();
    const a = `wl-a-${uid()}@uji.example`;
    const b = `wl-b-${uid()}@uji.example`;
    await joinWaitlist(db(), { slug: trip.slug, email: a, consent: true });
    await joinWaitlist(db(), { slug: trip.slug, email: b, consent: true });
    const [ea] = await entries(trip.id);
    const token = unsubscribeToken(ea!.id, SECRET);

    expect(await lookupUnsubscribe(db(), token, SECRET)).toEqual({
      status: 'found',
      tripTitle: trip.title,
    });
    expect(await lookupUnsubscribe(db(), `${token}x`, SECRET)).toEqual({ status: 'invalid' });
    expect(await unsubscribeWaitlist(db(), `${token}x`, SECRET)).toBe('invalid');
    expect(
      await unsubscribeWaitlist(db(), unsubscribeToken(ea!.id, `${SECRET}-lain`), SECRET),
    ).toBe('invalid');
    expect((await entries(trip.id)).length).toBe(2);

    expect(await unsubscribeWaitlist(db(), token, SECRET)).toBe('removed');
    expect((await entries(trip.id)).map((e) => e.email)).toEqual([b]);
    expect(await unsubscribeWaitlist(db(), token, SECRET)).toBe('gone');
    expect(await lookupUnsubscribe(db(), token, SECRET)).toEqual({ status: 'gone' });

    const [log] = await db()
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, trip.id), eq(auditLogs.action, 'waitlist.unsubscribed')));
    expect(log!.actorId).toBeNull();
    expect(JSON.stringify(log!.diff)).not.toContain('@');

    // Mendaftar lagi setelah berhenti membuat baris baru; tautan lama tidak berlaku untuknya.
    await joinWaitlist(db(), { slug: trip.slug, email: a, consent: true });
    expect(await unsubscribeWaitlist(db(), token, SECRET)).toBe('gone');
    expect((await entries(trip.id)).map((e) => e.email).sort()).toEqual([a, b].sort());
  });

  it('CSV: kepala kolom, status, waktu WIB, BOM, dan sel rumus dinetralkan', () => {
    const csv = waitlistCsv([
      {
        id: 'x',
        email: '=HYPERLINK("http://jahat")@uji.example',
        createdAt: new Date('2026-12-01T01:00:00Z'),
        notifiedAt: null,
      },
      {
        id: 'y',
        email: 'sinta@uji.example',
        createdAt: new Date('2026-12-01T17:30:00Z'),
        notifiedAt: new Date('2026-12-02T02:05:00Z'),
      },
    ]);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    const lines = csv.slice(1).trimEnd().split('\r\n');
    expect(lines[0]).toBe('Email,Status,Daftar (WIB),Diberi tahu (WIB)');
    expect(lines[1]).toBe(`"'=HYPERLINK(""http://jahat"")@uji.example",Menunggu,2026-12-01 08:00,`);
    expect(lines[2]).toBe('sinta@uji.example,Sudah diberi tahu,2026-12-02 00:30,2026-12-02 09:05');
  });
});
