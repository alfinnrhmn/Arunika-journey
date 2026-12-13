import { FEW_SEATS_THRESHOLD } from '../schedules/seats';
import { isTripCategory } from './categories';

/**
 * Filter daftar Open Trip (/trips). Murni: membaca parameter URL, memutuskan apakah satu paket cocok, dan membuat
 * ulang parameter. Antar kelompok berlaku DAN, di dalam satu kelompok berlaku ATAU. Bulan dan ketersediaan kuota
 * berlaku pada jadwal yang sama: paket cocok bila ada SATU jadwal mendatang yang memenuhi keduanya.
 *
 * Parameter: kategori (kunci), lokasi (nama wilayah), destinasi (slug), bulan (YYYY-MM), kuota (tersedia | hampir), durasi (1 | 2 | 3 | 4),
 * harga (kunci pita), pilihan (teks lencana). Nilai yang tidak dikenal dibuang, bukan galat.
 */
export const KUOTA_OPTIONS = [
  { key: 'tersedia', label: 'Masih ada kursi' },
  { key: 'hampir', label: `Hampir penuh (sisa ${FEW_SEATS_THRESHOLD} atau kurang)` },
] as const;

export const DURASI_OPTIONS = [
  { key: '1', label: '1 hari', test: (days: number) => days === 1 },
  { key: '2', label: '2 hari', test: (days: number) => days === 2 },
  { key: '3', label: '3 hari', test: (days: number) => days === 3 },
  { key: '4', label: '4 hari atau lebih', test: (days: number) => days >= 4 },
] as const;

/** Pita harga per orang: `min` termasuk, `max` tidak termasuk. */
export const HARGA_OPTIONS = [
  { key: 'lt1', label: 'Di bawah Rp 1 juta', min: 0, max: 1_000_000 },
  { key: '1-2', label: 'Rp 1 juta sampai Rp 2 juta', min: 1_000_000, max: 2_000_000 },
  { key: '2-3', label: 'Rp 2 juta sampai Rp 3 juta', min: 2_000_000, max: 3_000_000 },
  { key: 'gt3', label: 'Rp 3 juta ke atas', min: 3_000_000, max: Number.POSITIVE_INFINITY },
] as const;

export interface TripFilter {
  kategori: string[];
  lokasi: string[];
  destinasi: string[];
  bulan: string[];
  kuota: string[];
  durasi: string[];
  harga: string[];
  pilihan: string[];
}

export const FILTER_KEYS = [
  'kategori',
  'lokasi',
  'destinasi',
  'bulan',
  'kuota',
  'durasi',
  'harga',
  'pilihan',
] as const satisfies readonly (keyof TripFilter)[];

const MAX_VALUES = 12;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const SLUG = /^[a-z0-9-]+$/;
const known = (options: readonly { key: string }[]) => (v: string) =>
  options.some((o) => o.key === v);

const unique = (list: string[]) => [...new Set(list)].slice(0, MAX_VALUES);

export function emptyFilter(): TripFilter {
  return {
    kategori: [],
    lokasi: [],
    destinasi: [],
    bulan: [],
    kuota: [],
    durasi: [],
    harga: [],
    pilihan: [],
  };
}

export function parseTripFilter(params: URLSearchParams): TripFilter {
  const all = (key: string) => unique(params.getAll(key).map((v) => v.trim().slice(0, 60)));
  return {
    kategori: all('kategori').filter(isTripCategory),
    lokasi: all('lokasi').filter(Boolean),
    destinasi: all('destinasi').filter((v) => SLUG.test(v)),
    bulan: all('bulan').filter((v) => MONTH.test(v)),
    kuota: all('kuota').filter(known(KUOTA_OPTIONS)),
    durasi: all('durasi').filter(known(DURASI_OPTIONS)),
    harga: all('harga').filter(known(HARGA_OPTIONS)),
    pilihan: all('pilihan').filter(Boolean),
  };
}

export const isFilterActive = (f: TripFilter) => FILTER_KEYS.some((k) => f[k].length > 0);

/** Parameter URL dari filter (kunci berurutan tetap, supaya alamatnya stabil). */
export function filterToParams(f: TripFilter): URLSearchParams {
  const p = new URLSearchParams();
  for (const key of FILTER_KEYS) for (const v of f[key]) p.append(key, v);
  return p;
}

export interface FilterableSchedule {
  /** YYYY-MM-DD */
  departureDate: string;
  seatsLeft: number;
  bookable: boolean;
}

export interface FilterableTrip {
  categories: readonly string[];
  region: string | null;
  /** Slug destinasi paket. */
  destination?: string | null;
  durationDays: number;
  basePrice: number;
  badge: string | null;
  /** Jadwal mendatang (terbuka atau penuh), terurut menurut tanggal. */
  schedules: readonly FilterableSchedule[];
}

/** Jadwal yang memenuhi filter bulan dan kuota (semua jadwal bila keduanya kosong). */
export function matchingSchedules<S extends FilterableSchedule>(
  schedules: readonly S[],
  f: Pick<TripFilter, 'bulan' | 'kuota'>,
): S[] {
  return schedules.filter((s) => {
    if (f.bulan.length > 0 && !f.bulan.includes(s.departureDate.slice(0, 7))) return false;
    if (f.kuota.length > 0) {
      const ok = f.kuota.some((k) =>
        k === 'tersedia'
          ? s.bookable
          : s.bookable && s.seatsLeft >= 1 && s.seatsLeft <= FEW_SEATS_THRESHOLD,
      );
      if (!ok) return false;
    }
    return true;
  });
}

export function matchesTripFilter(trip: FilterableTrip, f: TripFilter): boolean {
  if (f.kategori.length > 0 && !f.kategori.some((k) => trip.categories.includes(k))) return false;
  if (f.lokasi.length > 0 && !(trip.region && f.lokasi.includes(trip.region))) return false;
  if (f.destinasi.length > 0 && !(trip.destination && f.destinasi.includes(trip.destination)))
    return false;
  if (f.durasi.length > 0) {
    const ok = f.durasi.some((k) =>
      DURASI_OPTIONS.find((o) => o.key === k)?.test(trip.durationDays),
    );
    if (!ok) return false;
  }
  if (f.harga.length > 0) {
    const ok = f.harga.some((k) => {
      const band = HARGA_OPTIONS.find((o) => o.key === k);
      return !!band && trip.basePrice >= band.min && trip.basePrice < band.max;
    });
    if (!ok) return false;
  }
  if (f.pilihan.length > 0 && !(trip.badge && f.pilihan.includes(trip.badge))) return false;
  if (f.bulan.length > 0 || f.kuota.length > 0) {
    if (matchingSchedules(trip.schedules, f).length === 0) return false;
  }
  return true;
}
