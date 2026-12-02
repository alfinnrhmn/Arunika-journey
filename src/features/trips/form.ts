import type { getTripForEdit } from './admin';

/**
 * Pembaca form Paket Trip dan pemetaan paket tersimpan ke nilai form. Hanya bentuk data (tanpa aturan bisnis; aturan
 * ada di admin.ts). Nilai dibatasi panjangnya sebelum validasi supaya badan yang sangat besar tidak ikut diproses.
 */
export interface TripFormValues {
  jenis: string;
  judul: string;
  slug: string;
  destinasi: string;
  hari: string;
  malam: string;
  ringkasan: string;
  titik: string;
  harga: string;
  kuota: string;
  status: string;
  termasuk: string;
  tidakTermasuk: string;
  rows: { hari: string; jam: string; tempat: string; judul: string; isi: string }[];
}

const FIELD_MAX = 1200;

const text = (form: FormData | null, key: string, max = FIELD_MAX): string => {
  const v = form?.get(key);
  return typeof v === 'string' ? v.slice(0, max) : '';
};

export function readTripForm(form: FormData | null): TripFormValues {
  const col = (key: string) =>
    (form?.getAll(key) ?? [])
      .slice(0, 80)
      .map((v) => (typeof v === 'string' ? v.slice(0, FIELD_MAX) : ''));
  const hari = col('r_hari');
  const jam = col('r_jam');
  const tempat = col('r_tempat');
  const judul = col('r_judul');
  const isi = col('r_isi');
  const n = Math.max(hari.length, jam.length, tempat.length, judul.length, isi.length);
  return {
    jenis: text(form, 'jenis', 10),
    judul: text(form, 'judul'),
    slug: text(form, 'slug'),
    destinasi: text(form, 'destinasi', 64),
    hari: text(form, 'hari', 4),
    malam: text(form, 'malam', 4),
    ringkasan: text(form, 'ringkasan'),
    titik: text(form, 'titik'),
    harga: text(form, 'harga', 24),
    kuota: text(form, 'kuota', 8),
    status: text(form, 'status', 10),
    termasuk: text(form, 'termasuk', 4000),
    tidakTermasuk: text(form, 'tidakTermasuk', 4000),
    rows: Array.from({ length: n }, (_, i) => ({
      hari: hari[i] ?? '',
      jam: jam[i] ?? '',
      tempat: tempat[i] ?? '',
      judul: judul[i] ?? '',
      isi: isi[i] ?? '',
    })),
  };
}

/** Nilai form kosong untuk Tambah paket (bawaan: Open Trip, 2 hari 1 malam, draf). */
export const BLANK_TRIP_FORM: TripFormValues = {
  jenis: 'open',
  judul: '',
  slug: '',
  destinasi: '',
  hari: '2',
  malam: '1',
  ringkasan: '',
  titik: '',
  harga: '',
  kuota: '16',
  status: 'draf',
  termasuk: '',
  tidakTermasuk: '',
  rows: [],
};

export function tripToFormValues(
  edit: NonNullable<Awaited<ReturnType<typeof getTripForEdit>>>,
): TripFormValues {
  const { trip } = edit;
  return {
    jenis: trip.type,
    judul: trip.title,
    slug: trip.slug,
    destinasi: trip.destinationId ?? '',
    hari: String(trip.durationDays),
    malam: String(trip.nights),
    ringkasan: trip.summary ?? '',
    titik: trip.meetingPoint ?? '',
    harga: trip.basePrice != null ? String(trip.basePrice) : '',
    kuota: trip.defaultCapacity != null ? String(trip.defaultCapacity) : '',
    status: trip.status === 'published' ? 'terbit' : 'draf',
    termasuk: edit.includes.join('\n'),
    tidakTermasuk: edit.excludes.join('\n'),
    rows: edit.itinerary.map((d) => ({
      hari: String(d.dayNumber),
      jam: d.timeLabel ?? '',
      tempat: d.place ?? '',
      judul: d.title,
      isi: d.body ?? '',
    })),
  };
}
