import { toWibInput, type PostForEdit } from '../../features/journal/admin';
import type { PostFormValues } from './PostForm.astro';

/** Isian kosong untuk cerita baru. */
export const blankPostValues = (): PostFormValues => ({
  judul: '',
  miring: '',
  slug: '',
  ringkasan: '',
  sampul: '',
  keterangan_sampul: '',
  topik: '',
  topik_lain: [],
  destinasi: '',
  penulis: '',
  catatan: '',
  pilihan: false,
  trip: [],
  isi: '',
  seo_judul: '',
  seo_deskripsi: '',
  jadwal: '',
});

/** Isian apa adanya dari form yang dikirim (untuk ditampilkan ulang saat ada galat). */
export function postValuesFromForm(form: FormData | null): PostFormValues {
  const s = (k: string, max = 400) => {
    const v = form?.get(k);
    return typeof v === 'string' ? v.slice(0, max) : '';
  };
  const list = (k: string) =>
    (form?.getAll(k) ?? []).filter((v): v is string => typeof v === 'string').slice(0, 20);
  return {
    judul: s('judul'),
    miring: s('miring'),
    slug: s('slug'),
    ringkasan: s('ringkasan', 600),
    sampul: s('sampul', 40),
    keterangan_sampul: s('keterangan_sampul'),
    topik: s('topik', 60),
    topik_lain: list('topik_lain'),
    destinasi: s('destinasi', 40),
    penulis: s('penulis'),
    catatan: s('catatan'),
    pilihan: s('pilihan', 4) === 'ya',
    trip: list('trip'),
    isi: s('isi', 70_000),
    seo_judul: s('seo_judul'),
    seo_deskripsi: s('seo_deskripsi'),
    jadwal: s('jadwal', 20),
  };
}

/** Isian dari cerita tersimpan. */
export function postValuesFromPost(p: PostForEdit): PostFormValues {
  return {
    judul: p.title,
    miring: p.titleEm ?? '',
    slug: p.slug,
    ringkasan: p.excerpt ?? '',
    sampul: p.coverMediaId ?? '',
    keterangan_sampul: p.coverCaption ?? '',
    topik: p.primaryTopic,
    topik_lain: p.extraTopics,
    destinasi: p.destinationId ?? '',
    penulis: p.authorName ?? '',
    catatan: p.note ?? '',
    pilihan: p.featured,
    trip: p.tripIds,
    isi: p.bodyText,
    seo_judul: p.seo?.title ?? '',
    seo_deskripsi: p.seo?.description ?? '',
    jadwal: toWibInput(p.status === 'scheduled' ? p.publishAt : null),
  };
}

const RESULTS: Record<string, { tone: 'ok' | 'bad'; text: string }> = {
  dibuat: { tone: 'ok', text: 'Cerita tersimpan sebagai draf.' },
  disimpan: { tone: 'ok', text: 'Perubahan tersimpan.' },
  terbit: { tone: 'ok', text: 'Cerita terbit dan tampil di halaman Jurnal.' },
  dijadwalkan: { tone: 'ok', text: 'Cerita dijadwalkan. Cerita tampil otomatis pada waktunya.' },
  draf: { tone: 'ok', text: 'Cerita ditarik ke draf dan tidak lagi tampil di situs.' },
  arsip: { tone: 'ok', text: 'Cerita diarsipkan dan tidak lagi tampil di situs.' },
  dihapus: { tone: 'ok', text: 'Cerita dihapus.' },
};
const ERRORS: Record<string, { tone: 'ok' | 'bad'; text: string }> = {
  'tidak-ditemukan': { tone: 'bad', text: 'Cerita tidak ditemukan. Mungkin sudah dihapus.' },
  status: {
    tone: 'bad',
    text: 'Status cerita sudah berubah. Halaman ini menampilkan keadaan terbaru.',
  },
  aksi: { tone: 'bad', text: 'Aksi tidak dikenal. Tidak ada yang diubah.' },
};
/** Kilas balik halaman Jurnal dari kunci tetap di URL. */
export function postFlash(result: string | null, error: string | null) {
  if (error && Object.hasOwn(ERRORS, error)) return ERRORS[error]!;
  if (result && Object.hasOwn(RESULTS, result)) return RESULTS[result]!;
  return null;
}
