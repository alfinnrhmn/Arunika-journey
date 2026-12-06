import { and, count, desc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { todayInJakarta } from '../../lib/format';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import { bookings, testimonials, trips, users } from '../../server/db/schema';
import { queueEmail } from '../../server/outbox';
import { unsubscribeSecret } from '../waitlist/unsubscribe';
import { readReviewToken, reviewPath, reviewToken } from './token';

/**
 * Ulasan terverifikasi. "Terverifikasi" berarti ditulis lewat tautan khusus yang hanya dikirim ke pemesan booking
 * yang perjalanannya sudah selesai (status `completed`), satu ulasan per booking. Alurnya:
 *
 *   1. Penyapu (`inviteReviews`) mengirim email tautan sekali per booking, untuk perjalanan yang berakhir dalam
 *      `INVITE_WINDOW_DAYS` hari terakhir (booking lama tidak dikirimi massal saat fitur ini dipasang).
 *   2. Pelanggan mengisi bintang, nama tampil, dan ulasan di /ulasan (sampai `OPEN_DAYS` hari setelah perjalanan).
 *   3. Ulasan masuk `pending`; staf menampilkannya (`verified`) atau menyembunyikannya dengan alasan tetap. Isi tidak
 *      bisa diubah staf: ulasan tampil sebagaimana ditulis, termasuk bintang rendah.
 *
 * Audit tidak memuat isi ulasan, nama, atau email.
 */
type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type Executor = Db | Tx;

export const INVITE_WINDOW_DAYS = 30;
export const OPEN_DAYS = 90;
export const BODY_MIN = 20;
export const BODY_MAX = 1000;
export const NAME_MIN = 2;
export const NAME_MAX = 60;

export type ReviewErrorCode =
  | 'invalid_input'
  | 'invalid_token'
  | 'not_eligible'
  | 'already_reviewed'
  | 'review_not_found'
  | 'invalid_state';
export class ReviewError extends Error {
  readonly code: ReviewErrorCode;
  readonly issues: Record<string, string>;
  constructor(code: ReviewErrorCode, message: string, issues: Record<string, string> = {}) {
    super(message);
    this.name = 'ReviewError';
    this.code = code;
    this.issues = issues;
  }
}
export const isReviewError = (e: unknown): e is ReviewError => e instanceof ReviewError;

// Nama tabel ditulis eksplisit: subquery mengacu baris `bookings` dari query luar.
/** Tanggal akhir perjalanan: jadwal (Open Trip) atau mulai + durasi permintaan (Private Trip). */
const tripEnd = sql`coalesce(
  (select ts.return_date from trip_schedules ts where ts.id = "bookings"."schedule_id"),
  (select qr.start_date + (qr.duration_days - 1)
     from proposals p join quote_requests qr on qr.id = p.quote_request_id
    where p.id = "bookings"."proposal_id")
)`;
const tripEndText = sql<string | null>`to_char(${tripEnd}, 'YYYY-MM-DD')`;
const tripIdOf = sql<
  string | null
>`(select ts.trip_id from trip_schedules ts where ts.id = "bookings"."schedule_id")`;
const tripTitleOf = sql<string>`coalesce(
  (select t.title from trip_schedules ts join trips t on t.id = ts.trip_id where ts.id = "bookings"."schedule_id"),
  (select trim('Private Trip ' || coalesce(qr.destination, ''))
     from proposals p join quote_requests qr on qr.id = p.quote_request_id
    where p.id = "bookings"."proposal_id"),
  'Private Trip'
)`;
const hasReview = sql`exists (select 1 from testimonials tm
  where tm.booking_id = "bookings"."id" and tm.deleted_at is null)`;

const addDays = (iso: string, n: number) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/** "Nadia Kartika Sari" -> "Nadia S." (usulan nama tampil; pelanggan boleh mengubahnya). */
export function suggestedName(full: string): string {
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '';
  if (parts.length === 1) return parts[0]!.slice(0, NAME_MAX);
  return `${parts[0]} ${parts.at(-1)![0]!.toUpperCase()}.`.slice(0, NAME_MAX);
}

const BULAN = [
  'Januari',
  'Februari',
  'Maret',
  'April',
  'Mei',
  'Juni',
  'Juli',
  'Agustus',
  'September',
  'Oktober',
  'November',
  'Desember',
];
/** "2026-08-14" -> "Agustus 2026". */
export function monthLabel(iso: string | null): string {
  const m = iso ? /^(\d{4})-(\d{2})/.exec(iso) : null;
  return m ? `${BULAN[Number(m[2]) - 1]} ${m[1]}` : '';
}

// ------------------------------------------------------------------------------------------------
// 1) Undangan

/** Mengirim tautan ulasan sekali per booking Selesai yang perjalanannya baru berakhir. Aman paralel dan berulang. */
export async function inviteReviews(db: Db, now: Date = new Date(), batch = 200) {
  const today = todayInJakarta(now);
  const from = addDays(today, -INVITE_WINDOW_DAYS);
  const secret = unsubscribeSecret();
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({
        id: bookings.id,
        code: bookings.code,
        name: bookings.contactName,
        email: bookings.contactEmail,
        title: tripTitleOf,
      })
      .from(bookings)
      .where(
        and(
          eq(bookings.status, 'completed'),
          isNull(bookings.reviewInvitedAt),
          sql`${tripEnd} between ${from}::date and ${today}::date`,
          sql`not ${hasReview}`,
        ),
      )
      .orderBy(bookings.id)
      .limit(batch)
      .for('update', { skipLocked: true });
    for (const r of rows) {
      await queueEmail(tx, {
        template: 'review_invite',
        to: r.email,
        payload: {
          nama: r.name,
          kode_booking: r.code,
          paket: r.title,
          link: reviewPath(reviewToken(r.id, secret)),
          batas_hari: OPEN_DAYS,
        },
      });
    }
    if (rows.length > 0) {
      await tx
        .update(bookings)
        .set({ reviewInvitedAt: now })
        .where(
          inArray(
            bookings.id,
            rows.map((r) => r.id),
          ),
        );
    }
    return { invited: rows.length };
  });
}

// ------------------------------------------------------------------------------------------------
// 2) Form ulasan

export type ReviewLookup =
  | { status: 'open'; tripTitle: string; month: string; suggestedName: string }
  | { status: 'done' | 'closed' | 'invalid' };

async function bookingForToken(db: Executor, token: string, lock = false) {
  const id = readReviewToken(token, unsubscribeSecret());
  if (!id) return null;
  const q = db
    .select({
      id: bookings.id,
      code: bookings.code,
      status: bookings.status,
      name: bookings.contactName,
      end: tripEndText,
      tripId: tripIdOf,
      title: tripTitleOf,
      reviewed: sql<boolean>`${hasReview}`,
    })
    .from(bookings)
    .where(eq(bookings.id, id))
    .limit(1);
  const [row] = lock ? await q.for('update') : await q;
  return row ?? null;
}

function eligibility(
  row: { status: string; end: string | null; reviewed: boolean },
  now: Date,
): 'open' | 'done' | 'closed' {
  if (row.reviewed) return 'done';
  if (row.status !== 'completed' || !row.end) return 'closed';
  const today = todayInJakarta(now);
  if (today > addDays(row.end, OPEN_DAYS)) return 'closed';
  return 'open';
}

/** Untuk halaman form: apakah tautan sah dan masih bisa dipakai? Tidak mengembalikan kontak atau kode booking. */
export async function lookupReview(
  db: Executor,
  token: string,
  now = new Date(),
): Promise<ReviewLookup> {
  const row = await bookingForToken(db, token);
  if (!row) return { status: 'invalid' };
  const state = eligibility(row, now);
  if (state !== 'open') return { status: state };
  return {
    status: 'open',
    tripTitle: row.title,
    month: monthLabel(row.end),
    suggestedName: suggestedName(row.name),
  };
}

const reviewSchema = z.object({
  bintang: z
    .string()
    .regex(/^[1-5]$/, 'Pilih 1 sampai 5 bintang.')
    .transform(Number),
  nama: z
    .string()
    .transform((v) => v.replace(/\s+/g, ' ').trim())
    .pipe(
      z
        .string()
        .min(NAME_MIN, 'Tulis nama yang ingin ditampilkan.')
        .max(NAME_MAX, `Nama maksimal ${NAME_MAX} karakter.`),
    ),
  ulasan: z
    .string()
    .transform((v) =>
      v
        .replace(/\r\n?/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim(),
    )
    .pipe(
      z
        .string()
        .min(BODY_MIN, `Ceritakan sedikit lebih banyak (minimal ${BODY_MIN} karakter).`)
        .max(BODY_MAX, `Ulasan maksimal ${BODY_MAX} karakter.`),
    ),
  setuju: z.literal('ya', 'Centang persetujuan agar ulasan bisa ditampilkan.'),
});
export type ReviewInput = z.infer<typeof reviewSchema>;

export function parseReviewInput(raw: Record<string, unknown>): ReviewInput {
  const s = (k: string, max: number) =>
    typeof raw[k] === 'string' ? (raw[k] as string).slice(0, max) : '';
  const r = reviewSchema.safeParse({
    bintang: s('bintang', 2),
    nama: s('nama', NAME_MAX + 40),
    ulasan: s('ulasan', BODY_MAX + 200),
    setuju: s('setuju', 4),
  });
  if (!r.success) {
    const issues: Record<string, string> = {};
    for (const i of r.error.issues) {
      const k = String(i.path[0] ?? 'form');
      issues[k] ??= i.message;
    }
    throw new ReviewError('invalid_input', 'Isian belum valid', issues);
  }
  return r.data;
}

/** Menyimpan ulasan (menunggu diperiksa). Booking dikunci agar dua kiriman bersamaan tidak menghasilkan dua ulasan. */
export async function submitReview(
  db: Db,
  token: string,
  input: ReviewInput,
  opts: { ip?: string | null; now?: Date } = {},
): Promise<string> {
  const now = opts.now ?? new Date();
  return db.transaction(async (tx) => {
    const row = await bookingForToken(tx, token, true);
    if (!row) throw new ReviewError('invalid_token', 'Tautan ulasan tidak sah');
    const state = eligibility(row, now);
    if (state === 'done')
      throw new ReviewError('already_reviewed', 'Ulasan untuk booking ini sudah ada');
    if (state === 'closed')
      throw new ReviewError('not_eligible', 'Tautan ulasan sudah tidak berlaku');
    const [t] = await tx
      .insert(testimonials)
      .values({
        bookingId: row.id,
        tripId: row.tripId,
        authorName: input.nama,
        body: input.ulasan,
        rating: input.bintang,
        status: 'pending',
        consentAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: testimonials.id });
    await writeAudit(tx, {
      action: 'review.submitted',
      entity: 'testimonial',
      entityId: t!.id,
      after: { code: row.code, rating: input.bintang },
      ip: opts.ip ?? null,
    });
    return t!.id;
  });
}

// ------------------------------------------------------------------------------------------------
// 3) Moderasi (dashboard, izin `konten.kelola`; diperiksa pemanggil)

export const HIDE_REASONS = {
  'data-pribadi': 'Memuat data pribadi',
  'kata-kasar': 'Memuat kata kasar',
  'permintaan-penulis': 'Atas permintaan penulisnya',
} as const;
export type HideReason = keyof typeof HIDE_REASONS;
export const isHideReason = (v: unknown): v is HideReason =>
  typeof v === 'string' && Object.hasOwn(HIDE_REASONS, v);

export const REVIEW_TABS = ['menunggu', 'tampil', 'disembunyikan', 'semua'] as const;
export type ReviewTab = (typeof REVIEW_TABS)[number];
export const REVIEW_TAB_LABEL: Record<ReviewTab, string> = {
  menunggu: 'Menunggu',
  tampil: 'Tampil',
  disembunyikan: 'Disembunyikan',
  semua: 'Semua',
};
export const parseReviewTab = (v: string | null): ReviewTab =>
  (REVIEW_TABS as readonly string[]).includes(v ?? '') ? (v as ReviewTab) : 'menunggu';
export const REVIEW_STATUS_LABEL = {
  pending: 'Menunggu',
  verified: 'Tampil',
  hidden: 'Disembunyikan',
} as const;

const TAB_STATUS: Record<ReviewTab, 'pending' | 'verified' | 'hidden' | null> = {
  menunggu: 'pending',
  tampil: 'verified',
  disembunyikan: 'hidden',
  semua: null,
};

const escapeLike = (s: string) => s.replace(/[\\%_]/g, '\\$&');

export async function listReviews(
  db: Executor,
  filters: { tab?: ReviewTab; q?: string; page?: number; pageSize?: number } = {},
) {
  const tab = filters.tab ?? 'menunggu';
  const pageSize = Math.min(Math.max(filters.pageSize ?? 20, 1), 100);
  const text = (filters.q ?? '').trim().slice(0, 80);
  const like = `%${escapeLike(text)}%`;
  const search: SQL | undefined = text
    ? or(
        sql`${testimonials.authorName} ilike ${like}`,
        sql`${testimonials.body} ilike ${like}`,
        sql`${bookings.code} ilike ${like}`,
        sql`${trips.title} ilike ${like}`,
      )
    : undefined;
  const base = and(isNull(testimonials.deletedAt), search);
  const status = TAB_STATUS[tab];
  const where = and(base, status ? eq(testimonials.status, status) : undefined);
  const from = () =>
    db
      .select({ n: count() })
      .from(testimonials)
      .leftJoin(bookings, eq(bookings.id, testimonials.bookingId))
      .leftJoin(trips, eq(trips.id, testimonials.tripId));

  const [totalRow] = await from().where(where);
  const total = Number(totalRow?.n ?? 0);
  const lastPage = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(Math.trunc(filters.page ?? 1) || 1, 1), lastPage);
  const items = await db
    .select({
      id: testimonials.id,
      authorName: testimonials.authorName,
      body: testimonials.body,
      rating: testimonials.rating,
      status: testimonials.status,
      createdAt: testimonials.createdAt,
      bookingCode: bookings.code,
      tripTitle: trips.title,
    })
    .from(testimonials)
    .leftJoin(bookings, eq(bookings.id, testimonials.bookingId))
    .leftJoin(trips, eq(trips.id, testimonials.tripId))
    .where(where)
    .orderBy(desc(testimonials.createdAt), desc(testimonials.id))
    .limit(pageSize)
    .offset((page - 1) * pageSize);

  const counts = {} as Record<ReviewTab, number>;
  for (const t of REVIEW_TABS) {
    const s = TAB_STATUS[t];
    const [row] = await from().where(and(base, s ? eq(testimonials.status, s) : undefined));
    counts[t] = Number(row?.n ?? 0);
  }
  return { items, total, page, pageSize, counts };
}

export async function countPendingReviews(db: Executor): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(testimonials)
    .where(and(eq(testimonials.status, 'pending'), isNull(testimonials.deletedAt)));
  return Number(row?.n ?? 0);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function getReview(db: Executor, id: string) {
  if (!UUID.test(id)) return null;
  const [row] = await db
    .select({
      id: testimonials.id,
      authorName: testimonials.authorName,
      body: testimonials.body,
      rating: testimonials.rating,
      status: testimonials.status,
      hiddenReason: testimonials.hiddenReason,
      consentAt: testimonials.consentAt,
      createdAt: testimonials.createdAt,
      reviewedAt: testimonials.reviewedAt,
      reviewerName: users.name,
      bookingId: bookings.id,
      bookingCode: bookings.code,
      bookingType: bookings.type,
      tripTitle: sql<
        string | null
      >`case when ${bookings.id} is null then ${trips.title} else ${tripTitleOf} end`,
      tripEnd: sql<
        string | null
      >`case when ${bookings.id} is null then null else ${tripEndText} end`,
    })
    .from(testimonials)
    .leftJoin(bookings, eq(bookings.id, testimonials.bookingId))
    .leftJoin(trips, eq(trips.id, testimonials.tripId))
    .leftJoin(users, eq(users.id, testimonials.reviewedBy))
    .where(and(eq(testimonials.id, id), isNull(testimonials.deletedAt)))
    .limit(1);
  return row ?? null;
}

/** Tampilkan (`verified`) atau sembunyikan (`hidden`, dengan alasan tetap). Status yang sama ditolak. */
export async function setReviewStatus(
  db: Db,
  args: {
    id: string;
    actorId: string;
    to: 'verified' | 'hidden';
    reason?: string | null;
    now?: Date;
  },
) {
  const now = args.now ?? new Date();
  if (args.to === 'hidden' && !isHideReason(args.reason)) {
    throw new ReviewError('invalid_input', 'Pilih alasan menyembunyikan', {
      alasan: 'Pilih alasan menyembunyikan ulasan.',
    });
  }
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ status: testimonials.status })
      .from(testimonials)
      .where(and(eq(testimonials.id, args.id), isNull(testimonials.deletedAt)))
      .for('update')
      .limit(1);
    if (!row) throw new ReviewError('review_not_found', 'Ulasan tidak ditemukan');
    if (row.status === args.to)
      throw new ReviewError('invalid_state', 'Status ulasan sudah berubah');
    const reason = args.to === 'hidden' ? (args.reason as HideReason) : null;
    await tx
      .update(testimonials)
      .set({
        status: args.to,
        hiddenReason: reason,
        reviewedBy: args.actorId,
        reviewedAt: now,
        updatedAt: now,
      })
      .where(eq(testimonials.id, args.id));
    await writeAudit(tx, {
      actorId: args.actorId,
      action: args.to === 'verified' ? 'review.published' : 'review.hidden',
      entity: 'testimonial',
      entityId: args.id,
      before: { status: row.status },
      after: { status: args.to, ...(reason ? { reason } : {}) },
    });
  });
}

// ------------------------------------------------------------------------------------------------
// 4) Tampil di situs

export interface PublicReview {
  id: string;
  authorName: string;
  body: string;
  rating: number;
  tripId: string | null;
  tripTitle: string;
  tripSlug: string | null;
  /** Bulan perjalanan, mis. "Agustus 2026"; kosong bila tidak diketahui. */
  month: string;
}

/**
 * Tingkat ukuran kutipan menurut panjang, agar ulasan panjang tetap muat di kotak testimoni desktop yang tingginya
 * tetap (isi tidak dipotong). Batasnya mengikuti BODY_MAX.
 */
export function quoteSize(text: string): 's' | 'm' | 'l' | 'xl' {
  const n = text.length;
  return n <= 180 ? 's' : n <= 350 ? 'm' : n <= 600 ? 'l' : 'xl';
}

const visible = and(eq(testimonials.status, 'verified'), isNull(testimonials.deletedAt));

/**
 * Ulasan yang tampil, terbaru dulu. `tripId` menyaring satu paket; `openOnly` hanya ulasan Open Trip; `kind` menyaring
 * menurut jenis BOOKING ('private' = ulasan Private Trip).
 */
export async function publicReviews(
  db: Executor,
  opts: { tripId?: string; openOnly?: boolean; kind?: 'open' | 'private'; limit?: number } = {},
): Promise<PublicReview[]> {
  const rows = await db
    .select({
      id: testimonials.id,
      authorName: testimonials.authorName,
      body: testimonials.body,
      rating: testimonials.rating,
      tripId: testimonials.tripId,
      tripSlug: trips.slug,
      tripTitle: sql<string>`case when ${bookings.id} is null then coalesce(${trips.title}, 'Private Trip') else ${tripTitleOf} end`,
      end: sql<string | null>`case when ${bookings.id} is null then null else ${tripEndText} end`,
    })
    .from(testimonials)
    .leftJoin(bookings, eq(bookings.id, testimonials.bookingId))
    .leftJoin(trips, eq(trips.id, testimonials.tripId))
    .where(
      and(
        visible,
        opts.tripId ? eq(testimonials.tripId, opts.tripId) : undefined,
        opts.kind ? eq(bookings.type, opts.kind) : undefined,
        opts.openOnly
          ? and(eq(trips.type, 'open'), eq(trips.status, 'published'), isNull(trips.deletedAt))
          : undefined,
      ),
    )
    .orderBy(desc(testimonials.createdAt), desc(testimonials.id))
    .limit(Math.min(Math.max(opts.limit ?? 10, 1), 50));
  return rows.map(({ end, ...r }) => ({ ...r, month: monthLabel(end) }));
}

/** Rata-rata bintang (satu desimal) dan jumlah ulasan yang tampil; null bila belum ada. */
export async function reviewSummary(
  db: Executor,
  opts: { tripId?: string } = {},
): Promise<{ average: number; count: number } | null> {
  const [row] = await db
    .select({ n: count(), avg: sql<string | null>`round(avg(${testimonials.rating}), 1)` })
    .from(testimonials)
    .where(and(visible, opts.tripId ? eq(testimonials.tripId, opts.tripId) : undefined));
  const n = Number(row?.n ?? 0);
  return n > 0 ? { average: Number(row!.avg), count: n } : null;
}
