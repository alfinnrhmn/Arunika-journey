import { createHash } from 'node:crypto';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import type { Executor } from '../../server/db/codes';
import {
  bookingParticipants,
  bookings,
  destinations,
  lookupFailures,
  payments,
  proposals,
  quoteRequests,
  refunds,
  tripSchedules,
  trips,
} from '../../server/db/schema';
import { addDaysIso } from '../quotes/proposal-schemas';
import { paidAndRest } from './balance';
import { hashToken, newToken } from './draft';
import { normalizePhone } from './schemas';

/**
 * Tampilan booking untuk halaman publik (Pending Payment, Menunggu verifikasi, Konfirmasi, Cek Status).
 * Hanya memuat apa yang boleh dilihat pemegang akses; tidak ada hash token atau data internal.
 */
export interface BookingView {
  id: string;
  code: string;
  /** Open Trip (terikat jadwal dan kuota) atau Private Trip (dari proposal, tanpa jadwal dan kuota). */
  type: 'open' | 'private';
  status: (typeof bookings.$inferSelect)['status'];
  balanceStatus: (typeof bookings.$inferSelect)['balanceStatus'];
  /** Batas pelunasan (YYYY-MM-DD); kosong bila belum ada sisa tagihan atau tanggal berangkat belum diketahui. */
  balanceDueDate: string | null;
  /** Jumlah yang sudah dibayar (pembayaran lunas) dan sisa tagihan, dihitung server. */
  paidAmount: number;
  restAmount: number;
  /** Tagihan pelunasan terbaru (bukti sedang diperiksa, ditolak, atau lunas); kosong bila belum pernah diunggah. */
  balancePayment: {
    id: string;
    status: (typeof payments.$inferSelect)['status'];
    amount: number;
    hasProof: boolean;
  } | null;
  /** Kapan pelanggan mengajukan pembatalan (booking Confirmed), kosong bila tidak ada pengajuan aktif. */
  cancelRequestedAt: Date | null;
  /** Refund atas pembatalan: jumlah dan keputusan terkini; kosong bila tidak ada refund. */
  refund: {
    amount: number;
    state: 'pending_approval' | 'approved' | 'processed' | 'rejected';
  } | null;
  contactName: string;
  contactEmail: string;
  adults: number;
  children: number;
  seatCount: number;
  priceLines: (typeof bookings.$inferSelect)['priceLines'];
  totalAmount: number;
  dpPercent: number;
  dpAmount: number;
  holdExpiresAt: Date | null;
  /** Private Trip: judul "Private Trip <tujuan>" dan `slug` kosong (tidak ada halaman trip). */
  trip: { title: string; slug: string; meetingPoint: string | null; destination: string | null };
  /** Private Trip: tanggal dari permintaan pelanggan (kosong bila belum ditentukan) dan `id` kosong. */
  schedule: { id: string; departureDate: string; returnDate: string };
  participants: {
    fullName: string;
    kind: 'adult' | 'child' | 'infant';
    specialNeeds: string | null;
  }[];
  payment: {
    id: string;
    status: (typeof payments.$inferSelect)['status'];
    amount: number;
    hasProof: boolean;
  } | null;
}

async function viewOf(db: Executor, bookingId: string): Promise<BookingView | null> {
  const [row] = await db
    .select({
      b: bookings,
      tripTitle: trips.title,
      tripSlug: trips.slug,
      meetingPoint: trips.meetingPoint,
      destination: destinations.name,
      departureDate: tripSchedules.departureDate,
      returnDate: tripSchedules.returnDate,
      reqDestination: quoteRequests.destination,
      reqStart: quoteRequests.startDate,
      reqDays: quoteRequests.durationDays,
    })
    .from(bookings)
    // Open Trip punya jadwal dan trip; Private Trip tidak, dan datanya datang dari permintaan lewat proposal.
    .leftJoin(tripSchedules, eq(tripSchedules.id, bookings.scheduleId))
    .leftJoin(trips, eq(trips.id, tripSchedules.tripId))
    .leftJoin(destinations, eq(destinations.id, trips.destinationId))
    .leftJoin(proposals, eq(proposals.id, bookings.proposalId))
    .leftJoin(quoteRequests, eq(quoteRequests.id, proposals.quoteRequestId))
    .where(eq(bookings.id, bookingId));
  if (!row) return null;
  const isPrivate = row.b.type === 'private';
  // Open Trip tanpa jadwal atau trip adalah data rusak (skema melarangnya); jangan render setengah jalan.
  if (!isPrivate && (!row.tripTitle || !row.tripSlug || !row.departureDate || !row.returnDate)) {
    return null;
  }

  const [people, [payment], [balancePayment], paid, refundRows] = await Promise.all([
    db
      .select({
        fullName: bookingParticipants.fullName,
        kind: bookingParticipants.kind,
        specialNeeds: bookingParticipants.specialNeeds,
      })
      .from(bookingParticipants)
      .where(eq(bookingParticipants.bookingId, bookingId))
      .orderBy(asc(bookingParticipants.position)),
    db
      .select()
      .from(payments)
      .where(and(eq(payments.bookingId, bookingId), eq(payments.kind, 'dp')))
      .orderBy(desc(payments.createdAt))
      .limit(1),
    db
      .select()
      .from(payments)
      .where(and(eq(payments.bookingId, bookingId), eq(payments.kind, 'balance')))
      .orderBy(desc(payments.createdAt))
      .limit(1),
    paidAndRest(db, bookingId, row.b.totalAmount),
    db
      .select({ amount: refunds.amount, status: refunds.status })
      .from(refunds)
      .innerJoin(payments, eq(payments.id, refunds.paymentId))
      .where(eq(payments.bookingId, bookingId)),
  ]);
  const sum = (st: string) =>
    refundRows.filter((r) => r.status === st).reduce((a, r) => a + r.amount, 0);
  const refundState = (['pending_approval', 'approved', 'processed', 'rejected'] as const).find(
    (st) => refundRows.some((r) => r.status === st),
  );

  const b = row.b;
  return {
    id: b.id,
    code: b.code,
    type: isPrivate ? 'private' : 'open',
    status: b.status,
    balanceStatus: b.balanceStatus,
    balanceDueDate: b.balanceDueDate,
    paidAmount: paid.paid,
    restAmount: paid.rest,
    balancePayment: balancePayment
      ? {
          id: balancePayment.id,
          status: balancePayment.status,
          amount: balancePayment.amount,
          hasProof: !!balancePayment.proofMediaId,
        }
      : null,
    cancelRequestedAt: b.cancelRequestedAt,
    refund: refundState ? { amount: sum(refundState), state: refundState } : null,
    contactName: b.contactName,
    contactEmail: b.contactEmail,
    adults: b.adults,
    children: b.children,
    seatCount: b.seatCount,
    priceLines: b.priceLines,
    totalAmount: b.totalAmount,
    dpPercent: b.dpPercent,
    dpAmount: b.dpAmount,
    holdExpiresAt: b.holdExpiresAt,
    trip: isPrivate
      ? {
          title: `Private Trip${row.reqDestination ? ` ${row.reqDestination}` : ''}`,
          slug: '',
          meetingPoint: null,
          destination: row.reqDestination,
        }
      : {
          title: row.tripTitle!,
          slug: row.tripSlug!,
          meetingPoint: row.meetingPoint,
          destination: row.destination,
        },
    schedule: isPrivate
      ? {
          id: '',
          departureDate: row.reqStart ?? '',
          returnDate: row.reqStart
            ? addDaysIso(row.reqStart, Math.max(0, (row.reqDays ?? 1) - 1))
            : '',
        }
      : { id: b.scheduleId!, departureDate: row.departureDate!, returnDate: row.returnDate! },
    participants: people,
    payment: payment
      ? {
          id: payment.id,
          status: payment.status,
          amount: payment.amount,
          hasProof: !!payment.proofMediaId,
        }
      : null,
  };
}

/** Booking milik pemegang token akses (cookie setelah pembayaran dimulai). Kode salah atau token salah: null. */
export async function findBookingByAccess(db: Executor, code: string, token: string) {
  if (!token) return null;
  const [row] = await db
    .select({ id: bookings.id })
    .from(bookings)
    .where(and(eq(bookings.code, code), eq(bookings.accessTokenHash, hashToken(token))));
  return row ? viewOf(db, row.id) : null;
}

/** Tampilan booking menurut id, untuk staf (izin dicek pemanggil) dan dokumen PDF. */
export function bookingViewById(db: Executor, id: string) {
  return viewOf(db, id);
}

/**
 * Cek Status (BK-14): kode booking, email pemesan, DAN empat digit terakhir WhatsApp; ketiganya harus cocok
 * (diperketat pemilik 2026-12-15: sebelumnya email ATAU empat digit). Tidak membedakan "kode tidak ada" dari
 * "verifikasi salah" (selalu null) agar kode tidak bisa ditebak. Pembatasan laju per IP dipasang di rute; percobaan
 * per pasangan kode dan email dibatasi oleh `takeLookupAttempt`.
 */
export async function findBookingForLookup(
  db: Executor,
  input: { code: string; email?: string; phoneLast4?: string },
) {
  const code = input.code.trim().toUpperCase();
  const email = input.email?.trim().toLowerCase();
  const last4 = input.phoneLast4?.replace(/\D/g, '');
  if (!code || !email || !last4 || last4.length !== 4) return null;

  const [row] = await db
    .select({
      id: bookings.id,
      email: sql<string>`lower(${bookings.contactEmail})`,
      phone: bookings.contactPhone,
    })
    .from(bookings)
    .where(eq(bookings.code, code));
  if (!row) return null;
  const emailOk = row.email === email;
  const phoneOk = normalizePhone(row.phone).endsWith(last4);
  if (!emailOk || !phoneOk) return null;
  return viewOf(db, row.id);
}

/** Percobaan yang diizinkan per pasangan kode dan email dalam `LOOKUP_WINDOW_MS`. */
export const LOOKUP_MAX_ATTEMPTS = 8;
export const LOOKUP_WINDOW_MS = 24 * 60 * 60_000;

/**
 * Kunci hitungan percobaan: hash dari kode DAN email. Kode booking berurutan (mudah ditebak), jadi mengunci per
 * kode saja membuat siapa pun bisa mengunci pemesan lain. Orang yang tidak tahu emailnya kini hanya mengisi
 * hitungan miliknya sendiri, sedangkan penebak yang tahu emailnya tetap mendapat `LOOKUP_MAX_ATTEMPTS` tebakan
 * empat digit per jendela, dari alamat IP mana pun. Di-hash agar email tidak tersimpan di tabel ini.
 */
function lookupKey(input: { code: string; email: string }) {
  const pair = `${input.code.trim().toUpperCase()}\n${input.email.trim().toLowerCase()}`;
  return createHash('sha256').update(pair).digest('hex');
}

/**
 * Mengambil satu jatah percobaan SEBELUM data diperiksa; `false` berarti terkunci. Hitung dan periksa batas dalam
 * satu pernyataan atomik, jadi permintaan serentak tidak bisa melewati batas. Jendela baru dimulai bila yang lama
 * sudah lewat 24 jam. Berlaku untuk kode yang ada maupun tidak, agar tidak membocorkan keberadaannya.
 */
export async function takeLookupAttempt(
  db: Executor,
  input: { code: string; email: string },
  now: Date = new Date(),
) {
  const cutoff = new Date(now.getTime() - LOOKUP_WINDOW_MS);
  const [row] = await db
    .insert(lookupFailures)
    .values({ key: lookupKey(input), failures: 1, windowStartedAt: now })
    .onConflictDoUpdate({
      target: lookupFailures.key,
      set: {
        failures: sql`case when ${lookupFailures.windowStartedAt} <= ${cutoff} then 1 else ${lookupFailures.failures} + 1 end`,
        windowStartedAt: sql`case when ${lookupFailures.windowStartedAt} <= ${cutoff} then ${now} else ${lookupFailures.windowStartedAt} end`,
      },
    })
    .returning({ attempts: lookupFailures.failures });
  return row!.attempts <= LOOKUP_MAX_ATTEMPTS;
}

/** Verifikasi berhasil: hitungan untuk pasangan itu dibuang. */
export async function clearLookupAttempts(db: Executor, input: { code: string; email: string }) {
  await db.delete(lookupFailures).where(eq(lookupFailures.key, lookupKey(input)));
}

/** Membuang baris percobaan gagal yang jendelanya sudah lewat (dipanggil housekeeping). */
export async function purgeLookupFailures(db: Executor, now: Date = new Date()) {
  const rows = await db
    .delete(lookupFailures)
    .where(sql`${lookupFailures.windowStartedAt} <= ${new Date(now.getTime() - LOOKUP_WINDOW_MS)}`)
    .returning({ key: lookupFailures.key });
  return rows.length;
}

/**
 * Menerbitkan token akses baru untuk sebuah booking dan MENCABUT yang lama (hanya hash yang tersimpan, jadi
 * token mentah tidak bisa dipulihkan). Dipakai setelah Cek Status berhasil memverifikasi pelanggan (kode +
 * email/4 digit WhatsApp), supaya ia bisa membuka halaman pesanan dan mengunggah bukti dari perangkat baru.
 * Pemanggil memasang token ini di cookie akses (lihat http.ts). Perangkat lain yang masih memegang token
 * lama kehilangan akses dan harus memverifikasi lagi lewat Cek Status.
 */
export async function issueAccessToken(db: Executor, bookingId: string) {
  const token = newToken();
  await db
    .update(bookings)
    .set({ accessTokenHash: hashToken(token) })
    .where(eq(bookings.id, bookingId));
  return token;
}
