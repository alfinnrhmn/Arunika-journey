import { randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { formatDateShort, formatRupiah, todayInJakarta } from '../../lib/format';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import type { Executor } from '../../server/db/codes';
import {
  bookings,
  media,
  payments,
  proposals,
  quoteRequests,
  refunds,
  tripSchedules,
  trips,
} from '../../server/db/schema';
import { queueEmail } from '../../server/outbox';
import type { ObjectStorage } from '../../server/storage';
import { addDaysIso } from '../quotes/proposal-schemas';
import { hashToken } from './draft';
import { BookingError } from './errors';
import { validateProofFile } from './proof';

type Db = ReturnType<typeof getDb>;

/**
 * Pelunasan (sisa pembayaran setelah DP). Aturan bisnis:
 *  - Saat DP disetujui, booking mendapat `balance_status = due` dan batas pelunasan `balance_due_date` = tanggal berangkat
 *    dikurangi `balanceDueDays` (Pengaturan; bawaan 7 hari / H-7). Bila batas itu sudah lewat atau
 *    terlalu dekat, pelanggan diberi paling sedikit satu hari, dan batas tidak pernah melewati hari berangkat.
 *    Private Trip tanpa tanggal berangkat: batas kosong (tidak ada pengingat atau penandaan lewat tempo otomatis).
 *  - Pelanggan membayar sisa lewat transfer manual dan mengunggah bukti di halaman pesanan; admin memverifikasi di antrean
 *    Pembayaran (jalur yang sama dengan DP). Jumlahnya dihitung server: total dikurangi semua pembayaran yang lunas.
 *  - Penyapu (idempotent, aman paralel, dipanggil housekeeping dan skrip): tandai `overdue` setelah batas lewat, kirim satu
 *    pengingat saat batas tinggal `REMINDER_DAYS` hari, dan tandai booking `completed` setelah perjalanan berakhir dan
 *    tidak ada sisa tagihan.
 *  - Konsekuensi lewat tempo (bawaan umum, pemilik 2026-12-04): setelah `OVERDUE_CANCEL_GRACE_DAYS` hari masa tenggang,
 *    booking dibatalkan otomatis (`sweepOverdueCancellations`, cancel.ts) dengan refund menurut kebijakan batal. Staf
 *    dapat memperpanjang batas pelunasan (`extendBalanceDue`) untuk mencegahnya.
 */
export const REMINDER_DAYS = 3;
/** Masa tenggang setelah batas pelunasan sebelum booking dibatalkan otomatis. */
export const OVERDUE_CANCEL_GRACE_DAYS = 2;

/** Batas pelunasan: tanggal berangkat − hari, minimal besok, maksimal hari berangkat. Tanpa tanggal berangkat: null. */
export function computeBalanceDueDate(opts: {
  departure: string | null;
  dueDays: number;
  today: string;
}): string | null {
  if (!opts.departure) return null;
  const wanted = addDaysIso(opts.departure, -opts.dueDays);
  const earliest = addDaysIso(opts.today, 1);
  const due = wanted > earliest ? wanted : earliest;
  return due > opts.departure ? opts.departure : due;
}

/** Tanggal berangkat sebuah booking: jadwal (Open Trip) atau tanggal mulai permintaan (Private Trip), bila ada. */
export async function departureOf(
  db: Executor,
  booking: { scheduleId: string | null; proposalId: string | null },
): Promise<string | null> {
  if (booking.scheduleId) {
    const [s] = await db
      .select({ d: tripSchedules.departureDate })
      .from(tripSchedules)
      .where(eq(tripSchedules.id, booking.scheduleId));
    return s?.d ?? null;
  }
  if (booking.proposalId) {
    const [r] = await db
      .select({ d: quoteRequests.startDate })
      .from(proposals)
      .innerJoin(quoteRequests, eq(quoteRequests.id, proposals.quoteRequestId))
      .where(eq(proposals.id, booking.proposalId));
    return r?.d ?? null;
  }
  return null;
}

/**
 * Judul dan tanggal berangkat untuk isi email. Open Trip: dari jadwal dan paketnya. Private Trip: tidak ada jadwal, jadi
 * "Private Trip <tujuan>" dan tanggal mulai dari permintaannya. Kosong bila tidak diketahui.
 */
export async function tripLabelOf(
  db: Executor,
  booking: { scheduleId: string | null; proposalId: string | null },
): Promise<{ paket: string; tanggal: string }> {
  if (booking.scheduleId) {
    const [info] = await db
      .select({ title: trips.title, departure: tripSchedules.departureDate })
      .from(tripSchedules)
      .innerJoin(trips, eq(trips.id, tripSchedules.tripId))
      .where(eq(tripSchedules.id, booking.scheduleId));
    return { paket: info?.title ?? '', tanggal: info?.departure ?? '' };
  }
  if (booking.proposalId) {
    const [req] = await db
      .select({ destination: quoteRequests.destination, startDate: quoteRequests.startDate })
      .from(proposals)
      .innerJoin(quoteRequests, eq(quoteRequests.id, proposals.quoteRequestId))
      .where(eq(proposals.id, booking.proposalId));
    return {
      paket: `Private Trip ${req?.destination ?? ''}`.trim(),
      tanggal: req?.startDate ?? '',
    };
  }
  return { paket: '', tanggal: '' };
}

/** Status pembayaran yang uangnya pernah diterima (sebagian atau seluruhnya mungkin sudah dikembalikan). */
export const RECEIVED_PAYMENT_STATUSES = ['paid', 'partially_refunded', 'refunded'] as const;

/**
 * Uang booking: `received` = semua pembayaran yang pernah diterima, `refunded` = refund yang SUDAH ditransfer
 * (`processed`; yang menunggu Owner atau disetujui belum mengurangi apa pun), `paid` = bersih (`received - refunded`),
 * dan `rest` = sisa tagihan terhadap total dari angka bersih. Untuk booking aktif (belum pernah di-refund) `paid` sama
 * dengan jumlah pembayaran lunas. Apakah sisa itu masih ditagih tergantung status booking, diputuskan pemanggil.
 */
export async function paidAndRest(db: Executor, bookingId: string, total: number) {
  const [row] = await db
    .select({ received: sql<number>`coalesce(sum(${payments.amount}), 0)::bigint` })
    .from(payments)
    .where(
      and(
        eq(payments.bookingId, bookingId),
        inArray(payments.status, [...RECEIVED_PAYMENT_STATUSES]),
      ),
    );
  const [back] = await db
    .select({ refunded: sql<number>`coalesce(sum(${refunds.amount}), 0)::bigint` })
    .from(refunds)
    .innerJoin(payments, eq(payments.id, refunds.paymentId))
    .where(and(eq(payments.bookingId, bookingId), eq(refunds.status, 'processed')));
  const received = Number(row?.received ?? 0);
  const refunded = Number(back?.refunded ?? 0);
  const paid = Math.max(0, received - refunded);
  return { paid, rest: Math.max(0, total - paid), received, refunded };
}

/**
 * Ada refund yang belum selesai (menunggu Owner, atau disetujui tetapi belum ditransfer). `paidAndRest` hanya
 * mengurangi refund `processed`, jadi selama ada yang terbuka, menghitung ulang harga akan menganggap uang yang sama
 * masih ada dan mengajukannya untuk direfund lagi. Ubah peserta dan pindah jadwal menunggu refund itu selesai.
 */
export async function hasOpenRefund(db: Executor, bookingId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: refunds.id })
    .from(refunds)
    .innerJoin(payments, eq(payments.id, refunds.paymentId))
    .where(
      and(
        eq(payments.bookingId, bookingId),
        inArray(refunds.status, ['pending_approval', 'approved']),
      ),
    )
    .limit(1);
  return !!row;
}

// ------------------------------------------------------------------------------------------------
// Pelanggan: unggah bukti pelunasan
// ------------------------------------------------------------------------------------------------

/**
 * Pelanggan mengunggah bukti pelunasan. Hanya untuk booking `confirmed` yang masih punya sisa tagihan
 * (`due` atau `overdue`) dan hanya pemegang token akses. Tagihan pelunasan dibuat saat unggahan pertama (jumlah dari
 * server); unggahan berikutnya mengganti bukti selama masih menunggu verifikasi, atau membuat tagihan baru setelah
 * ditolak. Pembayaran masuk antrean verifikasi; status `paid` hanya lewat persetujuan admin.
 */
export async function submitBalanceProof(
  db: Db,
  storage: ObjectStorage,
  input: { code: string; token: string; data: Buffer; mime: string },
) {
  const type = validateProofFile(input.data, input.mime);

  const [found] = await db
    .select({ id: bookings.id })
    .from(bookings)
    .where(
      and(eq(bookings.code, input.code), eq(bookings.accessTokenHash, hashToken(input.token))),
    );
  if (!found) throw new BookingError('booking_not_found', 'Booking tidak ditemukan');

  const key = `proofs/${input.code}/${randomUUID()}.${type.ext}`;
  await storage.put(key, input.data, input.mime);

  return db.transaction(async (tx) => {
    // Kunci booking: dua unggahan serentak tidak boleh membuat dua tagihan pelunasan.
    const [booking] = await tx
      .select()
      .from(bookings)
      .where(eq(bookings.id, found.id))
      .for('update');
    if (
      !booking ||
      booking.status !== 'confirmed' ||
      (booking.balanceStatus !== 'due' && booking.balanceStatus !== 'overdue')
    ) {
      throw new BookingError(
        'invalid_state',
        'Booking ini tidak punya sisa tagihan untuk dilunasi',
        {
          status: booking?.status,
        },
      );
    }
    const { rest } = await paidAndRest(tx, booking.id, booking.totalAmount);
    if (rest <= 0) throw new BookingError('invalid_state', 'Tidak ada sisa tagihan');

    const [open] = await tx
      .select()
      .from(payments)
      .where(
        and(
          eq(payments.bookingId, booking.id),
          eq(payments.kind, 'balance'),
          inArray(payments.status, ['pending', 'needs_verification']),
        ),
      )
      .orderBy(desc(payments.createdAt))
      .limit(1);
    const payment =
      open ??
      (
        await tx
          .insert(payments)
          .values({ bookingId: booking.id, kind: 'balance', provider: 'manual', amount: rest })
          .returning()
      )[0]!;

    const [file] = await tx
      .insert(media)
      .values({ storageKey: key, mime: input.mime, size: input.data.length, tags: ['bukti-bayar'] })
      .returning();
    const [updated] = await tx
      .update(payments)
      .set({ proofMediaId: file!.id, status: 'needs_verification', method: 'bank_transfer' })
      .where(eq(payments.id, payment.id))
      .returning();
    await writeAudit(tx, {
      action: 'payment.proof_submitted',
      entity: 'payment',
      entityId: payment.id,
      before: { status: payment.status },
      after: { status: 'needs_verification', kind: 'balance', bookingCode: booking.code },
    });
    return { payment: updated!, mediaId: file!.id };
  });
}

// ------------------------------------------------------------------------------------------------
// Penyapu: jatuh tempo, pengingat, selesai
// ------------------------------------------------------------------------------------------------

export interface BalanceSweepReport {
  overdue: number;
  reminded: number;
  completed: number;
}

/**
 * Menjalankan tiga penyapuan. Tiap langkah satu UPDATE ... RETURNING bersyarat, jadi dua penyapu serentak tidak
 * mengerjakan baris yang sama dua kali (tidak ada email ganda). `now` bisa disuntikkan untuk uji.
 */
export async function sweepBalances(db: Db, now: Date = new Date()): Promise<BalanceSweepReport> {
  const today = todayInJakarta(now);
  const reminderLimit = addDaysIso(today, REMINDER_DAYS);

  // 1) Lewat jatuh tempo.
  const overdue = await db.transaction(async (tx) => {
    const rows = await tx
      .update(bookings)
      .set({ balanceStatus: 'overdue' })
      .where(
        and(
          eq(bookings.status, 'confirmed'),
          eq(bookings.balanceStatus, 'due'),
          sql`${bookings.balanceDueDate} < ${today}::date`,
          // Bukti pelunasan yang menunggu verifikasi staf: pelanggan sudah membayar, jangan ditandai terlambat.
          sql`not exists (select 1 from payments p where p.booking_id = "bookings"."id" and p.status = 'needs_verification')`,
        ),
      )
      .returning({
        id: bookings.id,
        code: bookings.code,
        name: bookings.contactName,
        email: bookings.contactEmail,
        total: bookings.totalAmount,
        due: bookings.balanceDueDate,
      });
    for (const b of rows) {
      const { rest } = await paidAndRest(tx, b.id, b.total);
      await writeAudit(tx, {
        action: 'booking.balance_overdue',
        entity: 'booking',
        entityId: b.id,
        before: { balanceStatus: 'due' },
        after: { balanceStatus: 'overdue', code: b.code, dueDate: b.due, rest },
      });
      await queueEmail(tx, {
        template: 'balance_overdue',
        to: b.email,
        payload: {
          kode_booking: b.code,
          nama: b.name,
          sisa: formatRupiah(rest),
          jatuh_tempo: b.due,
          batal_otomatis: b.due ? addDaysIso(b.due, OVERDUE_CANCEL_GRACE_DAYS + 1) : '',
        },
      });
    }
    return rows.length;
  });

  // 2) Pengingat satu kali saat batas tinggal REMINDER_DAYS hari.
  const reminded = await db.transaction(async (tx) => {
    const rows = await tx
      .update(bookings)
      .set({ balanceRemindedAt: now })
      .where(
        and(
          eq(bookings.status, 'confirmed'),
          eq(bookings.balanceStatus, 'due'),
          isNull(bookings.balanceRemindedAt),
          sql`${bookings.balanceDueDate} between ${today}::date and ${reminderLimit}::date`,
          sql`not exists (select 1 from payments p where p.booking_id = "bookings"."id" and p.status = 'needs_verification')`,
        ),
      )
      .returning({
        id: bookings.id,
        code: bookings.code,
        name: bookings.contactName,
        email: bookings.contactEmail,
        total: bookings.totalAmount,
        due: bookings.balanceDueDate,
      });
    for (const b of rows) {
      const { rest } = await paidAndRest(tx, b.id, b.total);
      await queueEmail(tx, {
        template: 'balance_reminder',
        to: b.email,
        payload: {
          kode_booking: b.code,
          nama: b.name,
          sisa: formatRupiah(rest),
          jatuh_tempo: b.due,
        },
      });
    }
    return rows.length;
  });

  // 3) Perjalanan berakhir dan tidak ada sisa tagihan: Selesai. Tanggal akhir: jadwal (Open) atau mulai + durasi
  // permintaan (Private); tanpa tanggal tidak pernah selesai otomatis.
  const completed = await db.transaction(async (tx) => {
    const rows = await tx
      .update(bookings)
      .set({ status: 'completed' })
      .where(
        and(
          eq(bookings.status, 'confirmed'),
          sql`(${bookings.balanceStatus} is null or ${bookings.balanceStatus} = 'paid')`,
          // Nama tabel ditulis eksplisit: Drizzle membuangnya dari kolom pada query satu tabel (subquery jadi salah acuan).
          sql`coalesce(
            (select ts.return_date from trip_schedules ts where ts.id = "bookings"."schedule_id"),
            (select qr.start_date + (qr.duration_days - 1)
               from proposals p join quote_requests qr on qr.id = p.quote_request_id
              where p.id = "bookings"."proposal_id")
          ) < ${today}::date`,
        ),
      )
      .returning({ id: bookings.id, code: bookings.code });
    for (const b of rows) {
      await writeAudit(tx, {
        action: 'booking.completed',
        entity: 'booking',
        entityId: b.id,
        before: { status: 'confirmed' },
        after: { status: 'completed', code: b.code },
      });
    }
    return rows.length;
  });

  return { overdue, reminded, completed };
}

export const EXTEND_REASON_MIN = 3;
export const EXTEND_REASON_MAX = 500;

/**
 * Staf memperpanjang batas pelunasan booking Confirmed yang masih berutang (`due` atau `overdue`): batas baru harus
 * sesudah hari ini dan sesudah batas lama, dan tidak melewati hari berangkat. Status kembali `due` (penandaan lewat
 * tempo dan pembatalan otomatis mengikuti batas baru), pengingat diulang, audit dan email tercatat.
 */
export async function extendBalanceDue(
  db: Db,
  input: { bookingId: string; actorId: string; dueDate: string; reason: string },
  now: Date = new Date(),
) {
  const reason = input.reason.trim();
  if (reason.length < EXTEND_REASON_MIN || reason.length > EXTEND_REASON_MAX) {
    throw new BookingError('reason_required', 'Alasan wajib diisi (3 sampai 500 karakter)');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.dueDate)) {
    throw new BookingError('due_invalid', 'Tanggal batas pelunasan tidak sah');
  }
  return db.transaction(async (tx) => {
    const [b] = await tx
      .select()
      .from(bookings)
      .where(eq(bookings.id, input.bookingId))
      .for('update');
    if (!b) throw new BookingError('booking_not_found', 'Booking tidak ditemukan');
    if (b.status !== 'confirmed' || (b.balanceStatus !== 'due' && b.balanceStatus !== 'overdue')) {
      throw new BookingError(
        'invalid_state',
        'Booking ini tidak punya sisa pelunasan yang bisa diperpanjang',
      );
    }
    const today = todayInJakarta(now);
    const departure = await departureOf(tx, b);
    const tooEarly =
      input.dueDate <= today || (b.balanceDueDate !== null && input.dueDate <= b.balanceDueDate);
    if (tooEarly || (departure !== null && input.dueDate > departure)) {
      throw new BookingError(
        'due_invalid',
        'Batas baru harus sesudah hari ini dan batas lama, dan tidak melewati hari berangkat',
        { max: departure },
      );
    }
    await tx
      .update(bookings)
      .set({ balanceStatus: 'due', balanceDueDate: input.dueDate, balanceRemindedAt: null })
      .where(eq(bookings.id, b.id));
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'booking.balance_extended',
      entity: 'booking',
      entityId: b.id,
      before: { balanceStatus: b.balanceStatus, dueDate: b.balanceDueDate },
      after: { balanceStatus: 'due', dueDate: input.dueDate, code: b.code, reason },
    });
    const { rest } = await paidAndRest(tx, b.id, b.totalAmount);
    await queueEmail(tx, {
      template: 'balance_extended',
      to: b.contactEmail,
      payload: {
        kode_booking: b.code,
        nama: b.contactName,
        sisa: formatRupiah(rest),
        jatuh_tempo: input.dueDate,
      },
    });
    return { code: b.code, dueDate: input.dueDate };
  });
}

/** Ringkasan teks untuk email dan tampilan: "Sab, 12 Des 2026" atau kosong. */
export const dueText = (iso: string | null | undefined) => (iso ? formatDateShort(iso) : '');
