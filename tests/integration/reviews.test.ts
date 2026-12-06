import { afterAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import { auditLogs, bookings, outbox, testimonials, users } from '../../src/server/db/schema';
import {
  ReviewError,
  countPendingReviews,
  getReview,
  inviteReviews,
  listReviews,
  lookupReview,
  parseReviewInput,
  publicReviews,
  reviewSummary,
  setReviewStatus,
  submitReview,
} from '../../src/features/reviews';
import { reviewToken } from '../../src/features/reviews/token';
import { makeBooking, makeSchedule, makeTrip } from './factories';

const db = () => getDb();
const uid = () => uuidv7().slice(-12);
const SECRET = process.env.BETTER_AUTH_SECRET!;
let seq = 0;

afterAll(async () => {
  await closeDb();
});

/** Booking pada jadwal yang berakhir `endsDaysAgo` hari sebelum `now` (tanggal WIB). */
async function tripBooking(opts: {
  endsDaysAgo: number;
  status?: 'completed' | 'confirmed';
  now: Date;
}) {
  const trip = await makeTrip({ status: 'published', title: `Trip Ulasan ${uid()}` });
  const end = new Date(opts.now.getTime() + 7 * 3600_000);
  end.setUTCDate(end.getUTCDate() - opts.endsDaysAgo);
  const ret = end.toISOString().slice(0, 10);
  const schedule = await makeSchedule(trip.id, { departureDate: ret, returnDate: ret });
  const email = `ulasan-${uid()}@uji.example`;
  const booking = await makeBooking(schedule.id, {
    code: `ARJ-0002-${String(++seq).padStart(4, '0')}${uid().slice(-4)}`,
    status: opts.status ?? 'completed',
    contactName: 'Nadia Kartika Putri',
    contactEmail: email,
  });
  return { trip, booking, email };
}

const input = (over: Record<string, string> = {}) =>
  parseReviewInput({
    bintang: '5',
    nama: 'Nadia P.',
    ulasan: 'Pemandu sabar dan jadwalnya jelas dari awal sampai akhir.',
    setuju: 'ya',
    ...over,
  });

async function failure(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    if (e instanceof ReviewError) return e;
    throw e;
  }
  throw new Error('seharusnya gagal');
}

const staff = async () => {
  const [u] = await db()
    .insert(users)
    .values({
      email: `rv-staf-${uid()}@uji.example`,
      name: 'Staf Uji',
      role: 'admin_ops',
      status: 'active',
    })
    .returning();
  return u!;
};

describe('undangan ulasan', () => {
  it('sekali per booking Selesai yang baru berakhir; yang lama dan yang belum selesai dilewati', async () => {
    const now = new Date('2031-05-10T03:00:00Z');
    const fresh = await tripBooking({ endsDaysAgo: 7, now });
    const old = await tripBooking({ endsDaysAgo: 40, now });
    const notDone = await tripBooking({ endsDaysAgo: 3, now, status: 'confirmed' });

    await inviteReviews(db(), now);
    const mails = await db()
      .select({ to: outbox.toAddress, template: outbox.template, payload: outbox.payload })
      .from(outbox)
      .where(eq(outbox.template, 'review_invite'));
    const mine = mails.filter((m) => [fresh.email, old.email, notDone.email].includes(m.to));
    expect(mine.map((m) => m.to)).toEqual([fresh.email]);
    const link = String((mine[0]!.payload as Record<string, unknown>).link);
    expect(link).toBe(`/ulasan?t=${encodeURIComponent(reviewToken(fresh.booking.id, SECRET))}`);

    const [b] = await db().select().from(bookings).where(eq(bookings.id, fresh.booking.id));
    expect(b!.reviewInvitedAt).toEqual(now);
    await inviteReviews(db(), new Date(now.getTime() + 3600_000));
    const again = await db()
      .select({ id: outbox.id })
      .from(outbox)
      .where(and(eq(outbox.template, 'review_invite'), eq(outbox.toAddress, fresh.email)));
    expect(again).toHaveLength(1);
  });
});

describe('form ulasan', () => {
  it('tautan sah membuka form, satu ulasan per booking, token palsu ditolak', async () => {
    const now = new Date('2031-06-10T03:00:00Z');
    const { booking, trip } = await tripBooking({ endsDaysAgo: 5, now });
    const token = reviewToken(booking.id, SECRET);

    expect(await lookupReview(db(), token, now)).toEqual({
      status: 'open',
      tripTitle: trip.title,
      month: expect.stringMatching(/^(Mei|Juni) 2031$/),
      suggestedName: 'Nadia P.',
    });
    expect((await lookupReview(db(), `${booking.id}.palsu`, now)).status).toBe('invalid');
    expect((await lookupReview(db(), 'bukan-token', now)).status).toBe('invalid');

    const id = await submitReview(db(), token, input(), { now, ip: '203.0.113.9' });
    const [t] = await db().select().from(testimonials).where(eq(testimonials.id, id));
    expect(t).toMatchObject({
      status: 'pending',
      rating: 5,
      tripId: trip.id,
      bookingId: booking.id,
    });
    expect(t!.consentAt).toEqual(now);

    expect((await failure(submitReview(db(), token, input(), { now }))).code).toBe(
      'already_reviewed',
    );
    expect((await lookupReview(db(), token, now)).status).toBe('done');
    expect((await failure(submitReview(db(), `${booking.id}.palsu`, input(), { now }))).code).toBe(
      'invalid_token',
    );

    const [audit] = await db()
      .select({ diff: auditLogs.diff })
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, id), eq(auditLogs.action, 'review.submitted')));
    expect(JSON.stringify(audit)).not.toContain('Pemandu sabar');
    expect(JSON.stringify(audit)).not.toContain('Nadia');
  });

  it('tertutup bila belum selesai atau lewat 90 hari', async () => {
    const now = new Date('2031-07-10T03:00:00Z');
    const pending = await tripBooking({ endsDaysAgo: 2, now, status: 'confirmed' });
    expect((await lookupReview(db(), reviewToken(pending.booking.id, SECRET), now)).status).toBe(
      'closed',
    );
    const late = await tripBooking({ endsDaysAgo: 91, now });
    const token = reviewToken(late.booking.id, SECRET);
    expect((await lookupReview(db(), token, now)).status).toBe('closed');
    expect((await failure(submitReview(db(), token, input(), { now }))).code).toBe('not_eligible');
  });

  it('validasi isian', () => {
    const e = (() => {
      try {
        parseReviewInput({ bintang: '6', nama: ' ', ulasan: 'pendek', setuju: '' });
      } catch (x) {
        return x as ReviewError;
      }
      throw new Error('seharusnya gagal');
    })();
    expect(Object.keys(e.issues).sort()).toEqual(['bintang', 'nama', 'setuju', 'ulasan']);
    expect(
      input({ ulasan: '  Baris satu yang cukup panjang.\r\n\r\n\r\n\r\nBaris dua.  ' }).ulasan,
    ).toBe('Baris satu yang cukup panjang.\n\nBaris dua.');
  });
});

describe('pemeriksaan dan tampil di situs', () => {
  it('menunggu -> tampil -> disembunyikan dengan alasan', async () => {
    const now = new Date('2031-08-10T03:00:00Z');
    const u = await staff();
    const { booking, trip } = await tripBooking({ endsDaysAgo: 4, now });
    const id = await submitReview(db(), reviewToken(booking.id, SECRET), input({ bintang: '2' }), {
      now,
    });

    expect(await countPendingReviews(db())).toBeGreaterThan(0);
    expect(
      (await listReviews(db(), { tab: 'menunggu', q: booking.code })).items.map((r) => r.id),
    ).toEqual([id]);
    expect(await publicReviews(db(), { tripId: trip.id })).toEqual([]);
    expect(await reviewSummary(db(), { tripId: trip.id })).toBeNull();

    await setReviewStatus(db(), { id, actorId: u.id, to: 'verified' });
    const shown = await publicReviews(db(), { tripId: trip.id });
    expect(shown).toEqual([
      expect.objectContaining({
        id,
        rating: 2,
        authorName: 'Nadia P.',
        tripTitle: trip.title,
        tripSlug: trip.slug,
      }),
    ]);
    expect(
      (await publicReviews(db(), { openOnly: true, limit: 50 })).some((r) => r.id === id),
    ).toBe(true);
    expect(await reviewSummary(db(), { tripId: trip.id })).toEqual({ average: 2, count: 1 });
    // Penyaring jenis booking: ulasan booking Open tidak muncul di daftar Private Trip.
    expect((await publicReviews(db(), { kind: 'open', limit: 50 })).some((r) => r.id === id)).toBe(
      true,
    );
    expect(
      (await publicReviews(db(), { kind: 'private', limit: 50 })).some((r) => r.id === id),
    ).toBe(false);
    expect((await getReview(db(), id))?.reviewerName).toBe('Staf Uji');

    expect((await failure(setReviewStatus(db(), { id, actorId: u.id, to: 'verified' }))).code).toBe(
      'invalid_state',
    );
    expect(
      (await failure(setReviewStatus(db(), { id, actorId: u.id, to: 'hidden', reason: 'bosan' })))
        .code,
    ).toBe('invalid_input');
    await setReviewStatus(db(), { id, actorId: u.id, to: 'hidden', reason: 'data-pribadi' });
    expect(await publicReviews(db(), { tripId: trip.id })).toEqual([]);
    expect((await getReview(db(), id))?.hiddenReason).toBe('data-pribadi');

    const actions = await db()
      .select({ action: auditLogs.action })
      .from(auditLogs)
      .where(eq(auditLogs.entityId, id));
    expect(actions.map((a) => a.action)).toEqual(
      expect.arrayContaining(['review.submitted', 'review.published', 'review.hidden']),
    );
  });

  it('dua kiriman bersamaan menghasilkan satu ulasan', async () => {
    const now = new Date('2031-09-10T03:00:00Z');
    const { booking } = await tripBooking({ endsDaysAgo: 1, now });
    const token = reviewToken(booking.id, SECRET);
    const results = await Promise.allSettled([
      submitReview(db(), token, input(), { now }),
      submitReview(db(), token, input(), { now }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rows = await db()
      .select()
      .from(testimonials)
      .where(eq(testimonials.bookingId, booking.id));
    expect(rows).toHaveLength(1);
  });
});
