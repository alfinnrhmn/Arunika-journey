import { and, asc, count, desc, eq, ilike, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import type { Executor } from '../../server/db/codes';
import { auditLogs, proposals, quoteRequests, users } from '../../server/db/schema';
import type { Role } from '../../server/auth/permissions';
import { QuoteError } from './errors';

/**
 * Sisi dashboard untuk permintaan Private Trip (daftar, detail, dan aksi tinjauan). Izin `request.kelola`
 * diperiksa pemanggil (halaman dan endpoint aksi), bukan di sini. Semua aksi: satu transaksi, baris permintaan
 * dikunci (`FOR UPDATE`) sebelum diperiksa, dan satu baris audit. Penyusunan dan pengiriman proposal BELUM ada.
 */
export type RequestStatus = (typeof quoteRequests.$inferSelect)['status'];

export const REQUEST_STATUS_LABEL: Record<RequestStatus, string> = {
  pending_review: 'Pending Review',
  in_progress: 'Menyusun proposal',
  proposal_sent: 'Proposal terkirim',
  approved: 'Disetujui',
  revision_requested: 'Revisi diminta',
  declined: 'Tidak dilanjutkan',
  converted: 'Jadi booking',
  expired: 'Kedaluwarsa',
};

export const REQUEST_TABS = [
  'semua',
  'pending_review',
  'menyusun',
  'terkirim',
  'disetujui',
  'ditutup',
] as const;
export type RequestTab = (typeof REQUEST_TABS)[number];

export const REQUEST_TAB_LABEL: Record<RequestTab, string> = {
  semua: 'Semua',
  pending_review: 'Pending Review',
  menyusun: 'Menyusun proposal',
  terkirim: 'Proposal terkirim',
  disetujui: 'Disetujui',
  ditutup: 'Ditutup',
};

const TAB_STATUSES: Record<Exclude<RequestTab, 'semua'>, RequestStatus[]> = {
  pending_review: ['pending_review'],
  menyusun: ['in_progress'],
  // Revisi diminta pelanggan juga menunggu tindakan atas proposal yang sudah terkirim.
  terkirim: ['proposal_sent', 'revision_requested'],
  disetujui: ['approved', 'converted'],
  ditutup: ['declined', 'expired'],
};

export function parseRequestTab(value: string | null | undefined): RequestTab {
  return (REQUEST_TABS as readonly string[]).includes(value ?? '')
    ? (value as RequestTab)
    : 'semua';
}

/** Status yang masih boleh ditinjau dan di-PIC-kan admin (belum ada proposal terkirim atau sudah ditutup). */
const OPEN_FOR_REVIEW: RequestStatus[] = ['pending_review', 'in_progress'];

const escapeLike = (s: string) => s.replace(/[\\%_]/g, '\\$&');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RequestFilters {
  tab?: RequestTab;
  /** Cari kode, nama, email, atau tujuan. */
  q?: string;
  page?: number;
  pageSize?: number;
}

export interface RequestRow {
  id: string;
  code: string;
  status: RequestStatus;
  contactName: string;
  destination: string | null;
  startDate: string | null;
  endDate: string | null;
  budget: string | null;
  participants: number;
  children: number;
  createdAt: Date;
  assignedTo: string | null;
  assigneeName: string | null;
  /** Tahap booking terbaru dari permintaan yang sudah jadi booking (null selain itu): status dan keadaan pelunasan. */
  bookingStatus: string | null;
  bookingBalance: string | null;
}

export interface RequestList {
  items: RequestRow[];
  total: number;
  page: number;
  pageSize: number;
  /** Jumlah per tab dengan pencarian yang sama (tab sendiri tidak dihitung sebagai filter). */
  counts: Record<RequestTab, number>;
}

function searchCondition(q: string | undefined): SQL | undefined {
  const text = q?.trim().slice(0, 80);
  if (!text) return undefined;
  const like = `%${escapeLike(text)}%`;
  return or(
    ilike(quoteRequests.code, like),
    ilike(quoteRequests.contactName, like),
    ilike(quoteRequests.contactEmail, like),
    ilike(quoteRequests.destination, like),
  );
}

export async function listRequests(
  db: Executor,
  filters: RequestFilters = {},
): Promise<RequestList> {
  const tab = filters.tab ?? 'semua';
  const pageSize = Math.min(Math.max(filters.pageSize ?? 20, 1), 100);
  const search = searchCondition(filters.q);

  const tabCondition =
    tab === 'semua' ? undefined : inArray(quoteRequests.status, TAB_STATUSES[tab]);
  const where = and(...[search, tabCondition].filter((c): c is SQL => !!c));

  const [totalRow] = await db.select({ n: count() }).from(quoteRequests).where(where);
  const total = Number(totalRow?.n ?? 0);
  const lastPage = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(Math.trunc(filters.page ?? 1) || 1, 1), lastPage);

  const items = await db
    .select({
      id: quoteRequests.id,
      code: quoteRequests.code,
      status: quoteRequests.status,
      contactName: quoteRequests.contactName,
      destination: quoteRequests.destination,
      startDate: quoteRequests.startDate,
      endDate: quoteRequests.endDate,
      budget: quoteRequests.budget,
      participants: quoteRequests.participants,
      children: quoteRequests.children,
      createdAt: quoteRequests.createdAt,
      assignedTo: quoteRequests.assignedTo,
      assigneeName: users.name,
      // Nama tabel ditulis eksplisit pada subquery (Drizzle bisa membuang awalan tabel dari kolom).
      bookingStatus: sql<
        string | null
      >`(select b.status::text from bookings b join proposals p on p.id = b.proposal_id where p.quote_request_id = "quote_requests"."id" order by b.created_at desc limit 1)`,
      bookingBalance: sql<
        string | null
      >`(select b.balance_status::text from bookings b join proposals p on p.id = b.proposal_id where p.quote_request_id = "quote_requests"."id" order by b.created_at desc limit 1)`,
    })
    .from(quoteRequests)
    .leftJoin(users, eq(users.id, quoteRequests.assignedTo))
    .where(where)
    // Yang menunggu paling lama di atas untuk antrean tinjauan; yang sudah ditutup paling baru di atas.
    .orderBy(
      tab === 'pending_review' || tab === 'menyusun'
        ? asc(quoteRequests.createdAt)
        : desc(quoteRequests.createdAt),
      desc(quoteRequests.id),
    )
    .limit(pageSize)
    .offset((page - 1) * pageSize);

  const byStatus = await db
    .select({ status: quoteRequests.status, n: count() })
    .from(quoteRequests)
    .where(search)
    .groupBy(quoteRequests.status);
  const n = (statuses: RequestStatus[]) =>
    byStatus.filter((r) => statuses.includes(r.status)).reduce((sum, r) => sum + Number(r.n), 0);
  const counts = {
    semua: byStatus.reduce((sum, r) => sum + Number(r.n), 0),
    pending_review: n(TAB_STATUSES.pending_review),
    menyusun: n(TAB_STATUSES.menyusun),
    terkirim: n(TAB_STATUSES.terkirim),
    disetujui: n(TAB_STATUSES.disetujui),
    ditutup: n(TAB_STATUSES.ditutup),
  } satisfies Record<RequestTab, number>;

  return { items, total, page, pageSize, counts };
}

/** Proposal versi tertinggi tiap permintaan (kartu papan menampilkan harga dan keadaannya). */
function latestProposalRows(db: Executor, requestIds: string[]) {
  return db
    .select({
      requestId: proposals.quoteRequestId,
      priceTotal: proposals.priceTotal,
      status: proposals.status,
      validUntil: proposals.validUntil,
    })
    .from(proposals)
    .where(inArray(proposals.quoteRequestId, requestIds))
    .orderBy(asc(proposals.version));
}

export async function latestProposals(db: Executor, requestIds: string[]) {
  const rows = requestIds.length > 0 ? await latestProposalRows(db, requestIds) : [];
  // Urut naik: entri terakhir per permintaan (versi tertinggi) yang tersisa di peta.
  return new Map(rows.map((r) => [r.requestId, r]));
}

/** Jumlah permintaan Pending Review, untuk lencana menu. */
export async function countPendingRequests(db: Executor): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(quoteRequests)
    .where(eq(quoteRequests.status, 'pending_review'));
  return Number(row?.n ?? 0);
}

export interface RequestEvent {
  at: Date;
  action: string;
  actorName: string | null;
  /** Alasan yang diketik staf (hanya untuk penutupan permintaan); bukan data pelanggan. */
  reason: string | null;
}

export interface RequestDetail {
  request: typeof quoteRequests.$inferSelect;
  assignee: { id: string; name: string } | null;
  proposalCount: number;
  events: RequestEvent[];
}

export async function getRequestDetail(db: Executor, id: string): Promise<RequestDetail | null> {
  if (!UUID.test(id)) return null;
  const [request] = await db.select().from(quoteRequests).where(eq(quoteRequests.id, id));
  if (!request) return null;

  const [assignee] = request.assignedTo
    ? await db
        .select({ id: users.id, name: users.name })
        .from(users)
        .where(eq(users.id, request.assignedTo))
    : [];
  const [proposalRow] = await db
    .select({ n: count() })
    .from(proposals)
    .where(eq(proposals.quoteRequestId, id));
  const rows = await db
    .select({
      at: auditLogs.createdAt,
      action: auditLogs.action,
      actorName: users.name,
      diff: auditLogs.diff,
    })
    .from(auditLogs)
    .leftJoin(users, eq(users.id, auditLogs.actorId))
    .where(and(eq(auditLogs.entity, 'quote_request'), eq(auditLogs.entityId, id)))
    // `created_at` = awal transaksi, bukan waktu tulis; id (UUID v7) menjaga urutan stabil saat waktunya sama.
    .orderBy(asc(auditLogs.createdAt), asc(auditLogs.id));

  const events = rows.map((r) => {
    const reason = (r.diff as { after?: { reason?: unknown } } | null)?.after?.reason;
    return {
      at: r.at,
      action: r.action,
      actorName: r.actorName,
      reason: typeof reason === 'string' ? reason : null,
    };
  });
  return {
    request,
    assignee: assignee ?? null,
    proposalCount: Number(proposalRow?.n ?? 0),
    events,
  };
}

type Actor = { actorId: string; role?: Role };

/** Mengunci dan membaca baris permintaan di dalam transaksi; null bila tidak ada. */
async function lockRequest(tx: Executor, id: string) {
  if (!UUID.test(id)) return null;
  const [row] = await tx
    .select({
      id: quoteRequests.id,
      status: quoteRequests.status,
      assignedTo: quoteRequests.assignedTo,
    })
    .from(quoteRequests)
    .where(eq(quoteRequests.id, id))
    .for('update');
  return row ?? null;
}

type Db = ReturnType<typeof getDb>;

const notFound = () => new QuoteError('request_not_found', 'Permintaan tidak ditemukan');
const wrongState = (status: RequestStatus) =>
  new QuoteError('invalid_state', 'Status permintaan tidak mengizinkan aksi ini', { status });

/**
 * Mengambil permintaan sebagai PIC. Hanya bila belum ada PIC dan masih dalam tinjauan; PIC lain tidak ditimpa
 * (dua admin menekan "Ambil" bersamaan: satu menang, satunya menerima `already_assigned`).
 */
export async function claimRequest(db: Db, input: { id: string } & Actor) {
  return db.transaction(async (tx) => {
    const row = await lockRequest(tx, input.id);
    if (!row) throw notFound();
    if (!OPEN_FOR_REVIEW.includes(row.status)) throw wrongState(row.status);
    if (row.assignedTo) {
      throw new QuoteError('already_assigned', 'Permintaan ini sudah punya PIC', {
        mine: row.assignedTo === input.actorId,
      });
    }
    await tx
      .update(quoteRequests)
      .set({ assignedTo: input.actorId })
      .where(and(eq(quoteRequests.id, row.id), isNull(quoteRequests.assignedTo)));
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'quote_request.claimed',
      entity: 'quote_request',
      entityId: row.id,
      before: { assignedTo: null },
      after: { assignedTo: input.actorId },
    });
  });
}

/** Melepas PIC. Hanya PIC sendiri atau Owner yang boleh; permintaan tanpa PIC tidak bisa dilepas. */
export async function releaseRequest(db: Db, input: { id: string } & Actor) {
  return db.transaction(async (tx) => {
    const row = await lockRequest(tx, input.id);
    if (!row) throw notFound();
    if (!OPEN_FOR_REVIEW.includes(row.status)) throw wrongState(row.status);
    if (!row.assignedTo) throw new QuoteError('invalid_state', 'Permintaan ini belum punya PIC');
    if (row.assignedTo !== input.actorId && input.role !== 'owner') {
      throw new QuoteError('forbidden', 'Hanya PIC atau Owner yang dapat melepas PIC');
    }
    await tx.update(quoteRequests).set({ assignedTo: null }).where(eq(quoteRequests.id, row.id));
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'quote_request.released',
      entity: 'quote_request',
      entityId: row.id,
      before: { assignedTo: row.assignedTo },
      after: { assignedTo: null },
    });
  });
}

/**
 * Mulai menyusun proposal: Pending Review menjadi Menyusun proposal. Bila belum ada PIC, pelaku otomatis menjadi
 * PIC; bila sudah ada PIC lain, status tetap boleh berubah dan PIC tidak ditimpa.
 */
export async function startWork(db: Db, input: { id: string } & Actor) {
  return db.transaction(async (tx) => {
    const row = await lockRequest(tx, input.id);
    if (!row) throw notFound();
    if (row.status !== 'pending_review') throw wrongState(row.status);
    const assignedTo = row.assignedTo ?? input.actorId;
    await tx
      .update(quoteRequests)
      .set({ status: 'in_progress', assignedTo })
      .where(eq(quoteRequests.id, row.id));
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'quote_request.work_started',
      entity: 'quote_request',
      entityId: row.id,
      before: { status: row.status, assignedTo: row.assignedTo },
      after: { status: 'in_progress', assignedTo },
    });
    return { assignedTo };
  });
}

export const DECLINE_REASON_MIN = 3;
export const DECLINE_REASON_MAX = 500;

/** Menutup permintaan sebagai Tidak dilanjutkan. Alasan wajib; hanya dari Pending Review atau Menyusun proposal. */
export async function declineRequest(db: Db, input: { id: string; reason: string } & Actor) {
  const reason = input.reason.trim();
  if (reason.length < DECLINE_REASON_MIN || reason.length > DECLINE_REASON_MAX) {
    throw new QuoteError('reason_required', 'Alasan wajib diisi (3 sampai 500 karakter)');
  }
  return db.transaction(async (tx) => {
    const row = await lockRequest(tx, input.id);
    if (!row) throw notFound();
    if (!OPEN_FOR_REVIEW.includes(row.status)) throw wrongState(row.status);
    await tx.update(quoteRequests).set({ status: 'declined' }).where(eq(quoteRequests.id, row.id));
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'quote_request.declined',
      entity: 'quote_request',
      entityId: row.id,
      before: { status: row.status },
      // Alasan ditulis staf (bukan data pelanggan), jadi aman di log; tampil di riwayat dashboard.
      after: { status: 'declined', reason },
    });
  });
}
