/** Kilas balik halaman Testimoni dari kunci tetap di URL (`hasil=`, `galat=`). */
const RESULTS: Record<string, { tone: 'ok' | 'bad'; text: string }> = {
  tampil: { tone: 'ok', text: 'Ulasan ditampilkan di situs.' },
  sembunyi: { tone: 'ok', text: 'Ulasan disembunyikan dari situs.' },
};
const ERRORS: Record<string, { tone: 'ok' | 'bad'; text: string }> = {
  'tidak-ditemukan': { tone: 'bad', text: 'Ulasan tidak ditemukan.' },
  status: {
    tone: 'bad',
    text: 'Status ulasan sudah berubah. Halaman ini menampilkan keadaan terbaru.',
  },
  alasan: {
    tone: 'bad',
    text: 'Pilih alasan sebelum menyembunyikan ulasan. Tidak ada yang diubah.',
  },
  aksi: { tone: 'bad', text: 'Aksi tidak dikenal. Tidak ada yang diubah.' },
};
export function reviewFlash(result: string | null, error: string | null) {
  if (error && Object.hasOwn(ERRORS, error)) return ERRORS[error]!;
  if (result && Object.hasOwn(RESULTS, result)) return RESULTS[result]!;
  return null;
}
