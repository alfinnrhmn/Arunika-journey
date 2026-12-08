import { and, asc, count, desc, eq, isNull, sql } from 'drizzle-orm';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import type { Executor } from '../../server/db/codes';
import { documentationItems, media, tripSchedules, trips } from '../../server/db/schema';
import { siteMediaIds } from '../media';
import { monthLabel } from '../reviews';

/**
 * Dokumentasi trip untuk halaman /dokumentasi (izin `konten.kelola`, diperiksa pemanggil). Satu butir = satu foto
 * dari Pustaka Media yang dikaitkan ke paket trip (dan, bila diisi, jadwalnya untuk bulan keberangkatan) dengan
 * keterangan singkat. Semua perubahan satu transaksi + audit (id, status, dan kunci bidang; bukan isi keterangan).
 *
 * Aturan:
 *  - Foto harus foto situs yang masih ada (bukan bukti bayar); paket belum dihapus; jadwal, bila diisi, milik paket itu.
 *  - Status: Draf (`pending`), Tampil (`approved`), Disembunyikan (`rejected`). Hanya yang Tampil muncul di situs,
 *    dan hanya bila paketnya terbit serta punya destinasi (butir dikelompokkan menurut destinasi paket).
 *  - Hapus = hapus lunak (`deleted_at`); foto yang dipakai butir (belum dihapus) tidak bisa dihapus dari Pustaka Media.
 *  - Hanya foto. Video belum didukung Pustaka Media.
 */
type Db = ReturnType<typeof getDb>;

export type DocErrorCode = 'invalid_input' | 'not_found' | 'invalid_state';

export class DocError extends Error {
  readonly code: DocErrorCode;
  readonly detail: Record<string, unknown>;
  constructor(code: DocErrorCode, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = 'DocError';
    this.code = code;
    this.detail = detail;
  }
}
export const isDocError = (e: unknown): e is DocError => e instanceof DocError;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const CAPTION_MIN = 3;
export const CAPTION_MAX = 120;

export type DocStatus = (typeof documentationItems.$inferSelect)['status'];
export const DOC_STATUS_LABEL: Record<DocStatus, string> = {
  pending: 'Draf',
  approved: 'Tampil',
  rejected: 'Disembunyikan',
};
export const DOC_TABS = ['semua', 'tampil', 'draf', 'disembunyikan'] as const;
export type DocTab = (typeof DOC_TABS)[number];
export const DOC_TAB_LABEL: Record<DocTab, string> = {
  semua: 'Semua',
  tampil: 'Tampil',
  draf: 'Draf',
  disembunyikan: 'Disembunyikan',
};
const TAB_STATUS: Record<Exclude<DocTab, 'semua'>, DocStatus> = {
  tampil: 'approved',
  draf: 'pending',
  disembunyikan: 'rejected',
};
export const parseDocTab = (v: string | null | undefined): DocTab =>
  (DOC_TABS as readonly string[]).includes(v ?? '') ? (v as DocTab) : 'semua';

export type DocInput = {
  tripId: string;
  scheduleId: string | null;
  mediaId: string;
  caption: string;
  status: 'pending' | 'approved';
};

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max + 1) : '');

/** Form: paket, jadwal (opsional), foto, keterangan, dan status (`tampil` atau `draf`). */
export function parseDocForm(
  raw: Record<string, unknown>,
): { ok: true; value: DocInput } | { ok: false; issues: Record<string, string> } {
  const issues: Record<string, string> = {};
  const id = (k: string, label: string, optional = false) => {
    const v = str(raw[k], 40).toLowerCase();
    if (!v && optional) return null;
    if (!UUID.test(v)) {
      issues[k] = `Pilih ${label} dari daftar`;
      return '';
    }
    return v;
  };
  const tripId = id('paket', 'paket');
  const scheduleId = id('jadwal', 'jadwal', true);
  const mediaId = id('foto', 'foto');
  const caption = str(raw.keterangan, CAPTION_MAX).replace(/\s+/g, ' ');
  if (caption.length < CAPTION_MIN) issues.keterangan = `Keterangan minimal ${CAPTION_MIN} huruf`;
  else if (caption.length > CAPTION_MAX)
    issues.keterangan = `Keterangan maksimal ${CAPTION_MAX} karakter`;
  if (Object.keys(issues).length > 0) return { ok: false, issues };
  return {
    ok: true,
    value: {
      tripId: tripId!,
      scheduleId,
      mediaId: mediaId!,
      caption,
      status: raw.status === 'tampil' ? 'approved' : 'pending',
    },
  };
}

const snapshot = (d: typeof documentationItems.$inferSelect) => ({
  status: d.status,
  tripId: d.tripId,
  scheduleId: d.scheduleId,
  mediaId: d.mediaId,
});

async function requireRefs(tx: Executor, input: DocInput) {
  const issues: Record<string, string> = {};
  const [trip] = await tx
    .select({ id: trips.id })
    .from(trips)
    .where(and(eq(trips.id, input.tripId), isNull(trips.deletedAt)));
  if (!trip) issues.paket = 'Paket tidak ditemukan; pilih lagi';
  else if (input.scheduleId) {
    const [s] = await tx
      .select({ id: tripSchedules.id })
      .from(tripSchedules)
      .where(and(eq(tripSchedules.id, input.scheduleId), eq(tripSchedules.tripId, input.tripId)));
    if (!s) issues.jadwal = 'Jadwal itu bukan milik paket yang dipilih';
  }
  const ok = await siteMediaIds(tx, [input.mediaId]);
  if (!ok.has(input.mediaId)) issues.foto = 'Foto tidak ditemukan di Pustaka Media; pilih lagi';
  if (Object.keys(issues).length > 0)
    throw new DocError('invalid_input', 'Isian belum benar', { issues });
}

export async function createDocItem(db: Db, input: DocInput & { actorId: string }) {
  return db.transaction(async (tx) => {
    await requireRefs(tx, input);
    const [row] = await tx
      .insert(documentationItems)
      .values({
        tripId: input.tripId,
        scheduleId: input.scheduleId,
        mediaId: input.mediaId,
        caption: input.caption,
        status: input.status,
      })
      .returning();
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'documentation.created',
      entity: 'documentation',
      entityId: row!.id,
      after: snapshot(row!),
    });
    return row!;
  });
}

async function lockItem(tx: Executor, id: string) {
  if (!UUID.test(id)) throw new DocError('not_found', 'Dokumentasi tidak ditemukan');
  const [row] = await tx
    .select()
    .from(documentationItems)
    .where(and(eq(documentationItems.id, id), isNull(documentationItems.deletedAt)))
    .for('update');
  if (!row) throw new DocError('not_found', 'Dokumentasi tidak ditemukan');
  return row;
}

export async function updateDocItem(db: Db, input: DocInput & { id: string; actorId: string }) {
  return db.transaction(async (tx) => {
    const before = await lockItem(tx, input.id);
    await requireRefs(tx, input);
    const [after] = await tx
      .update(documentationItems)
      .set({
        tripId: input.tripId,
        scheduleId: input.scheduleId,
        mediaId: input.mediaId,
        caption: input.caption,
        status: input.status,
      })
      .where(eq(documentationItems.id, input.id))
      .returning();
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'documentation.updated',
      entity: 'documentation',
      entityId: input.id,
      before: snapshot(before),
      after: snapshot(after!),
    });
    return after!;
  });
}

/** Tampilkan, sembunyikan, atau jadikan draf; status yang sama ditolak (`invalid_state`, halaman sudah usang). */
export async function setDocStatus(db: Db, input: { id: string; actorId: string; to: DocStatus }) {
  return db.transaction(async (tx) => {
    const row = await lockItem(tx, input.id);
    if (row.status === input.to)
      throw new DocError('invalid_state', 'Status dokumentasi sudah berubah');
    await tx
      .update(documentationItems)
      .set({ status: input.to })
      .where(eq(documentationItems.id, row.id));
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'documentation.status_changed',
      entity: 'documentation',
      entityId: row.id,
      before: { status: row.status },
      after: { status: input.to },
    });
  });
}

export async function deleteDocItem(db: Db, input: { id: string; actorId: string }) {
  return db.transaction(async (tx) => {
    const row = await lockItem(tx, input.id);
    await tx
      .update(documentationItems)
      .set({ deletedAt: new Date() })
      .where(eq(documentationItems.id, row.id));
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'documentation.deleted',
      entity: 'documentation',
      entityId: row.id,
      before: snapshot(row),
    });
  });
}

// ------------------------------------------------------------------------------------------------
// Baca (dashboard)
// ------------------------------------------------------------------------------------------------

export interface DocRow {
  id: string;
  caption: string;
  status: DocStatus;
  tripId: string | null;
  tripTitle: string | null;
  tripType: 'open' | 'private' | null;
  departureDate: string | null;
  mediaKey: string;
  thumbKey: string | null;
  updatedAt: Date;
}

export async function listDocItems(db: Executor, filters: { tab?: DocTab } = {}) {
  const tab = filters.tab ?? 'semua';
  const base = isNull(documentationItems.deletedAt);
  const rows = await db
    .select({
      id: documentationItems.id,
      caption: documentationItems.caption,
      status: documentationItems.status,
      tripId: documentationItems.tripId,
      tripTitle: trips.title,
      tripType: trips.type,
      departureDate: tripSchedules.departureDate,
      mediaKey: media.storageKey,
      variants: media.variants,
      updatedAt: documentationItems.updatedAt,
    })
    .from(documentationItems)
    .innerJoin(media, eq(media.id, documentationItems.mediaId))
    .leftJoin(trips, eq(trips.id, documentationItems.tripId))
    .leftJoin(tripSchedules, eq(tripSchedules.id, documentationItems.scheduleId))
    .where(and(base, tab === 'semua' ? undefined : eq(documentationItems.status, TAB_STATUS[tab])))
    .orderBy(desc(documentationItems.updatedAt), desc(documentationItems.id))
    .limit(300);
  const [agg] = await db
    .select({
      semua: count(),
      tampil: sql<number>`count(*) filter (where ${documentationItems.status} = 'approved')`,
      draf: sql<number>`count(*) filter (where ${documentationItems.status} = 'pending')`,
      disembunyikan: sql<number>`count(*) filter (where ${documentationItems.status} = 'rejected')`,
    })
    .from(documentationItems)
    .where(base);
  const n = (v: unknown) => Number(v ?? 0);
  return {
    items: rows.map(({ variants, ...r }) => ({
      ...r,
      caption: r.caption ?? '',
      thumbKey: variants?.thumb?.key ?? null,
    })) as DocRow[],
    counts: {
      semua: n(agg?.semua),
      tampil: n(agg?.tampil),
      draf: n(agg?.draf),
      disembunyikan: n(agg?.disembunyikan),
    } as Record<DocTab, number>,
  };
}

export async function getDocItem(db: Executor, id: string) {
  if (!UUID.test(id)) return null;
  const [row] = await db
    .select()
    .from(documentationItems)
    .where(and(eq(documentationItems.id, id), isNull(documentationItems.deletedAt)));
  return row ?? null;
}

export interface DocTripChoice {
  id: string;
  title: string;
  type: 'open' | 'private';
  /** Paket tanpa destinasi tidak tampil di halaman Dokumentasi (butir dikelompokkan menurut destinasi). */
  hasDestination: boolean;
  schedules: { id: string; label: string }[];
}

/** Paket (belum dihapus) beserta jadwalnya, untuk kolom pilihan di form. */
export async function docTripChoices(db: Executor): Promise<DocTripChoice[]> {
  const t = await db
    .select({
      id: trips.id,
      title: trips.title,
      type: trips.type,
      destinationId: trips.destinationId,
    })
    .from(trips)
    .where(isNull(trips.deletedAt))
    .orderBy(asc(trips.title))
    .limit(300);
  const s = await db
    .select({
      id: tripSchedules.id,
      tripId: tripSchedules.tripId,
      departure: tripSchedules.departureDate,
    })
    .from(tripSchedules)
    .orderBy(desc(tripSchedules.departureDate))
    .limit(1500);
  const by = new Map<string, { id: string; label: string }[]>();
  for (const r of s) {
    const list = by.get(r.tripId) ?? [];
    list.push({ id: r.id, label: `${r.departure} (${monthLabel(r.departure)})` });
    by.set(r.tripId, list);
  }
  return t.map((x) => ({
    id: x.id,
    title: x.title,
    type: x.type,
    hasDestination: x.destinationId !== null,
    schedules: by.get(x.id) ?? [],
  }));
}
