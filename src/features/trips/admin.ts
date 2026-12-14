import { and, asc, count, desc, eq, ilike, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import type { Executor } from '../../server/db/codes';
import {
  destinations,
  tripInclusions,
  tripItineraryDays,
  tripSchedules,
  trips,
} from '../../server/db/schema';
import { todayInJakarta } from '../../lib/format';
import { slugify } from '../destinations/admin';
import { siteMediaIds } from '../media';
import { isTripCategory } from './categories';

/**
 * Pengelolaan Paket Trip untuk dashboard (izin `paket.konten`, diperiksa pemanggil). Open Trip (harga per orang,
 * jadwal, kuota) dan Private Trip (tanpa harga otomatis; harga lewat proposal). Semua perubahan satu transaksi + audit
 * (tanpa isi teks paket).
 *
 * Aturan:
 *  - Jenis paket tidak bisa diubah setelah dibuat. Open Trip WAJIB punya harga per orang sejak draf (CHECK database).
 *  - `slug` unik di seluruh tabel (termasuk yang dihapus lunak); dibuat dari judul bila kosong.
 *  - Terbit butuh ringkasan, destinasi, dan minimal satu kegiatan itinerary (Open Trip juga titik kumpul). Draf longgar.
 *  - Itinerary = satu baris per kegiatan (hari, jam, tempat, judul, keterangan). Menyimpan MENGGANTI seluruh daftar;
 *    foto dan penginapan kegiatan lama dipertahankan hanya bila kegiatan di urutan yang sama masih berada di hari yang
 *    sama (editor ini belum mengelola foto/penginapan, jadi tidak boleh menghilangkannya diam-diam).
 *  - Hapus = hapus lunak, ditolak selama paket masih punya jadwal (apa pun statusnya).
 *  - Foto paket dikelola lewat features/media (galeri trip_media, Pustaka Media). Belum ada: kategori, biaya tambahan, DP dan kebijakan batal per paket, FAQ.
 */
type Db = ReturnType<typeof getDb>;

export type TripErrorCode =
  'invalid_input' | 'not_found' | 'slug_taken' | 'has_schedules' | 'price_forbidden';

export class TripError extends Error {
  readonly code: TripErrorCode;
  readonly detail: Record<string, unknown>;
  constructor(code: TripErrorCode, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = 'TripError';
    this.code = code;
    this.detail = detail;
  }
}
export const isTripError = (e: unknown): e is TripError => e instanceof TripError;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const LIMITS = {
  title: 120,
  slug: 80,
  summary: 300,
  meetingPoint: 200,
  maxDays: 30,
  maxCapacity: 500,
  maxPrice: 1_000_000_000,
  activities: 60,
  time: 20,
  place: 120,
  activityTitle: 120,
  activityBody: 800,
  lodging: 120,
  inclusions: 20,
  inclusion: 120,
};

export type ItineraryInput = {
  day: number;
  time: string | null;
  place: string | null;
  title: string;
  body: string | null;
  /**
   * Foto kegiatan dan penginapan dari Pustaka Media. `undefined` (pemanggil yang tidak mengirimnya) = pertahankan
   * yang lama untuk baris di urutan dan hari yang sama; `null` = kosongkan.
   */
  mediaId?: string | null;
  lodging?: { name: string; mediaId?: string } | null;
};
export type TripInput = {
  title: string;
  /** Kunci kategori audiens (features/trips/categories.ts) untuk filter /trips; boleh kosong. */
  categories: string[];
  slug: string;
  destinationId: string | null;
  durationDays: number;
  nights: number;
  summary: string | null;
  meetingPoint: string | null;
  /** Open Trip: wajib; Private Trip: selalu null. */
  basePrice: number | null;
  defaultCapacity: number | null;
  status: 'draft' | 'published';
  includes: string[];
  excludes: string[];
  itinerary: ItineraryInput[];
};

/** Satu baris editor itinerary mentah dari form. */
export type RawActivity = {
  hari?: unknown;
  jam?: unknown;
  tempat?: unknown;
  judul?: unknown;
  isi?: unknown;
  /** Id foto Pustaka Media ('' = tanpa foto); tidak ada = pertahankan yang lama. */
  foto?: unknown;
  /** Nama penginapan malam itu ('' = tidak menginap). */
  inap?: unknown;
  inapFoto?: unknown;
};

/** Isian form mentah (semua nilai teks dari form; divalidasi di sini). */
export type TripRaw = {
  jenis?: unknown;
  judul?: unknown;
  slug?: unknown;
  destinasi?: unknown;
  hari?: unknown;
  malam?: unknown;
  ringkasan?: unknown;
  /** Kunci kategori yang dicentang (bisa lebih dari satu). */
  kategori?: unknown;
  titik?: unknown;
  harga?: unknown;
  kuota?: unknown;
  status?: unknown;
  termasuk?: unknown;
  tidakTermasuk?: unknown;
  rows?: RawActivity[];
};

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max + 1) : '');

function intOf(v: unknown): number | null {
  const s = typeof v === 'string' ? v.trim() : '';
  return /^\d{1,10}$/.test(s) ? Number(s) : null;
}

/** "Rp 1.250.000" -> 1250000; kosong -> null; selain itu NaN (tidak valid). */
function priceOf(v: unknown): number | null {
  const s = typeof v === 'string' ? v.replace(/rp/gi, '').replace(/[.\s]/g, '') : '';
  if (s === '') return null;
  return /^\d{1,12}$/.test(s) ? Number(s) : Number.NaN;
}

function lines(v: unknown, issues: Record<string, string>, key: string): string[] {
  const list = [
    ...new Set(
      (typeof v === 'string' ? v : '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean),
    ),
  ];
  if (list.length > LIMITS.inclusions) issues[key] = `Maksimal ${LIMITS.inclusions} baris`;
  else if (list.some((l) => l.length > LIMITS.inclusion)) {
    issues[key] = `Tiap baris maksimal ${LIMITS.inclusion} karakter`;
  }
  return list;
}

/**
 * Memvalidasi form paket. `jenis` ('open' | 'private') menentukan aturan harga; saat mengubah, jenis diambil dari paket
 * tersimpan (bukan dari form). Galat per kolom memakai kunci kolom form; baris itinerary memakai `baris-<n>-<kolom>`.
 */
export function parseTripForm(
  raw: TripRaw,
  type: 'open' | 'private',
): { ok: true; value: TripInput } | { ok: false; issues: Record<string, string> } {
  const issues: Record<string, string> = {};

  const title = str(raw.judul, LIMITS.title);
  if (title.length < 2) issues.judul = 'Nama paket minimal 2 huruf';
  else if (title.length > LIMITS.title) issues.judul = `Nama maksimal ${LIMITS.title} karakter`;

  let slug = str(raw.slug, LIMITS.slug).toLowerCase();
  if (!slug && !issues.judul) slug = slugify(title).slice(0, LIMITS.slug).replace(/-+$/, '');
  if (!slug) issues.slug ??= 'Alamat halaman tidak bisa dibuat dari nama ini; isi manual';
  else if (slug.length > LIMITS.slug || !SLUG.test(slug)) {
    issues.slug = 'Alamat halaman hanya huruf kecil, angka, dan tanda hubung';
  }

  const destRaw = str(raw.destinasi, 64);
  let destinationId: string | null = null;
  if (destRaw) {
    if (UUID.test(destRaw)) destinationId = destRaw;
    else issues.destinasi = 'Pilih destinasi dari daftar';
  }

  const days = intOf(raw.hari);
  if (days === null || days < 1 || days > LIMITS.maxDays) {
    issues.hari = `Durasi hari antara 1 dan ${LIMITS.maxDays}`;
  }
  const nights = intOf(raw.malam);
  if (nights === null || nights > LIMITS.maxDays) {
    issues.malam = `Durasi malam antara 0 dan ${LIMITS.maxDays}`;
  } else if (days !== null && nights > days) {
    issues.malam = 'Jumlah malam tidak boleh melebihi jumlah hari';
  }

  const summary = str(raw.ringkasan, LIMITS.summary);
  if (summary.length > LIMITS.summary)
    issues.ringkasan = `Ringkasan maksimal ${LIMITS.summary} karakter`;
  const meetingPoint = str(raw.titik, LIMITS.meetingPoint);
  if (meetingPoint.length > LIMITS.meetingPoint) {
    issues.titik = `Titik kumpul maksimal ${LIMITS.meetingPoint} karakter`;
  }

  let basePrice: number | null = null;
  let defaultCapacity: number | null = null;
  if (type === 'open') {
    const p = priceOf(raw.harga);
    if (p === null) issues.harga = 'Harga per orang wajib diisi untuk Open Trip';
    else if (Number.isNaN(p) || p < 1 || p > LIMITS.maxPrice) {
      issues.harga = 'Harga harus berupa angka rupiah bulat lebih dari nol';
    } else basePrice = p;
    const capRaw = typeof raw.kuota === 'string' ? raw.kuota.trim() : '';
    if (capRaw) {
      const c = intOf(capRaw);
      if (c === null || c < 1 || c > LIMITS.maxCapacity) {
        issues.kuota = `Kuota bawaan antara 1 dan ${LIMITS.maxCapacity}`;
      } else defaultCapacity = c;
    }
  }

  const categories = [...new Set(Array.isArray(raw.kategori) ? raw.kategori : [])];
  if (!categories.every(isTripCategory)) issues.kategori = 'Pilih kategori dari daftar';

  const includes = lines(raw.termasuk, issues, 'termasuk');
  const excludes = lines(raw.tidakTermasuk, issues, 'tidakTermasuk');

  const itinerary: ItineraryInput[] = [];
  (raw.rows ?? []).forEach((row, i) => {
    const n = i + 1;
    const judul = str(row.judul, LIMITS.activityTitle);
    const isi = str(row.isi, LIMITS.activityBody);
    const jam = str(row.jam, LIMITS.time);
    const tempat = str(row.tempat, LIMITS.place);
    const hariRaw = typeof row.hari === 'string' ? row.hari.trim() : '';
    // Baris tanpa isi sama sekali dilewati (baris kosong cadangan di form).
    if (!judul && !isi && !jam && !tempat) return;
    if (judul.length < 2) issues[`baris-${n}-judul`] = 'Judul kegiatan minimal 2 huruf';
    else if (judul.length > LIMITS.activityTitle) {
      issues[`baris-${n}-judul`] = `Maksimal ${LIMITS.activityTitle} karakter`;
    }
    if (isi.length > LIMITS.activityBody) {
      issues[`baris-${n}-isi`] = `Maksimal ${LIMITS.activityBody} karakter`;
    }
    if (jam.length > LIMITS.time) issues[`baris-${n}-jam`] = `Maksimal ${LIMITS.time} karakter`;
    if (tempat.length > LIMITS.place)
      issues[`baris-${n}-tempat`] = `Maksimal ${LIMITS.place} karakter`;
    const day = hariRaw === '' ? 1 : intOf(hariRaw);
    if (day === null || day < 1 || (days !== null && day > days)) {
      issues[`baris-${n}-hari`] = days ? `Hari 1 sampai ${days}` : 'Hari tidak valid';
    }
    if (itinerary.length >= LIMITS.activities) {
      issues.itinerary = `Maksimal ${LIMITS.activities} kegiatan`;
      return;
    }
    const media = parseRowMedia(row, n, issues);
    itinerary.push({
      day: day ?? 1,
      time: jam || null,
      place: tempat || null,
      title: judul,
      body: isi || null,
      ...media,
    });
  });
  // Urut menurut hari; urutan input dipertahankan di dalam satu hari (sort stabil).
  itinerary.sort((a, b) => a.day - b.day);

  const status = raw.status === 'terbit' ? 'published' : 'draft';
  if (status === 'published') {
    if (!summary) issues.ringkasan ??= 'Ringkasan wajib diisi untuk menerbitkan';
    if (!destinationId) issues.destinasi ??= 'Pilih destinasi untuk menerbitkan';
    if (type === 'open' && !meetingPoint)
      issues.titik ??= 'Titik kumpul wajib diisi untuk menerbitkan';
    if (itinerary.length === 0)
      issues.itinerary ??= 'Isi minimal satu kegiatan itinerary untuk menerbitkan';
  }
  if (Object.keys(issues).length > 0) return { ok: false, issues };
  return {
    ok: true,
    value: {
      title,
      slug,
      destinationId,
      durationDays: days!,
      nights: nights!,
      categories: categories.filter(isTripCategory),
      summary: summary || null,
      meetingPoint: meetingPoint || null,
      basePrice,
      defaultCapacity,
      status,
      includes,
      excludes,
      itinerary,
    },
  };
}

/** Foto kegiatan dan penginapan satu baris itinerary (hanya bentuk; keberadaan foto dicek saat menyimpan). */
function parseRowMedia(
  row: RawActivity,
  n: number,
  issues: Record<string, string>,
): Pick<ItineraryInput, 'mediaId' | 'lodging'> {
  if (row.foto === undefined && row.inap === undefined && row.inapFoto === undefined) return {};
  const id = (v: unknown, key: string) => {
    const s = typeof v === 'string' ? v.trim() : '';
    if (!s) return null;
    if (!UUID.test(s)) {
      issues[key] = 'Pilih foto dari daftar';
      return null;
    }
    return s.toLowerCase();
  };
  const mediaId = id(row.foto, `baris-${n}-foto`);
  const name = str(row.inap, LIMITS.lodging);
  if (name.length > LIMITS.lodging) {
    issues[`baris-${n}-inap`] = `Maksimal ${LIMITS.lodging} karakter`;
  }
  const lodgingMediaId = id(row.inapFoto, `baris-${n}-inapFoto`);
  if (lodgingMediaId && !name) {
    issues[`baris-${n}-inap`] = 'Isi nama penginapan untuk foto ini';
  }
  return {
    mediaId,
    lodging: name ? { name, ...(lodgingMediaId ? { mediaId: lodgingMediaId } : {}) } : null,
  };
}

/**
 * Semua foto yang dipilih di itinerary harus foto situs yang masih ada (bukan bukti bayar atau foto terhapus).
 * Galat per baris memakai kunci kolom form (`baris-<n>-foto` / `baris-<n>-inapFoto`).
 */
async function requireItineraryMedia(tx: Executor, items: ItineraryInput[]) {
  const wanted = items
    .flatMap((a) => [a.mediaId, a.lodging?.mediaId])
    .filter((v): v is string => !!v);
  if (wanted.length === 0) return;
  const ok = await siteMediaIds(tx, wanted);
  const issues: Record<string, string> = {};
  items.forEach((a, i) => {
    const msg = 'Foto tidak ditemukan di Pustaka Media; pilih lagi';
    if (a.mediaId && !ok.has(a.mediaId)) issues[`baris-${i + 1}-foto`] = msg;
    if (a.lodging?.mediaId && !ok.has(a.lodging.mediaId)) issues[`baris-${i + 1}-inapFoto`] = msg;
  });
  if (Object.keys(issues).length > 0) {
    throw new TripError('invalid_input', 'Foto itinerary tidak ditemukan', { issues });
  }
}

const snapshot = (t: typeof trips.$inferSelect, activities: number) => ({
  type: t.type,
  title: t.title,
  slug: t.slug,
  status: t.status,
  durationDays: t.durationDays,
  nights: t.nights,
  basePrice: t.basePrice,
  defaultCapacity: t.defaultCapacity,
  categories: t.categories,
  activities,
});

async function writeChildren(tx: Executor, tripId: string, input: TripInput) {
  await tx.delete(tripInclusions).where(eq(tripInclusions.tripId, tripId));
  const inc = [
    ...input.includes.map((text) => ({ kind: 'include' as const, text })),
    ...input.excludes.map((text) => ({ kind: 'exclude' as const, text })),
  ];
  if (inc.length > 0) {
    await tx
      .insert(tripInclusions)
      .values(inc.map((r, i) => ({ tripId, kind: r.kind, position: i + 1, text: r.text })));
  }
}

export async function createTrip(
  db: Db,
  input: TripInput & { type: 'open' | 'private'; actorId: string; priceLocked?: boolean },
) {
  // Open Trip wajib berharga, jadi membuatnya berarti menetapkan harga.
  if (input.priceLocked && input.type === 'open') {
    throw new TripError('price_forbidden', 'Hanya Owner yang dapat menetapkan harga paket');
  }
  return db.transaction(async (tx) => {
    const [dup] = await tx.select({ id: trips.id }).from(trips).where(eq(trips.slug, input.slug));
    if (dup) throw new TripError('slug_taken', 'Alamat halaman sudah dipakai paket lain');
    if (input.destinationId) await requireDestination(tx, input.destinationId);
    const [row] = await tx
      .insert(trips)
      .values({
        slug: input.slug,
        type: input.type,
        title: input.title,
        destinationId: input.destinationId,
        durationDays: input.durationDays,
        nights: input.nights,
        categories: input.categories,
        summary: input.summary,
        meetingPoint: input.meetingPoint,
        basePrice: input.type === 'open' ? input.basePrice : null,
        defaultCapacity: input.type === 'open' ? input.defaultCapacity : null,
        status: input.status,
      })
      .returning();
    await writeChildren(tx, row!.id, input);
    await requireItineraryMedia(tx, input.itinerary);
    await writeItinerary(tx, row!.id, input.itinerary, []);
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'trip.created',
      entity: 'trip',
      entityId: row!.id,
      after: snapshot(row!, input.itinerary.length),
    });
    return row!;
  });
}

async function requireDestination(tx: Executor, id: string) {
  const [d] = await tx
    .select({ id: destinations.id })
    .from(destinations)
    .where(and(eq(destinations.id, id), isNull(destinations.deletedAt)));
  if (!d) {
    throw new TripError('invalid_input', 'Destinasi tidak ditemukan', {
      issues: { destinasi: 'Destinasi tidak ditemukan' },
    });
  }
}

type ExistingDay = {
  position: number;
  dayNumber: number;
  mediaId: string | null;
  lodging: unknown;
};

/**
 * Mengganti seluruh itinerary. Foto dan penginapan diambil dari input; bila input tidak membawanya (`undefined`),
 * yang lama dipertahankan untuk baris di urutan dan hari yang sama.
 */
async function writeItinerary(
  tx: Executor,
  tripId: string,
  items: ItineraryInput[],
  existing: ExistingDay[],
) {
  await tx.delete(tripItineraryDays).where(eq(tripItineraryDays.tripId, tripId));
  if (items.length === 0) return;
  await tx.insert(tripItineraryDays).values(
    items.map((a, i) => {
      const old = existing[i];
      const keep = old && old.dayNumber === a.day;
      return {
        tripId,
        position: i + 1,
        dayNumber: a.day,
        timeLabel: a.time,
        place: a.place,
        title: a.title,
        body: a.body,
        mediaId: a.mediaId !== undefined ? a.mediaId : keep ? old.mediaId : null,
        lodging:
          a.lodging !== undefined
            ? a.lodging
            : keep
              ? (old.lodging as { name: string; mediaId?: string } | null)
              : null,
      };
    }),
  );
}

export async function updateTrip(
  db: Db,
  input: TripInput & { id: string; actorId: string; priceLocked?: boolean },
) {
  return db.transaction(async (tx) => {
    if (!UUID.test(input.id)) throw new TripError('not_found', 'Paket tidak ditemukan');
    const [before] = await tx
      .select()
      .from(trips)
      .where(and(eq(trips.id, input.id), isNull(trips.deletedAt)))
      .for('update');
    if (!before) throw new TripError('not_found', 'Paket tidak ditemukan');
    const [dup] = await tx
      .select({ id: trips.id })
      .from(trips)
      .where(and(eq(trips.slug, input.slug), ne(trips.id, input.id)));
    if (dup) throw new TripError('slug_taken', 'Alamat halaman sudah dipakai paket lain');
    if (input.destinationId) await requireDestination(tx, input.destinationId);

    // Jenis paket menentukan aturan harga dan tidak berubah; harga Private Trip selalu kosong.
    const isOpen = before.type === 'open';
    if (isOpen && input.basePrice === null) {
      throw new TripError('invalid_input', 'Harga per orang wajib untuk Open Trip', {
        issues: { harga: 'Harga per orang wajib diisi untuk Open Trip' },
      });
    }
    if (input.priceLocked && isOpen && input.basePrice !== before.basePrice) {
      throw new TripError('price_forbidden', 'Hanya Owner yang dapat mengubah harga paket');
    }
    const oldDays = await tx
      .select({
        position: tripItineraryDays.position,
        dayNumber: tripItineraryDays.dayNumber,
        mediaId: tripItineraryDays.mediaId,
        lodging: tripItineraryDays.lodging,
      })
      .from(tripItineraryDays)
      .where(eq(tripItineraryDays.tripId, before.id))
      .orderBy(asc(tripItineraryDays.position));

    const [after] = await tx
      .update(trips)
      .set({
        slug: input.slug,
        title: input.title,
        destinationId: input.destinationId,
        durationDays: input.durationDays,
        nights: input.nights,
        categories: input.categories,
        summary: input.summary,
        meetingPoint: input.meetingPoint,
        basePrice: isOpen ? input.basePrice : null,
        defaultCapacity: isOpen ? input.defaultCapacity : null,
        status: input.status,
      })
      .where(eq(trips.id, before.id))
      .returning();
    await writeChildren(tx, before.id, input);
    await requireItineraryMedia(tx, input.itinerary);
    await writeItinerary(tx, before.id, input.itinerary, oldDays);
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'trip.updated',
      entity: 'trip',
      entityId: before.id,
      before: snapshot(before, oldDays.length),
      after: snapshot(after!, input.itinerary.length),
    });
    return after!;
  });
}

/** Hapus lunak; ditolak (`has_schedules`, `detail.schedules`) selama paket masih punya jadwal apa pun statusnya. */
export async function deleteTrip(db: Db, input: { id: string; actorId: string }) {
  return db.transaction(async (tx) => {
    if (!UUID.test(input.id)) throw new TripError('not_found', 'Paket tidak ditemukan');
    const [t] = await tx
      .select()
      .from(trips)
      .where(and(eq(trips.id, input.id), isNull(trips.deletedAt)))
      .for('update');
    if (!t) throw new TripError('not_found', 'Paket tidak ditemukan');
    const [used] = await tx
      .select({ n: count() })
      .from(tripSchedules)
      .where(eq(tripSchedules.tripId, t.id));
    const n = Number(used?.n ?? 0);
    if (n > 0) throw new TripError('has_schedules', 'Paket masih punya jadwal', { schedules: n });
    await tx.update(trips).set({ deletedAt: new Date() }).where(eq(trips.id, t.id));
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'trip.deleted',
      entity: 'trip',
      entityId: t.id,
      before: snapshot(t, 0),
    });
  });
}

// ------------------------------------------------------------------------------------------------
// Baca
// ------------------------------------------------------------------------------------------------

export const TRIP_TABS = ['semua', 'open', 'private', 'draf'] as const;
export type TripTab = (typeof TRIP_TABS)[number];
export const TRIP_TAB_LABEL: Record<TripTab, string> = {
  semua: 'Semua',
  open: 'Open Trip',
  private: 'Private Trip',
  draf: 'Draf',
};
export function parseTripTab(v: string | null | undefined): TripTab {
  return (TRIP_TABS as readonly string[]).includes(v ?? '') ? (v as TripTab) : 'semua';
}

export interface TripRow {
  id: string;
  slug: string;
  title: string;
  type: 'open' | 'private';
  status: (typeof trips.$inferSelect)['status'];
  durationDays: number;
  nights: number;
  basePrice: number | null;
  destinationName: string | null;
  /** Jadwal mendatang yang terbuka atau penuh. */
  activeSchedules: number;
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

export async function listTrips(
  db: Executor,
  filters: { tab?: TripTab; q?: string; now?: Date } = {},
) {
  const tab = filters.tab ?? 'semua';
  const q = (filters.q ?? '').trim().slice(0, 80);
  const today = todayInJakarta(filters.now);
  const base: SQL[] = [isNull(trips.deletedAt)];
  if (q) {
    const like = `%${escapeLike(q)}%`;
    base.push(or(ilike(trips.title, like), ilike(destinations.name, like))!);
  }
  const tabWhere =
    tab === 'open'
      ? eq(trips.type, 'open')
      : tab === 'private'
        ? eq(trips.type, 'private')
        : tab === 'draf'
          ? eq(trips.status, 'draft')
          : undefined;
  // Nama tabel ditulis lengkap: Drizzle membuang awalan tabel pada query satu tabel (subquery berkorelasi).
  const active = sql<number>`(select count(*) from ${tripSchedules} where ${tripSchedules.tripId} = "trips"."id" and ${tripSchedules.status} in ('open','full') and ${tripSchedules.departureDate} >= ${today})`;

  const rows = await db
    .select({
      id: trips.id,
      slug: trips.slug,
      title: trips.title,
      type: trips.type,
      status: trips.status,
      durationDays: trips.durationDays,
      nights: trips.nights,
      basePrice: trips.basePrice,
      destinationName: destinations.name,
      activeSchedules: active,
    })
    .from(trips)
    .leftJoin(destinations, eq(destinations.id, trips.destinationId))
    .where(and(...base, tabWhere))
    .orderBy(asc(trips.type), desc(trips.updatedAt), asc(trips.title));

  const [agg] = await db
    .select({
      semua: count(),
      open: sql<number>`count(*) filter (where ${trips.type} = 'open')`,
      private: sql<number>`count(*) filter (where ${trips.type} = 'private')`,
      draf: sql<number>`count(*) filter (where ${trips.status} = 'draft')`,
      terbit: sql<number>`count(*) filter (where ${trips.status} = 'published')`,
    })
    .from(trips)
    .leftJoin(destinations, eq(destinations.id, trips.destinationId))
    .where(and(...base));
  const n = (v: unknown) => Number(v ?? 0);
  return {
    items: rows.map((r) => ({ ...r, activeSchedules: Number(r.activeSchedules) })) as TripRow[],
    counts: {
      semua: n(agg?.semua),
      open: n(agg?.open),
      private: n(agg?.private),
      draf: n(agg?.draf),
    } as Record<TripTab, number>,
    published: n(agg?.terbit),
  };
}

export async function getTripForEdit(db: Executor, id: string, now: Date = new Date()) {
  if (!UUID.test(id)) return null;
  const [trip] = await db
    .select()
    .from(trips)
    .where(and(eq(trips.id, id), isNull(trips.deletedAt)));
  if (!trip) return null;
  const [days, inclusions, schedules] = await Promise.all([
    db
      .select()
      .from(tripItineraryDays)
      .where(eq(tripItineraryDays.tripId, id))
      .orderBy(asc(tripItineraryDays.position)),
    db
      .select()
      .from(tripInclusions)
      .where(eq(tripInclusions.tripId, id))
      .orderBy(asc(tripInclusions.position)),
    db
      .select({
        id: tripSchedules.id,
        departureDate: tripSchedules.departureDate,
        capacity: tripSchedules.capacity,
        seatsTaken: tripSchedules.seatsTaken,
        status: tripSchedules.status,
      })
      .from(tripSchedules)
      .where(
        and(
          eq(tripSchedules.tripId, id),
          sql`${tripSchedules.departureDate} >= ${todayInJakarta(now)}`,
        ),
      )
      .orderBy(asc(tripSchedules.departureDate)),
  ]);
  const [all] = await db
    .select({ n: count() })
    .from(tripSchedules)
    .where(eq(tripSchedules.tripId, id));
  return {
    trip,
    itinerary: days,
    includes: inclusions.filter((i) => i.kind === 'include').map((i) => i.text),
    excludes: inclusions.filter((i) => i.kind === 'exclude').map((i) => i.text),
    schedules,
    scheduleTotal: Number(all?.n ?? 0),
  };
}

/** Destinasi untuk pilihan di form (yang belum dihapus; yang masih draf ditandai di label oleh pemanggil). */
export async function listDestinationChoices(db: Executor) {
  return db
    .select({ id: destinations.id, name: destinations.name, status: destinations.status })
    .from(destinations)
    .where(isNull(destinations.deletedAt))
    .orderBy(asc(destinations.name));
}
