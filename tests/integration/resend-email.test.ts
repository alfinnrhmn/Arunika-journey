import { afterAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb } from '../../src/server/db';
import { uuidv7 } from '../../src/server/db/id';
import { auditLogs, bookings, outbox, payments, users } from '../../src/server/db/schema';
import {
  BookingError,
  hashToken,
  RESEND_COOLDOWN_MINUTES,
  resendBookingEmail,
  resendKindOf,
  updateBookingDetails,
} from '../../src/features/booking';
import { makeBooking, makeSchedule, makeTrip } from './factories';

const db = () => getDb();
const uid = () => uuidv7().slice(-12);
const HOUR = 3_600_000;

afterAll(async () => {
  await closeDb();
});

async function staff() {
  const [u] = await db()
    .insert(users)
    .values({
      email: `ku-${uid()}@uji.example`,
      name: 'Staf Uji',
      role: 'admin_ops',
      status: 'active',
    })
    .returning();
  return u!;
}

/** Booking Open Trip dengan email unik (email bawaan factory dipakai bersama, jadi tidak bisa dihitung). */
async function openBooking(over: Parameters<typeof makeBooking>[1] = {}, paid: number[] = []) {
  const trip = await makeTrip({ title: 'Bromo Sunrise Uji' });
  const schedule = await makeSchedule(trip.id, { capacity: 10, seatsTaken: 2 });
  const booking = await makeBooking(schedule.id, {
    code: `ARJ-KU-${uid()}`,
    contactEmail: `ku-${uid()}@uji.example`,
    totalAmount: 2_500_000,
    dpAmount: 750_000,
    ...over,
  });
  for (const [i, amount] of paid.entries()) {
    await db()
      .insert(payments)
      .values({
        bookingId: booking.id,
        kind: i === 0 ? 'dp' : 'balance',
        provider: 'manual',
        amount,
        status: 'paid',
      });
  }
  return { booking, schedule };
}

const mailsTo = (to: string) => db().select().from(outbox).where(eq(outbox.toAddress, to));
const reload = async (id: string) =>
  (await db().select().from(bookings).where(eq(bookings.id, id)))[0]!;

async function rejects(op: Promise<unknown>, code: string) {
  const err = await op.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(BookingError);
  expect((err as BookingError).code).toBe(code);
}

describe('kirim ulang email konfirmasi atau tagihan oleh staf', () => {
  it('Confirmed: konfirmasi dengan angka pembayaran terbaru ke alamat yang tersimpan sekarang, audit tanpa alamat', async () => {
    const s = await staff();
    const { booking } = await openBooking(
      { status: 'confirmed', balanceStatus: 'due', balanceDueDate: '2027-01-10' },
      [750_000, 250_000],
    );
    // Email salah ketik diperbaiki dulu; kirim ulang harus memakai alamat baru.
    const fixed = `ku-baru-${uid()}@uji.example`;
    await updateBookingDetails(db(), {
      bookingId: booking.id,
      actorId: s.id,
      contact: { name: booking.contactName, email: fixed, phone: booking.contactPhone },
      participants: [{ fullName: 'Nadia Putri' }, { fullName: '' }],
    });

    const r = await resendBookingEmail(db(), { bookingId: booking.id, actorId: s.id });
    expect(r).toMatchObject({ kind: 'konfirmasi', template: 'booking_confirmed' });

    expect(await mailsTo(booking.contactEmail)).toHaveLength(0);
    const [mail] = await mailsTo(fixed);
    expect(mail!.template).toBe('booking_confirmed');
    expect(mail!.payload).toMatchObject({
      kode_booking: booking.code,
      paket: 'Bromo Sunrise Uji',
      total: 'Rp 2.500.000',
      dp: 'Rp 1.000.000',
      sisa: 'Rp 1.500.000',
      jatuh_tempo: '2027-01-10',
    });

    const [log] = await db()
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, booking.id), eq(auditLogs.action, 'booking.email_resent')));
    expect(log!.actorId).toBe(s.id);
    expect(JSON.stringify(log!.diff)).toContain('booking_confirmed');
    expect(JSON.stringify(log!.diff)).not.toContain('@');
    // Status dan uang tidak disentuh.
    const after = await reload(booking.id);
    expect(after.status).toBe('confirmed');
    expect(after.balanceStatus).toBe('due');
  });

  it('Confirmed lunas: tanpa baris sisa pelunasan', async () => {
    const s = await staff();
    const { booking } = await openBooking(
      { status: 'confirmed', balanceStatus: 'paid' },
      [2_500_000],
    );
    await resendBookingEmail(db(), { bookingId: booking.id, actorId: s.id });
    const [mail] = await mailsTo(booking.contactEmail);
    expect(mail!.payload).toMatchObject({ dp: 'Rp 2.500.000' });
    expect(mail!.payload).not.toHaveProperty('sisa');
    expect(mail!.payload).not.toHaveProperty('jatuh_tempo');
  });

  it('Open Trip menunggu bayar: tagihan DP dengan batas bayar yang sama, tanpa tautan bertoken', async () => {
    const s = await staff();
    const hold = new Date(Date.now() + 5 * HOUR);
    const oldToken = `lama-${uid()}`;
    const { booking, schedule } = await openBooking({
      status: 'pending_payment',
      holdExpiresAt: hold,
      accessTokenHash: hashToken(oldToken),
    });
    const r = await resendBookingEmail(db(), { bookingId: booking.id, actorId: s.id });
    expect(r.kind).toBe('tagihan');
    const [mail] = await mailsTo(booking.contactEmail);
    expect(mail!.template).toBe('booking_pending_payment');
    expect(mail!.payload).toMatchObject({
      kode_booking: booking.code,
      tanggal: schedule.departureDate,
      dp: 'Rp 750.000',
      batas_bayar: hold.toISOString(),
    });
    expect(mail!.payload).not.toHaveProperty('link');
    const after = await reload(booking.id);
    expect(after.holdExpiresAt!.toISOString()).toBe(hold.toISOString());
    expect(after.accessTokenHash).toBe(hashToken(oldToken));
  });

  it('Private Trip menunggu DP: tautan bertoken baru dan token lama dicabut', async () => {
    const s = await staff();
    const oldToken = `lama-${uid()}`;
    const priv = await makeBooking(null, {
      type: 'private',
      code: `ARJ-KU-${uid()}`,
      status: 'pending_payment',
      contactEmail: `ku-${uid()}@uji.example`,
      holdExpiresAt: new Date(Date.now() + 24 * HOUR),
      accessTokenHash: hashToken(oldToken),
    });
    const r = await resendBookingEmail(db(), { bookingId: priv.id, actorId: s.id });
    expect(r.template).toBe('private_booking_link');
    const [mail] = await mailsTo(priv.contactEmail);
    const link = String(mail!.payload.link);
    expect(link.startsWith(`/pesanan/${priv.code}?t=`)).toBe(true);
    const token = link.split('?t=')[1]!;
    const after = await reload(priv.id);
    expect(after.accessTokenHash).toBe(hashToken(token));
    expect(after.accessTokenHash).not.toBe(hashToken(oldToken));
  });

  it('jeda: email yang sama tidak diantrekan dua kali dalam jeda, setelahnya boleh', async () => {
    const s = await staff();
    const { booking } = await openBooking({ status: 'confirmed' }, [2_500_000]);
    await resendBookingEmail(db(), { bookingId: booking.id, actorId: s.id });
    await rejects(
      resendBookingEmail(db(), { bookingId: booking.id, actorId: s.id }),
      'resend_too_soon',
    );
    expect(await mailsTo(booking.contactEmail)).toHaveLength(1);

    const later = new Date(Date.now() + (RESEND_COOLDOWN_MINUTES + 1) * 60_000);
    await resendBookingEmail(db(), { bookingId: booking.id, actorId: s.id }, later);
    expect(await mailsTo(booking.contactEmail)).toHaveLength(2);
  });

  it('menolak status tanpa email yang pantas dan hold yang sudah berakhir; tidak menulis apa pun', async () => {
    const s = await staff();
    for (const over of [
      { status: 'cancelled' as const },
      { status: 'needs_attention' as const },
      { status: 'completed' as const },
      { status: 'expired' as const },
      { status: 'pending_payment' as const, holdExpiresAt: new Date(Date.now() - HOUR) },
    ]) {
      const { booking } = await openBooking(over);
      await rejects(
        resendBookingEmail(db(), { bookingId: booking.id, actorId: s.id }),
        'invalid_state',
      );
      expect(await mailsTo(booking.contactEmail)).toHaveLength(0);
    }
    await rejects(
      resendBookingEmail(db(), { bookingId: uuidv7(), actorId: s.id }),
      'booking_not_found',
    );
  });

  it('resendKindOf mengikuti status dan batas hold', () => {
    const now = new Date('2026-12-03T00:00:00Z');
    const soon = new Date(now.getTime() + HOUR);
    const past = new Date(now.getTime() - HOUR);
    expect(resendKindOf({ status: 'confirmed', holdExpiresAt: null }, now)).toBe('konfirmasi');
    expect(resendKindOf({ status: 'pending_payment', holdExpiresAt: soon }, now)).toBe('tagihan');
    expect(resendKindOf({ status: 'pending_payment', holdExpiresAt: past }, now)).toBeNull();
    expect(resendKindOf({ status: 'pending_payment', holdExpiresAt: null }, now)).toBeNull();
    expect(resendKindOf({ status: 'cancelled', holdExpiresAt: null }, now)).toBeNull();
  });
});
