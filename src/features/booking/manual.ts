import { and, desc, eq } from 'drizzle-orm';
import { formatRupiah } from '../../lib/format';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import { nextCode, type Executor } from '../../server/db/codes';
import {
  bookingParticipants,
  bookings,
  payments,
  tripSchedules,
  trips,
} from '../../server/db/schema';
import { queueEmail } from '../../server/outbox';
import { holdSeats } from '../schedules/quota';
import { paidAndRest } from './balance';
import { hashToken, newToken } from './draft';
import { BookingError } from './errors';
import { latestCancellationPolicyId } from './legal';
import { bookability, loadSchedule, priceFor } from './schedule';
import { contactSchema, fieldIssues, partySchema } from './schemas';
import { getBookingSettings } from './settings';
import { approvePaymentWithin } from './verify';

type Db = ReturnType<typeof getDb>;

/**
 * Reservasi manual oleh staf (telepon, WhatsApp, atau datang langsung) dan pencatatan pembayaran yang diterima di luar
 * halaman pelanggan (tunai atau transfer). Aturan bisnis:
 *  - Harga, DP, dan kuota tetap dihitung server dengan aturan yang sama seperti booking web; staf tidak menetapkan harga.
 *    Hanya trip Open yang terbit dan jadwal yang masih bisa dipesan; pemesan tidak perlu menyetujui syarat online, jadi
 *    \`legal_acceptance\` kosong dan \`source = manual\`. Batas satu hold per email tidak berlaku untuk staf.
 *  - Booking dibuat \`pending_payment\` dan menahan kursi. Bila staf menyatakan pembayaran sudah diterima, pembayaran
 *    langsung dicatat dan disetujui lewat jalur yang sama dengan verifikasi bukti (\`approvePaymentWithin\`): booking menjadi
 *    Confirmed, sisa tagihan dan batas pelunasan dihitung, email konfirmasi dikirim. Tanpa pembayaran, pelanggan
 *    menerima tautan sekali pakai yang ditampilkan staf satu kali dan email tagihan.
 *  - Pencatatan pembayaran untuk booking yang ada: DP (booking menunggu bayar, nominal dari DP sampai total) atau pelunasan
 *    (booking Confirmed berutang, nominal harus sama dengan sisa). Bukti yang sedang menunggu verifikasi diselesaikan di
 *    antrean Pembayaran, bukan ditimpa di sini. Semua tercatat di log audit dengan pelaku dan metode.
 */
export const MANUAL_METHODS = ['cash', 'bank_transfer'] as const;
export type ManualMethod = (typeof MANUAL_METHODS)[number];
export const MANUAL_METHOD_LABEL: Record<ManualMethod, string> = {
  cash: 'Tunai',
  bank_transfer: 'Transfer bank',
};
export const NOTE_MAX = 300;

export interface ManualPaymentInput {
  method: ManualMethod;
  amount: number;
  note?: string;
}

function checkMethod(method: string): asserts method is ManualMethod {
  if (!(MANUAL_METHODS as readonly string[]).includes(method)) {
    throw new BookingError('payment_invalid', 'Metode pembayaran tidak dikenal');
  }
}

/** Mencatat pembayaran yang diterima staf untuk booking yang ada, di dalam transaksi pemanggil. */
export async function recordPaymentWithin(
  tx: Executor,
  input: { bookingId: string; actorId: string } & ManualPaymentInput,
  now: Date = new Date(),
) {
  checkMethod(input.method);
  const note = (input.note ?? '').trim().slice(0, NOTE_MAX);
  const [booking] = await tx
    .select()
    .from(bookings)
    .where(eq(bookings.id, input.bookingId))
    .for('update');
  if (!booking) throw new BookingError('booking_not_found', 'Booking tidak ditemukan');
  const existing = await tx.select().from(payments).where(eq(payments.bookingId, booking.id));
  if (existing.some((p) => p.status === 'needs_verification')) {
    throw new BookingError(
      'invalid_state',
      'Ada bukti pembayaran yang menunggu verifikasi. Putuskan di antrean Pembayaran.',
    );
  }
  const amount = input.amount;
  if (!Number.isInteger(amount) || amount < 1) {
    throw new BookingError('payment_invalid', 'Nominal harus bilangan bulat lebih dari nol');
  }

  let paymentId: string;
  let kind: 'dp' | 'balance';
  if (booking.status === 'pending_payment') {
    kind = 'dp';
    if (amount < booking.dpAmount || amount > booking.totalAmount) {
      throw new BookingError('payment_invalid', 'Nominal DP di luar rentang DP sampai total', {
        min: booking.dpAmount,
        max: booking.totalAmount,
      });
    }
    const pending = existing
      .filter((p) => p.kind === 'dp' && p.status === 'pending')
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
    if (pending) {
      await tx
        .update(payments)
        .set({ amount, method: input.method, status: 'needs_verification' })
        .where(eq(payments.id, pending.id));
      paymentId = pending.id;
    } else {
      const [row] = await tx
        .insert(payments)
        .values({
          bookingId: booking.id,
          kind: 'dp',
          provider: 'manual',
          method: input.method,
          amount,
          status: 'needs_verification',
        })
        .returning({ id: payments.id });
      paymentId = row!.id;
    }
  } else if (
    booking.status === 'confirmed' &&
    (booking.balanceStatus === 'due' || booking.balanceStatus === 'overdue')
  ) {
    kind = 'balance';
    const { rest } = await paidAndRest(tx, booking.id, booking.totalAmount);
    if (rest <= 0 || amount !== rest) {
      throw new BookingError(
        'payment_invalid',
        'Nominal pelunasan harus sama dengan sisa tagihan',
        {
          rest,
        },
      );
    }
    const [row] = await tx
      .insert(payments)
      .values({
        bookingId: booking.id,
        kind: 'balance',
        provider: 'manual',
        method: input.method,
        amount,
        status: 'needs_verification',
      })
      .returning({ id: payments.id });
    paymentId = row!.id;
  } else {
    throw new BookingError('invalid_state', 'Booking ini tidak sedang menunggu pembayaran', {
      status: booking.status,
    });
  }

  const result = await approvePaymentWithin(tx, { paymentId, actorId: input.actorId }, now);
  await writeAudit(tx, {
    actorId: input.actorId,
    action: 'payment.recorded',
    entity: 'payment',
    entityId: paymentId,
    after: { code: booking.code, kind, method: input.method, amount, note: note || null },
  });
  return { ...result, paymentId, kind };
}

/** Pencatatan pembayaran manual untuk booking yang ada (izin `pembayaran.verifikasi`, diperiksa pemanggil). */
export async function recordPayment(
  db: Db,
  input: { bookingId: string; actorId: string } & ManualPaymentInput,
  now: Date = new Date(),
) {
  return db.transaction((tx) => recordPaymentWithin(tx, input, now));
}

export interface ManualBookingInput {
  actorId: string;
  scheduleId: string;
  adults: number;
  children: number;
  contact: { name: string; email: string; phone: string };
  /** Nama peserta, satu per elemen (opsional; kosong = hanya pemesan). Dewasa dulu, lalu anak. */
  participantNames?: string[];
  notes?: string;
  /** Pembayaran yang sudah diterima saat reservasi dibuat; kosong = tahan kursi menunggu pembayaran. Tanpa nominal = tepat DP. */
  payment?: { method: ManualMethod; amount?: number; note?: string } | null;
}

/** Membuat reservasi manual untuk Open Trip. Mengembalikan token akses mentah SEKALI (untuk tautan pelanggan). */
export async function createManualBooking(
  db: Db,
  input: ManualBookingInput,
  now: Date = new Date(),
) {
  return db.transaction(async (tx) => {
    const settings = await getBookingSettings(tx);
    const issues: Record<string, string> = {};
    const contact = contactSchema.safeParse(input.contact);
    if (!contact.success) Object.assign(issues, fieldIssues(contact.error, 'contact'));
    const party = partySchema(settings.maxParticipants).safeParse({
      adults: input.adults,
      children: input.children,
    });
    if (!party.success) Object.assign(issues, fieldIssues(party.error, 'party'));
    const names = (input.participantNames ?? []).map((n) => n.trim()).filter(Boolean);
    const seats = input.adults + input.children;
    if (names.length > seats) issues.participants = `Nama peserta tidak boleh lebih dari ${seats}`;
    if (names.some((n) => n.length < 2 || n.length > 100)) {
      issues.participants = 'Tiap nama peserta 2 sampai 100 huruf';
    }
    const notes = (input.notes ?? '').trim();
    if (notes.length > 500) issues.notes = 'Catatan maksimal 500 karakter';
    if (Object.keys(issues).length > 0 || !contact.success) {
      throw new BookingError('draft_incomplete', 'Data reservasi belum lengkap', { issues });
    }
    if (input.payment) checkMethod(input.payment.method);

    const found = await loadSchedule(tx, input.scheduleId);
    if (!found) throw new BookingError('schedule_not_found', 'Jadwal tidak ditemukan');
    const state = bookability(found.schedule, now);
    if (state === 'full') {
      throw new BookingError('quota_insufficient', 'Jadwal ini sudah penuh', {
        seatsLeft: 0,
        requested: seats,
      });
    }
    if (state !== 'ok') {
      throw new BookingError('schedule_unavailable', 'Jadwal tidak tersedia untuk dipesan', {
        reason: state,
      });
    }
    const price = priceFor(
      found,
      { adults: input.adults, children: input.children },
      settings.dpPercent,
    );
    if (price.dp < 1) {
      throw new BookingError(
        'schedule_unavailable',
        'Harga atau DP bernilai nol, tagihan tidak bisa dibuat',
        {
          reason: 'price_zero',
        },
      );
    }
    const paidNow = input.payment ? (input.payment.amount ?? price.dp) : null;
    if (paidNow !== null && (paidNow < price.dp || paidNow > price.total)) {
      throw new BookingError('payment_invalid', 'Nominal DP di luar rentang DP sampai total', {
        min: price.dp,
        max: price.total,
      });
    }

    const held = await holdSeats(tx, input.scheduleId, seats);
    if (!held) {
      throw new BookingError('quota_insufficient', 'Sisa kursi tidak cukup untuk jumlah peserta', {
        requested: seats,
      });
    }

    const code = await nextCode(tx, 'ARJ', now);
    const holdExpiresAt = new Date(now.getTime() + settings.holdMinutes * 60_000);
    const accessToken = newToken();
    const [booking] = await tx
      .insert(bookings)
      .values({
        code,
        scheduleId: input.scheduleId,
        type: 'open',
        status: 'pending_payment',
        contactName: contact.data.name,
        contactEmail: contact.data.email,
        contactPhone: contact.data.phone,
        adults: input.adults,
        children: input.children,
        seatCount: seats,
        priceLines: price.lines,
        totalAmount: price.total,
        dpPercent: price.dpPercent,
        dpAmount: price.dp,
        holdExpiresAt,
        cancellationPolicyId: await latestCancellationPolicyId(tx),
        source: 'manual',
        notes: notes || null,
        accessTokenHash: hashToken(accessToken),
      })
      .returning();

    const people = names.length > 0 ? names : [contact.data.name];
    await tx.insert(bookingParticipants).values(
      people.map((fullName, i) => ({
        bookingId: booking!.id,
        position: i + 1,
        fullName,
        kind: i < input.adults ? ('adult' as const) : ('child' as const),
      })),
    );
    await tx.insert(payments).values({
      bookingId: booking!.id,
      kind: 'dp',
      provider: 'manual',
      method: 'bank_transfer',
      amount: price.dp,
      status: 'pending',
      idempotencyKey: `dp:${booking!.id}`,
    });
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'booking.created_manual',
      entity: 'booking',
      entityId: booking!.id,
      after: {
        code,
        status: 'pending_payment',
        source: 'manual',
        scheduleId: input.scheduleId,
        seats,
        total: price.total,
        dp: price.dp,
      },
    });

    if (input.payment) {
      await recordPaymentWithin(
        tx,
        { bookingId: booking!.id, actorId: input.actorId, ...input.payment, amount: paidNow! },
        now,
      );
    } else {
      await queueEmail(tx, {
        template: 'booking_pending_payment',
        to: contact.data.email,
        payload: {
          kode_booking: code,
          nama: contact.data.name,
          paket: found.trip.title,
          tanggal: found.schedule.departureDate,
          total: formatRupiah(price.total),
          dp: formatRupiah(price.dp),
          batas_bayar: holdExpiresAt.toISOString(),
        },
      });
    }
    const [fresh] = await tx.select().from(bookings).where(eq(bookings.id, booking!.id));
    return {
      booking: fresh!,
      accessToken: input.payment ? null : accessToken,
      price,
      holdExpiresAt,
    };
  });
}

/** Jadwal yang bisa dipilih staf untuk reservasi manual: terbuka, mendatang, masih ada kursi (pilihan di form). */
export async function listBookableSchedules(db: Executor, now: Date = new Date()) {
  const rows = await db
    .select({ schedule: tripSchedules, trip: trips })
    .from(tripSchedules)
    .innerJoin(trips, eq(trips.id, tripSchedules.tripId))
    .where(
      and(eq(trips.type, 'open'), eq(trips.status, 'published'), eq(tripSchedules.status, 'open')),
    )
    .orderBy(tripSchedules.departureDate, desc(tripSchedules.id))
    .limit(200);
  return rows
    .filter((r) => bookability(r.schedule, now) === 'ok')
    .map((r) => ({
      id: r.schedule.id,
      title: r.trip.title,
      departureDate: r.schedule.departureDate,
      left: r.schedule.capacity - r.schedule.seatsTaken,
      unit: r.schedule.priceOverride ?? r.trip.basePrice,
      childUnit: r.trip.childPrice,
    }))
    .filter((r) => r.left > 0);
}
