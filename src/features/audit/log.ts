import { and, asc, count, desc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import type { getDb } from '../../server/db';
import {
  auditLogs,
  bookings,
  destinations,
  payments,
  quoteRequests,
  tripSchedules,
  trips,
  users,
} from '../../server/db/schema';
import { formatDateShort, formatRupiah } from '../../lib/format';

/**
 * Log Audit untuk dashboard (izin `audit.lihat` = Owner, diperiksa pemanggil). Hanya MEMBACA tabel `audit_logs`
 * (append-only, dijaga trigger database); satu-satunya tulisan adalah catatan "audit.exported" saat ekspor CSV.
 *
 * Tabel menyimpan `diff` {before, after} tanpa data pribadi pelanggan (aturan `writeAudit`). Halaman hanya
 * menampilkan apa yang tersimpan; nama pelanggan tidak pernah dicari untuk memperkaya baris.
 */
type Db = ReturnType<typeof getDb>;

export const PAGE_SIZE = 25;
export const EXPORT_MAX = 5000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

// ------------------------------------------------------------------------------------------------
// Label
// ------------------------------------------------------------------------------------------------

export const ACTION_LABEL: Record<string, string> = {
  'booking.created': 'Membuat reservasi',
  'booking.created_from_proposal': 'Membuat booking dari proposal',
  'booking.expired': 'Reservasi kedaluwarsa',
  'booking.balance_overdue': 'Pelunasan melewati jatuh tempo',
  'booking.balance_extended': 'Memperpanjang batas pelunasan',
  'booking.completed': 'Perjalanan selesai',
  'booking.created_manual': 'Membuat reservasi manual',
  'payment.recorded': 'Mencatat pembayaran manual',
  'booking.moved': 'Memindahkan jadwal reservasi',
  'booking.details_updated': 'Mengubah data pemesan atau peserta',
  'booking.email_resent': 'Mengirim ulang email ke pemesan',
  'booking.party_changed': 'Mengubah jumlah peserta',
  'contact.received': 'Menerima pesan dari formulir Kontak',
  'contact.replied': 'Menandai pesan sudah dibalas',
  'contact.reopened': 'Menandai pesan belum dibalas',
  'contact.deleted': 'Menghapus pesan Kontak',
  'legal.draft_saved': 'Menyimpan draf dokumen legal',
  'legal.draft_discarded': 'Membuang draf dokumen legal',
  'legal.published': 'Menerbitkan versi dokumen legal',
  'review.submitted': 'Pelanggan mengirim ulasan',
  'review.published': 'Menampilkan ulasan',
  'review.hidden': 'Menyembunyikan ulasan',
  'post.created': 'Menulis cerita Jurnal',
  'post.updated': 'Mengubah cerita Jurnal',
  'post.published': 'Menerbitkan cerita Jurnal',
  'post.scheduled': 'Menjadwalkan cerita Jurnal',
  'post.unpublished': 'Menarik cerita Jurnal ke draf',
  'post.archived': 'Mengarsipkan cerita Jurnal',
  'post.deleted': 'Menghapus cerita Jurnal',
  'waitlist.joined': 'Pelanggan mendaftar Beri tahu saya',
  'waitlist.removed': 'Menghapus pendaftar Beri tahu saya',
  'waitlist.unsubscribed': 'Pelanggan berhenti dari Beri tahu saya',
  'waitlist.exported': 'Mengekspor pendaftar Beri tahu saya',
  'media.uploaded': 'Mengunggah foto',
  'media.updated': 'Mengubah teks foto',
  'media.deleted': 'Menghapus foto',
  'trip.photo_added': 'Menambah foto paket',
  'trip.photo_cover': 'Menjadikan foto sampul paket',
  'trip.photo_moved': 'Mengubah urutan foto paket',
  'trip.photo_removed': 'Melepas foto dari paket',
  'booking.cancelled': 'Membatalkan reservasi',
  'booking.cancel_requested': 'Pelanggan mengajukan pembatalan',
  'booking.cancel_request_declined': 'Menolak pengajuan pembatalan',
  'refund.requested': 'Mengajukan refund',
  'refund.approved': 'Menyetujui refund',
  'refund.rejected': 'Menolak refund',
  'refund.processed': 'Menandai refund ditransfer',
  'booking.participants_saved': 'Mengisi daftar peserta',
  'payment.proof_submitted': 'Mengunggah bukti bayar',
  'payment.approved': 'Memverifikasi pembayaran',
  'payment.rejected': 'Menolak pembayaran',
  'quote_request.submitted': 'Menerima request',
  'quote_request.created_manual': 'Mencatat request manual',
  'quote_request.claimed': 'Mengambil request',
  'quote_request.released': 'Melepas request',
  'quote_request.work_started': 'Mulai menyusun proposal',
  'quote_request.declined': 'Menutup request',
  'quote_request.expired': 'Request kedaluwarsa',
  'quote_request.converted': 'Mengubah request jadi booking',
  'quote_request.reopened': 'Membuka lagi request',
  'quote_request.payment_link_resent': 'Mengirim ulang tautan bayar',
  'proposal.draft_saved': 'Menyimpan draf proposal',
  'proposal.sent': 'Mengirim proposal',
  'proposal.approved': 'Proposal disetujui pelanggan',
  'proposal.revision_requested': 'Pelanggan meminta revisi',
  'destination.created': 'Menambah destinasi',
  'destination.updated': 'Mengubah destinasi',
  'destination.deleted': 'Menghapus destinasi',
  'trip.created': 'Menambah paket',
  'trip.updated': 'Mengubah paket',
  'trip.deleted': 'Menghapus paket',
  'schedule.created': 'Menambah jadwal',
  'schedule.updated': 'Mengubah jadwal',
  'schedule.terbitkan': 'Menerbitkan jadwal',
  'schedule.tutup': 'Menutup jadwal',
  'schedule.buka': 'Membuka jadwal lagi',
  'schedule.cancelled': 'Membatalkan jadwal',
  'settings.updated': 'Mengubah pengaturan',
  'policy.published': 'Menerbitkan kebijakan batal baru',
  'user.2fa_reset': 'Mengatur ulang 2FA',
  'user.invited': 'Mengundang pengguna',
  'user.invite_resent': 'Mengirim ulang undangan',
  'user.invite_cancelled': 'Membatalkan undangan',
  'user.invite_accepted': 'Menerima undangan',
  'user.deactivated': 'Menonaktifkan pengguna',
  'user.reactivated': 'Mengaktifkan pengguna',
  'user.role_changed': 'Mengubah peran pengguna',
  'page.published': 'Menerbitkan isi halaman',
  'page.reset': 'Mengembalikan halaman ke isi bawaan',
  'documentation.created': 'Menambah dokumentasi',
  'documentation.updated': 'Mengubah dokumentasi',
  'documentation.status_changed': 'Mengubah status dokumentasi',
  'documentation.deleted': 'Menghapus dokumentasi',
  'user.password_reset': 'Mengatur ulang kata sandi',
  'user.password_link_issued': 'Membuat tautan atur ulang sandi',
  'access_request.approved': 'Menyetujui permintaan akses',
  'access_request.rejected': 'Menolak permintaan akses',

  'audit.exported': 'Mengekspor log audit',
  'report.exported': 'Mengekspor laporan',
  'expense.created': 'Mencatat biaya',
  'expense.voided': 'Membatalkan catatan biaya',
};

export const ENTITY_LABEL: Record<string, string> = {
  booking: 'Reservasi',
  payment: 'Pembayaran',
  refund: 'Refund',
  quote_request: 'Request Private Trip',
  contact_message: 'Pesan Kontak',
  post: 'Cerita Jurnal',
  testimonial: 'Ulasan',
  legal_document: 'Dokumen Legal',
  destination: 'Destinasi',
  trip: 'Paket Trip',
  media: 'Foto',
  schedule: 'Jadwal',
  settings: 'Pengaturan',
  cancellation_policy: 'Kebijakan batal',
  user: 'Pengguna',
  access_request: 'Permintaan akses',
  documentation: 'Dokumentasi',
  page: 'Halaman',
  audit: 'Log audit',
  report: 'Laporan',
  expense: 'Biaya',
};

/** Kode yang tidak dikenal ditampilkan apa adanya (halaman ini hanya untuk Owner dan Astro meng-escape teksnya). */
export const actionLabel = (action: string) => ACTION_LABEL[action] ?? action;
export const entityLabel = (entity: string) => ENTITY_LABEL[entity] ?? entity;

const KEY_LABEL: Record<string, string> = {
  status: 'Status',
  role: 'Peran',
  bookingStatus: 'Status booking',
  code: 'Kode',
  bookingCode: 'Kode booking',
  requestCode: 'Kode request',
  amount: 'Jumlah',
  tanggal: 'Tanggal',
  kategori: 'Kategori',
  nominal: 'Nominal',
  cakupan: 'Untuk',
  format: 'Format',
  periode: 'Periode',
  termasukPpn: 'Termasuk PPN',
  ppn: 'Tarif PPN',
  pphFinal: 'Tarif PPh final',
  total: 'Total',
  dp: 'DP',
  dpPercent: 'Persen DP',
  priceTotal: 'Total harga',
  basePrice: 'Harga per orang',
  price: 'Harga',
  priceOverride: 'Harga khusus',
  capacity: 'Kuota',
  seatsTaken: 'Kursi terisi',
  reason: 'Alasan',
  assignedTo: 'PIC',
  version: 'Versi',
  title: 'Nama',
  name: 'Nama',
  slug: 'Slug',
  releasedSeats: 'Kursi dilepas',
  participants: 'Peserta',
};
const MONEY_KEYS = new Set([
  'amount',
  'total',
  'dp',
  'priceTotal',
  'basePrice',
  'price',
  'priceOverride',
]);

// ------------------------------------------------------------------------------------------------
// Ringkasan dan diff
// ------------------------------------------------------------------------------------------------

const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function cut(s: string, n: number) {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

export function formatValue(key: string, v: unknown): string {
  if (v === null || v === undefined) return 'kosong';
  if (typeof v === 'boolean') return v ? 'ya' : 'tidak';
  if (typeof v === 'number') return MONEY_KEYS.has(key) ? formatRupiah(v) : String(v);
  if (key === 'role' && (v === 'owner' || v === 'admin_ops'))
    return v === 'owner' ? 'Owner' : 'Admin Operasional';
  if (typeof v === 'string') return cut(v === '' ? 'kosong' : v, 80);
  return cut(JSON.stringify(v), 120);
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

interface KeyChange {
  key: string;
  before: unknown;
  after: unknown;
  kind: 'same' | 'changed' | 'added' | 'removed';
}

/** Membandingkan satu tingkat kunci. Nilai bukan objek dianggap satu kunci bernama "nilai". */
function compare(before: unknown, after: unknown): KeyChange[] {
  const b = isPlain(before) ? before : before === undefined ? {} : { nilai: before };
  const a = isPlain(after) ? after : after === undefined ? {} : { nilai: after };
  const keys = [...Object.keys(a), ...Object.keys(b).filter((k) => !(k in a))];
  return keys.map((key): KeyChange => {
    const inB = key in b;
    const inA = key in a;
    if (inB && inA)
      return {
        key,
        before: b[key],
        after: a[key],
        kind: same(b[key], a[key]) ? 'same' : 'changed',
      };
    return inA
      ? { key, before: undefined, after: a[key], kind: 'added' }
      : { key, before: b[key], after: undefined, kind: 'removed' };
  });
}

/** Satu kalimat pendek untuk kolom "Ringkasan perubahan". */
export function auditSummary(before: unknown, after: unknown): string {
  const ch = compare(before, after);
  const label = (k: string) => KEY_LABEL[k] ?? k;
  if (before === undefined && after !== undefined) {
    const head = ch
      .slice(0, 2)
      .map((c) => `${label(c.key)}: ${formatValue(c.key, c.after)}`)
      .join(', ');
    return head ? `Dibuat (${head})` : 'Dibuat';
  }
  if (after === undefined && before !== undefined) {
    const name = ch.find((c) => c.key === 'title' || c.key === 'name');
    return name ? `Dihapus (${formatValue(name.key, name.before)})` : 'Dihapus';
  }
  // Kunci yang berubah ditulis "lama → baru"; kunci yang baru muncul (mis. alasan) ditulis nilainya saja.
  const shownAll = ch
    .filter((c) => c.kind === 'changed' || c.kind === 'added' || c.kind === 'removed')
    .map((c) => {
      if (c.kind === 'changed')
        return `${label(c.key)}: ${formatValue(c.key, c.before)} → ${formatValue(c.key, c.after)}`;
      if (c.kind === 'added') return `${label(c.key)}: ${formatValue(c.key, c.after)}`;
      return `${label(c.key)}: dihapus`;
    });
  if (shownAll.length === 0) return 'Tanpa perubahan nilai';
  const shown = shownAll.slice(0, 3);
  const rest = shownAll.length - shown.length;
  return rest > 0 ? `${shown.join('; ')} (+${rest} lainnya)` : shown.join('; ');
}

export interface DiffLine {
  kind: 'ctx' | 'del' | 'add';
  text: string;
}
const MAX_DIFF_LINES = 80;

/** Baris "sebelum dan sesudah" ala diff: "-" lama, "+" baru, spasi tidak berubah. */
export function auditDiffLines(before: unknown, after: unknown): DiffLine[] {
  const out: DiffLine[] = [];
  for (const c of compare(before, after)) {
    if (c.kind === 'same')
      out.push({ kind: 'ctx', text: `${c.key}: ${formatValue(c.key, c.after)}` });
    if (c.kind === 'changed' || c.kind === 'removed')
      out.push({ kind: 'del', text: `${c.key}: ${formatValue(c.key, c.before)}` });
    if (c.kind === 'changed' || c.kind === 'added')
      out.push({ kind: 'add', text: `${c.key}: ${formatValue(c.key, c.after)}` });
  }
  return out.slice(0, MAX_DIFF_LINES);
}

// ------------------------------------------------------------------------------------------------
// Filter
// ------------------------------------------------------------------------------------------------

export interface AuditFilter {
  /** '' semua; 'sistem' = tanpa aktor (pelanggan atau proses otomatis); selain itu id pengguna. */
  actor: string;
  action: string;
  entity: string;
  /** Tanggal kalender WIB (YYYY-MM-DD) atau ''. */
  from: string;
  to: string;
  page: number;
}

const isRealDate = (s: string) => {
  const m = DATE.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
};

export function parseAuditFilter(params: URLSearchParams): AuditFilter {
  const get = (k: string) => (params.get(k) ?? '').trim();
  const actorRaw = get('aktor');
  const actor = actorRaw === 'sistem' || UUID.test(actorRaw) ? actorRaw : '';
  const actionRaw = get('aksi');
  const entityRaw = get('entitas');
  let from = isRealDate(get('dari')) ? get('dari') : '';
  let to = isRealDate(get('sampai')) ? get('sampai') : '';
  if (from && to && from > to) [from, to] = [to, from];
  const pageRaw = Number.parseInt(get('hal'), 10);
  return {
    actor,
    action: /^[a-z0-9_.]{1,60}$/.test(actionRaw) ? actionRaw : '',
    entity: /^[a-z_]{1,30}$/.test(entityRaw) ? entityRaw : '',
    from,
    to,
    page: Number.isFinite(pageRaw) ? Math.min(Math.max(pageRaw, 1), 100_000) : 1,
  };
}

export const hasAuditFilter = (f: AuditFilter) =>
  !!(f.actor || f.action || f.entity || f.from || f.to);

function whereOf(f: AuditFilter): SQL | undefined {
  const c: SQL[] = [];
  if (f.actor === 'sistem') c.push(isNull(auditLogs.actorId));
  else if (f.actor) c.push(eq(auditLogs.actorId, f.actor));
  if (f.action) c.push(eq(auditLogs.action, f.action));
  if (f.entity) c.push(eq(auditLogs.entity, f.entity));
  // Rentang tanggal dibaca sebagai hari kalender WIB: dari 00.00 WIB hari awal sampai sebelum 00.00 WIB hari sesudah akhir.
  if (f.from)
    c.push(sql`${auditLogs.createdAt} >= (${f.from}::date)::timestamp AT TIME ZONE 'Asia/Jakarta'`);
  if (f.to)
    c.push(
      sql`${auditLogs.createdAt} < ((${f.to}::date + 1)::timestamp AT TIME ZONE 'Asia/Jakarta')`,
    );
  return c.length ? and(...c) : undefined;
}

// ------------------------------------------------------------------------------------------------
// Daftar
// ------------------------------------------------------------------------------------------------

export interface EntityRef {
  title: string | null;
  sub: string | null;
}

export interface AuditRow {
  id: string;
  at: Date;
  actorId: string | null;
  actorName: string | null;
  actorRole: 'owner' | 'admin_ops' | null;
  action: string;
  entity: string;
  entityId: string | null;
  ip: string | null;
  summary: string;
  before: unknown;
  after: unknown;
  ref: EntityRef;
}

export interface AuditFacets {
  actors: { id: string; name: string; role: 'owner' | 'admin_ops' }[];
  actions: string[];
  entities: string[];
}

async function selectRows(db: Db, f: AuditFilter, limit: number, offset: number) {
  const rows = await db
    .select({
      id: auditLogs.id,
      at: auditLogs.createdAt,
      actorId: auditLogs.actorId,
      actorName: users.name,
      actorRole: users.role,
      action: auditLogs.action,
      entity: auditLogs.entity,
      entityId: auditLogs.entityId,
      ip: auditLogs.ip,
      diff: auditLogs.diff,
    })
    .from(auditLogs)
    .leftJoin(users, eq(users.id, auditLogs.actorId))
    .where(whereOf(f))
    .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
    .limit(limit)
    .offset(offset);
  const refs = await resolveRefs(db, rows);
  return rows.map((r): AuditRow => ({
    id: r.id,
    at: r.at,
    actorId: r.actorId,
    actorName: r.actorName,
    actorRole: r.actorRole,
    action: r.action,
    entity: r.entity,
    entityId: r.entityId,
    ip: r.ip,
    summary: auditSummary(r.diff?.before, r.diff?.after),
    before: r.diff?.before,
    after: r.diff?.after,
    ref: refs.get(`${r.entity}:${r.entityId}`) ?? { title: null, sub: null },
  }));
}

export async function listAudit(db: Db, f: AuditFilter) {
  const [totalRow] = await db.select({ n: count() }).from(auditLogs).where(whereOf(f));
  const total = totalRow?.n ?? 0;
  const lastPage = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(f.page, lastPage);
  const items = await selectRows(db, f, PAGE_SIZE, (page - 1) * PAGE_SIZE);
  return { items, total, page, lastPage, pageSize: PAGE_SIZE };
}

/** Baris untuk ekspor: seluruh hasil filter, dibatasi `EXPORT_MAX` (terbaru dulu). */
export async function listAuditForExport(db: Db, f: AuditFilter) {
  const rows = await selectRows(db, f, EXPORT_MAX + 1, 0);
  return { items: rows.slice(0, EXPORT_MAX), truncated: rows.length > EXPORT_MAX };
}

export async function auditFacets(db: Db): Promise<AuditFacets> {
  const [actors, actions, entities] = await Promise.all([
    db
      .selectDistinct({ id: users.id, name: users.name, role: users.role })
      .from(auditLogs)
      .innerJoin(users, eq(users.id, auditLogs.actorId))
      .orderBy(asc(users.name)),
    db.selectDistinct({ v: auditLogs.action }).from(auditLogs).orderBy(asc(auditLogs.action)),
    db.selectDistinct({ v: auditLogs.entity }).from(auditLogs).orderBy(asc(auditLogs.entity)),
  ]);
  return { actors, actions: actions.map((a) => a.v), entities: entities.map((e) => e.v) };
}

// ------------------------------------------------------------------------------------------------
// Nama entitas (satu query per jenis untuk seluruh halaman)
// ------------------------------------------------------------------------------------------------

async function resolveRefs(db: Db, rows: { entity: string; entityId: string | null }[]) {
  const ids = (entity: string) => [
    ...new Set(
      rows
        .filter((r) => r.entity === entity && r.entityId && UUID.test(r.entityId))
        .map((r) => r.entityId!),
    ),
  ];
  const out = new Map<string, EntityRef>();
  const put = (entity: string, id: string, title: string | null, sub: string | null = null) =>
    out.set(`${entity}:${id}`, { title, sub });

  const b = ids('booking');
  const q = ids('quote_request');
  const t = ids('trip');
  const d = ids('destination');
  const s = ids('schedule');
  const p = ids('payment');
  const u = ids('user');

  await Promise.all([
    b.length
      ? db
          .select({ id: bookings.id, code: bookings.code })
          .from(bookings)
          .where(inArray(bookings.id, b))
          .then((r) => r.forEach((x) => put('booking', x.id, x.code)))
      : null,
    q.length
      ? db
          .select({ id: quoteRequests.id, code: quoteRequests.code })
          .from(quoteRequests)
          .where(inArray(quoteRequests.id, q))
          .then((r) => r.forEach((x) => put('quote_request', x.id, x.code)))
      : null,
    t.length
      ? db
          .select({ id: trips.id, title: trips.title })
          .from(trips)
          .where(inArray(trips.id, t))
          .then((r) => r.forEach((x) => put('trip', x.id, x.title)))
      : null,
    d.length
      ? db
          .select({ id: destinations.id, name: destinations.name })
          .from(destinations)
          .where(inArray(destinations.id, d))
          .then((r) => r.forEach((x) => put('destination', x.id, x.name)))
      : null,
    s.length
      ? db
          .select({ id: tripSchedules.id, date: tripSchedules.departureDate, title: trips.title })
          .from(tripSchedules)
          .innerJoin(trips, eq(trips.id, tripSchedules.tripId))
          .where(inArray(tripSchedules.id, s))
          .then((r) => r.forEach((x) => put('schedule', x.id, formatDateShort(x.date), x.title)))
      : null,
    p.length
      ? db
          .select({ id: payments.id, code: bookings.code })
          .from(payments)
          .innerJoin(bookings, eq(bookings.id, payments.bookingId))
          .where(inArray(payments.id, p))
          .then((r) => r.forEach((x) => put('payment', x.id, x.code, 'Pembayaran')))
      : null,
    u.length
      ? db
          .select({ id: users.id, name: users.name })
          .from(users)
          .where(inArray(users.id, u))
          .then((r) => r.forEach((x) => put('user', x.id, x.name)))
      : null,
  ]);
  return out;
}

// ------------------------------------------------------------------------------------------------
// CSV
// ------------------------------------------------------------------------------------------------

/**
 * Sel yang diawali = + - @ (atau tab/CR) dianggap rumus oleh Excel dan Sheets; diberi awalan petik agar tampil sebagai
 * teks. Nilai yang memuat koma, petik, atau baris baru dibungkus dan petiknya digandakan (RFC 4180).
 */
export function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** Waktu WIB "2026-11-23 08:47" untuk berkas ekspor. */
export function wibStamp(d: Date): string {
  const s = new Date(d.getTime() + 7 * 3_600_000);
  return s.toISOString().slice(0, 16).replace('T', ' ');
}

const ROLE_TEXT = { owner: 'Owner', admin_ops: 'Admin Operasional' } as const;

export function auditCsv(rows: AuditRow[]): string {
  const head = [
    'Waktu (WIB)',
    'Aktor',
    'Peran',
    'Aksi',
    'Kode aksi',
    'Entitas',
    'Nama entitas',
    'ID entitas',
    'Ringkasan',
    'IP',
  ];
  const lines = [head.map(csvCell).join(',')];
  for (const r of rows) {
    lines.push(
      [
        wibStamp(r.at),
        r.actorName ?? 'Sistem atau pelanggan',
        r.actorRole ? ROLE_TEXT[r.actorRole] : '',
        actionLabel(r.action),
        r.action,
        entityLabel(r.entity),
        [r.ref.title, r.ref.sub].filter(Boolean).join(' · '),
        r.entityId ?? '',
        r.summary,
        r.ip ?? '',
      ]
        .map(csvCell)
        .join(','),
    );
  }
  // BOM agar Excel membaca UTF-8 dengan benar.
  return `﻿${lines.join('\r\n')}\r\n`;
}

/** Perubahan konten terbaru (panel Riwayat di halaman Halaman). Hanya untuk pemegang izin `audit.lihat`. */
export async function recentContentChanges(db: Db, limit = 3) {
  return db
    .select({
      id: auditLogs.id,
      at: auditLogs.createdAt,
      actorName: users.name,
      action: auditLogs.action,
      entity: auditLogs.entity,
    })
    .from(auditLogs)
    .leftJoin(users, eq(users.id, auditLogs.actorId))
    .where(
      inArray(auditLogs.entity, [
        'page',
        'post',
        'media',
        'documentation',
        'legal_document',
        'testimonial',
      ]),
    )
    .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
    .limit(limit);
}
