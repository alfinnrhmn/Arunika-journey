import { and, desc, eq, inArray } from 'drizzle-orm';
import { formatRupiah } from '../../lib/format';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import { nextCode, type Executor } from '../../server/db/codes';
import { bookings, payments, proposals, quoteRequests } from '../../server/db/schema';
import { queueEmail } from '../../server/outbox';
import { hashToken, newToken } from '../booking/draft';
import { PRIVATE_DP_DEADLINE_HOURS } from '../booking/private-policy';
import { issueAccessToken } from '../booking/status';
import { dpFor } from '../pricing/pricing';
import { QuoteError } from './errors';
import { isRequestCode } from './http';
import { currentLegalVersions, latestCancellationPolicyId } from '../booking/legal';
import { currentDpPercent, frozenAcceptance, frozenDpPercent, rowToInput } from './proposal';

/**
 * Proposal yang disetujui menjadi booking Private Trip dengan tagihan DP (transfer manual). Dijalankan ADMIN
 * (izin `request.kelola` diperiksa pemanggil), setelah pelanggan menyetujui proposal.
 *
 * Aturan inti:
 *  - Hanya dari permintaan berstatus Disetujui, dan hanya sekali: permintaan menjadi Jadi booking (`converted`)
 *    sehingga tidak ada dua booking aktif dari satu proposal. Bila booking kedaluwarsa tanpa DP, permintaan
 *    kembali Disetujui (lihat expireHolds) dan bisa dikonversi lagi dengan kode booking baru.
 *  - Harga, DP, dan rincian adalah snapshot proposal yang DILIHAT pelanggan: harga final dari proposal dan
 *    persentase DP yang dibekukan saat proposal dikirim; tidak dihitung ulang dari Pengaturan.
 *  - Tanpa jadwal dan tanpa kursi (`schedule_id` kosong, tidak ada hold kuota); batas bayar DP = jam, bukan menit.
 *  - Data peserta per nama belum dikumpulkan (hanya jumlah dewasa dan anak dari permintaan).
 *
 * Galat bertipe: request_not_found, invalid_state (status bukan Disetujui, tidak ada proposal disetujui, atau
 * DP bernilai nol).
 */
type Db = ReturnType<typeof getDb>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function convertToBooking(
  db: Db,
  input: { requestId: string; actorId: string },
  now: Date = new Date(),
) {
  return db.transaction(async (tx) => {
    if (!UUID.test(input.requestId)) {
      throw new QuoteError('request_not_found', 'Permintaan tidak ditemukan');
    }
    const [req] = await tx
      .select()
      .from(quoteRequests)
      .where(eq(quoteRequests.id, input.requestId))
      .for('update');
    if (!req) throw new QuoteError('request_not_found', 'Permintaan tidak ditemukan');
    if (req.status !== 'approved') {
      throw new QuoteError('invalid_state', 'Booking hanya dibuat dari permintaan yang disetujui', {
        status: req.status,
      });
    }
    const [proposal] = await tx
      .select()
      .from(proposals)
      .where(and(eq(proposals.quoteRequestId, req.id), eq(proposals.status, 'approved')))
      .orderBy(desc(proposals.version))
      .limit(1)
      .for('update');
    if (!proposal) {
      throw new QuoteError(
        'invalid_state',
        'Tidak ada proposal yang disetujui untuk permintaan ini',
      );
    }

    const total = proposal.priceTotal;
    const dpPercent = frozenDpPercent(proposal.content) ?? (await currentDpPercent(tx));
    const dp = dpFor(total, dpPercent);
    // Tagihan DP harus lebih dari nol (batasan skema); DP 0% perlu keputusan klien, bukan tebakan di sini.
    if (dp < 1) {
      throw new QuoteError('invalid_state', 'DP bernilai nol, tagihan tidak bisa dibuat', {
        reason: 'dp_zero',
      });
    }

    const stored = rowToInput(proposal).priceLines;
    const label = `Private Trip ${req.destination ?? ''}`.trim();
    const priceLines =
      stored.length > 0
        ? stored.map((l) => ({ label: l.label, qty: 1, unitPrice: l.amount, amount: l.amount }))
        : [{ label, qty: 1, unitPrice: total, amount: total }];

    // Yang disetujui pelanggan: versi legal dan kebijakan batal saat ia menyetujui proposal. Data lama (disetujui
    // sebelum snapshot ada) memakai yang berlaku sekarang.
    const accepted = frozenAcceptance(proposal.content);
    const legalAcceptance = accepted
      ? {
          terms: accepted.terms,
          privacy: accepted.privacy,
          refund: accepted.refund,
          acceptedAt: accepted.acceptedAt,
        }
      : {
          ...(await currentLegalVersions(tx)),
          acceptedAt: proposal.approvedAt?.toISOString() ?? now.toISOString(),
        };
    const cancellationPolicyId = accepted
      ? accepted.cancellationPolicyId
      : await latestCancellationPolicyId(tx);

    const code = await nextCode(tx, 'ARJ', now);
    const token = newToken();
    const holdExpiresAt = new Date(now.getTime() + PRIVATE_DP_DEADLINE_HOURS * 3_600_000);
    const [booking] = await tx
      .insert(bookings)
      .values({
        code,
        scheduleId: null,
        type: 'private',
        status: 'pending_payment',
        contactName: req.contactName,
        contactEmail: req.contactEmail,
        contactPhone: req.contactPhone,
        adults: req.participants - req.children,
        children: req.children,
        seatCount: req.participants,
        priceLines,
        totalAmount: total,
        dpPercent,
        dpAmount: dp,
        holdExpiresAt,
        legalAcceptance,
        cancellationPolicyId,
        source: 'manual',
        proposalId: proposal.id,
        accessTokenHash: hashToken(token),
      })
      .returning({ id: bookings.id });
    await tx.insert(payments).values({
      bookingId: booking!.id,
      kind: 'dp',
      provider: 'manual',
      amount: dp,
    });
    await tx.update(quoteRequests).set({ status: 'converted' }).where(eq(quoteRequests.id, req.id));

    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'booking.created_from_proposal',
      entity: 'booking',
      entityId: booking!.id,
      // Tanpa data pribadi: hanya kode, jenis, dan angka tagihan.
      after: { code, type: 'private', requestCode: req.code, total, dp, dpPercent },
    });
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'quote_request.converted',
      entity: 'quote_request',
      entityId: req.id,
      before: { status: 'approved' },
      after: { status: 'converted', bookingCode: code },
    });
    // Token mentah hanya ada di payload outbox (untuk email) dan nilai kembalian; yang tersimpan hanya hash-nya.
    await queueEmail(tx, {
      template: 'private_booking_created',
      to: req.contactEmail,
      payload: {
        kode_booking: code,
        nama: req.contactName,
        total: formatRupiah(total),
        dp: formatRupiah(dp),
        batas: holdExpiresAt.toISOString(),
        link: `/pesanan/${code}?t=${token}`,
      },
    });
    return { bookingId: booking!.id, code, token, dpAmount: dp, holdExpiresAt };
  });
}

/**
 * Booking terbaru yang dibuat dari proposal sebuah permintaan (untuk dashboard), beserta pembayaran DP terakhirnya
 * (`dpPayment`, null selama pelanggan belum mengunggah bukti) supaya staf bisa langsung membuka pembayarannya.
 */
export async function findBookingForRequest(db: Executor, requestId: string) {
  if (!UUID.test(requestId)) return null;
  const [row] = await db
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
  if (!row) return null;
  const [latest, previous] = await db
    .select({ id: payments.id, status: payments.status })
    .from(payments)
    .where(and(eq(payments.bookingId, row.id), eq(payments.kind, 'dp')))
    .orderBy(desc(payments.createdAt))
    .limit(2);
  // Setelah penolakan ada tagihan DP baru yang masih kosong; yang perlu dilihat staf adalah bukti yang ditolak.
  const dpPayment =
    latest?.status === 'pending' && previous?.status === 'rejected' ? previous : latest;
  return { ...row, dpPayment: dpPayment ?? null };
}

/**
 * Admin mengirim ulang tautan pembayaran DP (pelanggan kehilangan email atau tautannya sudah tidak terbaca).
 * Token mentah tidak tersimpan setelah email terkirim, jadi yang bisa dilakukan hanya menerbitkan token BARU:
 * token lama (termasuk cookie di perangkat pelanggan) dicabut, dan tautan baru dikirim ke email pemesan di booking.
 * Hanya untuk booking Private Trip yang masih menunggu DP dan belum lewat batas bayar.
 *
 * Galat bertipe: request_not_found, invalid_state.
 */
export async function resendPaymentLink(
  db: Db,
  input: { requestId: string; actorId: string },
  now: Date = new Date(),
) {
  return db.transaction(async (tx) => {
    if (!UUID.test(input.requestId)) {
      throw new QuoteError('request_not_found', 'Permintaan tidak ditemukan');
    }
    const [row] = await tx
      .select({ booking: bookings, requestCode: quoteRequests.code })
      .from(bookings)
      .innerJoin(proposals, eq(proposals.id, bookings.proposalId))
      .innerJoin(quoteRequests, eq(quoteRequests.id, proposals.quoteRequestId))
      .where(eq(quoteRequests.id, input.requestId))
      .orderBy(desc(bookings.createdAt))
      .limit(1)
      .for('update', { of: bookings });
    if (!row) throw new QuoteError('request_not_found', 'Permintaan atau booking tidak ditemukan');
    const b = row.booking;
    if (b.status !== 'pending_payment' || !b.holdExpiresAt || b.holdExpiresAt <= now) {
      throw new QuoteError('invalid_state', 'Tautan hanya dikirim untuk booking yang menunggu DP', {
        status: b.status,
      });
    }

    const token = await issueAccessToken(tx, b.id);
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'quote_request.payment_link_resent',
      entity: 'quote_request',
      entityId: input.requestId,
      // Pada permintaan (tampil di riwayat dashboard). Tanpa data pribadi atau token.
      after: { bookingCode: b.code },
    });
    await queueEmail(tx, {
      template: 'private_booking_link',
      to: b.contactEmail,
      payload: {
        kode_booking: b.code,
        nama: b.contactName,
        total: formatRupiah(b.totalAmount),
        dp: formatRupiah(b.dpAmount),
        batas: b.holdExpiresAt.toISOString(),
        link: `/pesanan/${b.code}?t=${token}`,
      },
    });
    return { code: b.code, token };
  });
}

/**
 * Akses ke halaman pesanan untuk PELANGGAN yang sudah memegang akses proposal (diverifikasi lewat tautan email
 * atau Cek Status). Hanya untuk permintaan berstatus Jadi booking dengan booking yang masih berlaku. Menerbitkan
 * token booking baru dan mencabut yang lama (sama seperti Cek Status booking). Null bila tidak ada.
 */
export async function issueBookingAccessForRequest(db: Executor, code: string) {
  if (!isRequestCode(code)) return null;
  const [row] = await db
    .select({ id: bookings.id, code: bookings.code })
    .from(bookings)
    .innerJoin(proposals, eq(proposals.id, bookings.proposalId))
    .innerJoin(quoteRequests, eq(quoteRequests.id, proposals.quoteRequestId))
    .where(
      and(
        eq(quoteRequests.code, code),
        eq(quoteRequests.status, 'converted'),
        inArray(bookings.status, ['pending_payment', 'confirmed', 'completed']),
      ),
    )
    .orderBy(desc(bookings.createdAt))
    .limit(1);
  if (!row) return null;
  return { code: row.code, token: await issueAccessToken(db, row.id) };
}
