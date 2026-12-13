import { and, desc, eq, inArray } from 'drizzle-orm';
import type { getDb } from '../../server/db';
import { bookings, payments, proposals, quoteRequests } from '../../server/db/schema';
import type { LookupBooking, RequestLookupView } from '../../content/private-proposal';
import { isRequestCode } from './http';

type Db = ReturnType<typeof getDb>;

/**
 * Pencarian Cek Status untuk permintaan Private Trip: kode RQ DAN email yang dipakai saat mengirim harus cocok.
 * Mengembalikan `null` untuk kode salah bentuk, kode tidak ada, maupun email tidak cocok, sehingga pemanggil
 * tidak bisa (dan tidak boleh) membedakannya: kode tidak boleh bisa ditebak.
 *
 * Hasil hanya memuat yang aman ditampilkan ke pemiliknya: tanpa nama, email, telepon, dan catatan. Proposal
 * yang ikut hanya yang sudah pernah dilihat pelanggan (sent, approved, rejected; draf dan yang sudah digantikan
 * versi baru disembunyikan), versi tertinggi. Fungsi ini TIDAK memberi akses ke isi proposal (harga, itinerary):
 * akses itu butuh token terpisah.
 */
export async function findRequestForLookup(
  db: Db,
  input: { code: string; email: string },
): Promise<RequestLookupView | null> {
  const code = input.code.trim().toUpperCase();
  const email = input.email.trim().toLowerCase();
  if (!isRequestCode(code) || !email) return null;

  const [req] = await db
    .select({
      id: quoteRequests.id,
      code: quoteRequests.code,
      status: quoteRequests.status,
      contactEmail: quoteRequests.contactEmail,
      destination: quoteRequests.destination,
      startDate: quoteRequests.startDate,
      endDate: quoteRequests.endDate,
      participants: quoteRequests.participants,
      durationDays: quoteRequests.durationDays,
      createdAt: quoteRequests.createdAt,
    })
    .from(quoteRequests)
    .where(eq(quoteRequests.code, code));
  if (!req || req.contactEmail.trim().toLowerCase() !== email) return null;

  const [proposal] = await db
    .select({
      version: proposals.version,
      validUntil: proposals.validUntil,
      sentAt: proposals.sentAt,
      approvedAt: proposals.approvedAt,
    })
    .from(proposals)
    .where(
      and(
        eq(proposals.quoteRequestId, req.id),
        inArray(proposals.status, ['sent', 'approved', 'rejected']),
      ),
    )
    .orderBy(desc(proposals.version))
    .limit(1);

  const booking = req.status === 'converted' ? await lookupBooking(db, req.id) : null;

  const place = req.destination?.trim();
  return {
    request: {
      code: req.code,
      status: req.status,
      destination: req.destination,
      startDate: req.startDate,
      endDate: req.endDate,
      participants: req.participants,
      durationDays: req.durationDays,
      createdAt: req.createdAt,
    },
    proposal: proposal ?? null,
    booking,
    headline: {
      lead: place
        ? `${place.length > 60 ? `${place.slice(0, 57)}...` : place} untuk`
        : 'Perjalanan untuk',
      em: 'Anda',
    },
    sample: false,
  };
}

/**
 * Booking terbaru dari proposal sebuah permintaan beserta keadaan DP-nya, untuk menunjukkan kepada pelanggan
 * apa yang harus dilakukan berikutnya. Tanpa kontak, token, atau rekening.
 */
async function lookupBooking(db: Db, requestId: string): Promise<LookupBooking | null> {
  const [b] = await db
    .select({
      id: bookings.id,
      code: bookings.code,
      status: bookings.status,
      totalAmount: bookings.totalAmount,
      dpAmount: bookings.dpAmount,
      holdExpiresAt: bookings.holdExpiresAt,
    })
    .from(bookings)
    .innerJoin(proposals, eq(proposals.id, bookings.proposalId))
    .where(eq(proposals.quoteRequestId, requestId))
    .orderBy(desc(bookings.createdAt))
    .limit(1);
  if (!b) return null;
  const [latest, previous] = await db
    .select({ status: payments.status })
    .from(payments)
    .where(and(eq(payments.bookingId, b.id), eq(payments.kind, 'dp')))
    .orderBy(desc(payments.createdAt))
    .limit(2);
  // Penolakan bukti membuat tagihan DP baru; selama bukti baru belum diunggah, keadaannya tetap "ditolak".
  const state =
    latest?.status === 'pending' && previous?.status === 'rejected' ? 'rejected' : latest?.status;
  const paid = state === 'paid' || state === 'refunded' || state === 'partially_refunded';
  return {
    code: b.code,
    status: b.status,
    totalAmount: b.totalAmount,
    dpAmount: b.dpAmount,
    holdExpiresAt: b.holdExpiresAt,
    dp: paid
      ? 'paid'
      : state === 'needs_verification'
        ? 'verifying'
        : state === 'rejected'
          ? 'rejected'
          : 'none',
  };
}
