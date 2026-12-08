import { and, asc, count, desc, eq, ilike, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import type { Executor } from '../../server/db/codes';
import { destinations, media, trips } from '../../server/db/schema';
import { siteMediaIds } from '../media';

/**
 * Pengelolaan Destinasi untuk dashboard (izin `paket.konten`, diperiksa pemanggil). Destinasi dipakai paket trip,
 * halaman Destinasi publik, dan Dokumentasi. Semua perubahan satu transaksi + audit.
 *
 * Aturan:
 *  - `slug` unik di seluruh tabel (termasuk yang sudah dihapus lunak); dibuat dari nama bila dikosongkan.
 *  - Terbit butuh nama, slug, wilayah, dan ringkasan terisi (halaman publik menampilkannya); draf longgar.
 *  - Hapus = hapus lunak (`deleted_at`), ditolak selama masih ada paket (belum dihapus) yang memakai destinasi ini.
 *  - Foto utama (`hero_media_id`) dipilih dari Pustaka Media (foto situs yang belum dihapus). Situs memakainya untuk
 *    panorama destinasi di Dokumentasi dan sebagai foto cadangan paket yang belum punya galeri. SEO destinasi belum ada.
 */
type Db = ReturnType<typeof getDb>;

export type DestinationErrorCode = 'invalid_input' | 'not_found' | 'slug_taken' | 'in_use';

export class DestinationError extends Error {
  readonly code: DestinationErrorCode;
  readonly detail: Record<string, unknown>;
  constructor(code: DestinationErrorCode, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = 'DestinationError';
    this.code = code;
    this.detail = detail;
  }
}
export const isDestinationError = (e: unknown): e is DestinationError =>
  e instanceof DestinationError;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const LIMITS = {
  name: 80,
  slug: 60,
  region: 80,
  summary: 200,
  highlights: 6,
  highlight: 60,
};
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export type DestinationInput = {
  name: string;
  slug: string;
  region: string | null;
  summary: string | null;
  highlights: string[];
  status: 'draft' | 'published';
  /** Foto utama dari Pustaka Media; `null` mengosongkan, `undefined` (form tanpa kolom foto) mempertahankan. */
  heroMediaId?: string | null;
};

/** "Labuan Bajo" -> "labuan-bajo"; aksen dihapus, selain huruf dan angka menjadi tanda hubung. */
export function slugify(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, LIMITS.slug)
    .replace(/-+$/g, '');
}

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max + 1) : '');

/**
 * Form berisi nama, slug, wilayah, ringkasan, highlight (satu per baris), foto (id media atau kosong), dan status
 * (`terbit` atau `draf`). Keberadaan foto di Pustaka Media diperiksa saat menyimpan.
 */
export function parseDestinationForm(
  raw: Record<string, unknown>,
): { ok: true; value: DestinationInput } | { ok: false; issues: Record<string, string> } {
  const issues: Record<string, string> = {};
  const name = str(raw.nama, LIMITS.name);
  if (name.length < 2) issues.nama = 'Nama destinasi minimal 2 huruf';
  else if (name.length > LIMITS.name) issues.nama = `Nama maksimal ${LIMITS.name} karakter`;

  let slug = str(raw.slug, LIMITS.slug).toLowerCase();
  if (!slug && !issues.nama) slug = slugify(name);
  if (!slug) issues.slug ??= 'Slug tidak bisa dibuat dari nama ini; isi manual';
  else if (slug.length > LIMITS.slug || !SLUG.test(slug)) {
    issues.slug = 'Slug hanya huruf kecil, angka, dan tanda hubung (mis. labuan-bajo)';
  }

  const region = str(raw.wilayah, LIMITS.region);
  if (region.length > LIMITS.region) issues.wilayah = `Wilayah maksimal ${LIMITS.region} karakter`;
  const summary = str(raw.ringkasan, LIMITS.summary);
  if (summary.length > LIMITS.summary) {
    issues.ringkasan = `Ringkasan maksimal ${LIMITS.summary} karakter`;
  }

  const lines = (typeof raw.highlight === 'string' ? raw.highlight : '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const highlights = [...new Set(lines)];
  if (highlights.length > LIMITS.highlights) {
    issues.highlight = `Maksimal ${LIMITS.highlights} highlight`;
  } else if (highlights.some((h) => h.length > LIMITS.highlight)) {
    issues.highlight = `Tiap highlight maksimal ${LIMITS.highlight} karakter`;
  }

  let heroMediaId: string | null | undefined;
  if (typeof raw.foto === 'string') {
    const v = raw.foto.trim();
    if (!v) heroMediaId = null;
    else if (UUID.test(v)) heroMediaId = v.toLowerCase();
    else issues.foto = 'Pilih foto dari daftar';
  }

  const status = raw.status === 'terbit' ? 'published' : 'draft';
  if (status === 'published') {
    if (!region) issues.wilayah ??= 'Wilayah wajib diisi untuk menerbitkan';
    if (!summary) issues.ringkasan ??= 'Ringkasan wajib diisi untuk menerbitkan';
  }
  if (Object.keys(issues).length > 0) return { ok: false, issues };
  return {
    ok: true,
    value: {
      name,
      slug,
      region: region || null,
      summary: summary || null,
      highlights,
      status,
      ...(heroMediaId !== undefined && { heroMediaId }),
    },
  };
}

const snapshot = (d: typeof destinations.$inferSelect) => ({
  name: d.name,
  slug: d.slug,
  region: d.region,
  status: d.status,
  highlights: d.highlights.length,
  heroMediaId: d.heroMediaId,
});

/** Foto utama harus foto situs yang masih ada; bukti bayar dan foto terhapus ditolak di kolom `foto`. */
async function requireHeroMedia(tx: Executor, heroMediaId: string | null | undefined) {
  if (!heroMediaId) return;
  const ok = await siteMediaIds(tx, [heroMediaId]);
  if (!ok.has(heroMediaId)) {
    throw new DestinationError('invalid_input', 'Foto tidak ditemukan', {
      issues: { foto: 'Foto tidak ditemukan di Pustaka Media; pilih lagi' },
    });
  }
}

export async function createDestination(db: Db, input: DestinationInput & { actorId: string }) {
  return db.transaction(async (tx) => {
    const [dup] = await tx
      .select({ id: destinations.id })
      .from(destinations)
      .where(eq(destinations.slug, input.slug));
    if (dup) throw new DestinationError('slug_taken', 'Slug sudah dipakai destinasi lain');
    await requireHeroMedia(tx, input.heroMediaId);
    const [row] = await tx
      .insert(destinations)
      .values({
        slug: input.slug,
        name: input.name,
        region: input.region,
        summary: input.summary,
        highlights: input.highlights,
        status: input.status,
        heroMediaId: input.heroMediaId ?? null,
      })
      .returning();
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'destination.created',
      entity: 'destination',
      entityId: row!.id,
      after: snapshot(row!),
    });
    return row!;
  });
}

export async function updateDestination(
  db: Db,
  input: DestinationInput & { id: string; actorId: string },
) {
  return db.transaction(async (tx) => {
    if (!UUID.test(input.id)) throw new DestinationError('not_found', 'Destinasi tidak ditemukan');
    const [before] = await tx
      .select()
      .from(destinations)
      .where(and(eq(destinations.id, input.id), isNull(destinations.deletedAt)))
      .for('update');
    if (!before) throw new DestinationError('not_found', 'Destinasi tidak ditemukan');
    const [dup] = await tx
      .select({ id: destinations.id })
      .from(destinations)
      .where(and(eq(destinations.slug, input.slug), ne(destinations.id, input.id)));
    if (dup) throw new DestinationError('slug_taken', 'Slug sudah dipakai destinasi lain');
    await requireHeroMedia(tx, input.heroMediaId);
    const [after] = await tx
      .update(destinations)
      .set({
        slug: input.slug,
        name: input.name,
        region: input.region,
        summary: input.summary,
        highlights: input.highlights,
        status: input.status,
        ...(input.heroMediaId !== undefined && { heroMediaId: input.heroMediaId }),
      })
      .where(eq(destinations.id, input.id))
      .returning();
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'destination.updated',
      entity: 'destination',
      entityId: input.id,
      before: snapshot(before),
      after: snapshot(after!),
    });
    return after!;
  });
}

/** Hapus lunak; ditolak (`in_use`, `detail.trips`) selama masih ada paket yang memakai destinasi ini. */
export async function deleteDestination(db: Db, input: { id: string; actorId: string }) {
  return db.transaction(async (tx) => {
    if (!UUID.test(input.id)) throw new DestinationError('not_found', 'Destinasi tidak ditemukan');
    const [d] = await tx
      .select()
      .from(destinations)
      .where(and(eq(destinations.id, input.id), isNull(destinations.deletedAt)))
      .for('update');
    if (!d) throw new DestinationError('not_found', 'Destinasi tidak ditemukan');
    const [used] = await tx
      .select({ n: count() })
      .from(trips)
      .where(and(eq(trips.destinationId, d.id), isNull(trips.deletedAt)));
    const n = Number(used?.n ?? 0);
    if (n > 0) {
      throw new DestinationError('in_use', 'Destinasi masih dipakai paket trip', { trips: n });
    }
    await tx.update(destinations).set({ deletedAt: new Date() }).where(eq(destinations.id, d.id));
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'destination.deleted',
      entity: 'destination',
      entityId: d.id,
      before: snapshot(d),
    });
  });
}

// ------------------------------------------------------------------------------------------------
// Baca
// ------------------------------------------------------------------------------------------------

export const DESTINATION_TABS = ['semua', 'terbit', 'draf'] as const;
export type DestinationTab = (typeof DESTINATION_TABS)[number];
export const DESTINATION_TAB_LABEL: Record<DestinationTab, string> = {
  semua: 'Semua',
  terbit: 'Terbit',
  draf: 'Draf',
};
export function parseDestinationTab(v: string | null | undefined): DestinationTab {
  return (DESTINATION_TABS as readonly string[]).includes(v ?? '')
    ? (v as DestinationTab)
    : 'semua';
}

export interface DestinationRow {
  id: string;
  slug: string;
  name: string;
  region: string | null;
  status: (typeof destinations.$inferSelect)['status'];
  updatedAt: Date;
  /** Paket (belum dihapus) yang memakai destinasi ini. */
  tripCount: number;
  photoKey: string | null;
  updatedBy: string | null;
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

export async function listDestinations(
  db: Executor,
  filters: { tab?: DestinationTab; q?: string } = {},
) {
  const tab = filters.tab ?? 'semua';
  const q = (filters.q ?? '').trim().slice(0, 80);
  const base: SQL[] = [isNull(destinations.deletedAt)];
  if (q) {
    const like = `%${escapeLike(q)}%`;
    base.push(or(ilike(destinations.name, like), ilike(destinations.region, like))!);
  }
  // `"destinations"."id"` ditulis lengkap: pada query satu tabel Drizzle membuang nama tabel, sehingga `id` di dalam
  // subquery akan merujuk ke trips.id dan hitungannya selalu 0.
  const tripCount = sql<number>`(select count(*) from ${trips} where ${trips.destinationId} = "destinations"."id" and ${trips.deletedAt} is null)`;
  const statusWhere =
    tab === 'terbit'
      ? eq(destinations.status, 'published')
      : tab === 'draf'
        ? eq(destinations.status, 'draft')
        : undefined;

  const rows = await db
    .select({
      id: destinations.id,
      slug: destinations.slug,
      name: destinations.name,
      region: destinations.region,
      status: destinations.status,
      updatedAt: destinations.updatedAt,
      tripCount,
      photoKey: sql<
        string | null
      >`coalesce(${media.variants}->'thumb'->>'key', ${media.storageKey})`,
      // Nama pengubah terakhir diambil dari log audit.
      updatedBy: sql<
        string | null
      >`(select u.name from audit_logs a join users u on u.id = a.actor_id where a.entity = 'destination' and a.entity_id = "destinations"."id"::text order by a.created_at desc limit 1)`,
    })
    .from(destinations)
    .leftJoin(media, eq(media.id, destinations.heroMediaId))
    .where(and(...base, statusWhere))
    .orderBy(desc(destinations.updatedAt), asc(destinations.name));

  const [agg] = await db
    .select({
      semua: count(),
      terbit: sql<number>`count(*) filter (where ${destinations.status} = 'published')`,
      draf: sql<number>`count(*) filter (where ${destinations.status} = 'draft')`,
    })
    .from(destinations)
    .where(and(...base));
  const n = (v: unknown) => Number(v ?? 0);
  return {
    items: rows.map((r) => ({ ...r, tripCount: Number(r.tripCount) })) as DestinationRow[],
    counts: { semua: n(agg?.semua), terbit: n(agg?.terbit), draf: n(agg?.draf) } as Record<
      DestinationTab,
      number
    >,
  };
}

export async function getDestination(db: Executor, id: string) {
  if (!UUID.test(id)) return null;
  const [d] = await db
    .select()
    .from(destinations)
    .where(and(eq(destinations.id, id), isNull(destinations.deletedAt)));
  if (!d) return null;
  const linked = await db
    .select({ id: trips.id, title: trips.title, type: trips.type, status: trips.status })
    .from(trips)
    .where(and(eq(trips.destinationId, d.id), isNull(trips.deletedAt)))
    .orderBy(asc(trips.title));
  return { destination: d, trips: linked };
}
