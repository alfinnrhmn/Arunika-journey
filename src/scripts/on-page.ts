// Dashboard memakai transisi halaman Astro (ClientRouter): pindah halaman hanya mengganti isi dokumen, tanpa memuat
// ulang peramban. Akibatnya skrip modul HANYA dijalankan sekali (saat pertama dimuat), padahal elemen halaman baru
// belum tersentuh. `onPage` menjalankan `init` untuk halaman yang sedang tampil SEKARANG, lalu lagi pada setiap
// halaman berikutnya (peristiwa `astro:page-load`). Aturan pakainya:
// - semua yang mencari elemen (`querySelector`, `form.addEventListener`) ada di dalam `init`, karena elemen lama
//   dibuang saat halaman diganti (pendengar di elemen itu ikut hilang, jadi tidak menumpuk);
// - pendengar di `document` atau `window` dipasang di LUAR `init` (sekali saja), dan mencari elemennya saat
//   peristiwa terjadi, bukan di awal.
// `astro:page-load` juga menyala setelah pemuatan awal; badan dokumen yang sama tidak diproses dua kali.
export function onPage(init: () => void): void {
  let done: HTMLElement | null = document.body;
  init();
  document.addEventListener('astro:page-load', () => {
    if (done === document.body) return;
    done = document.body;
    init();
  });
}
