# Situs demo statis (halaman publik saja)

Untuk menunjukkan tampilan halaman publik ke lead atau klien tanpa server, database, atau dashboard. Dokumen ini publik: **jangan menulis rahasia atau data pelanggan di sini.**

## Apa yang dihasilkan

`npm run build:demo` membuat folder `dist-demo/` berisi berkas statis (HTML, CSS, JS, gambar). Isinya:

- Halaman publik: Beranda, Open Trip beserta detailnya, Private Trip, Jurnal, Bantuan, Tentang, Kontak, Dokumentasi, Legal, dan Cek Status.
- Contoh alur booking: pilih jadwal → data pemesan → pembayaran DP → halaman pesanan, untuk trip yang punya jadwal terbuka (maksimal 10 trip).
- Contoh konfirmasi Request a Quote Private Trip.
- Tanpa dashboard. Alamat `/dashboard` tidak ada.

Semua data berasal dari data contoh (`db:seed` dan `db:seed:dashboard`) dan fiktif.

## Cara kerja

1. Database terpisah `arunika_demo` di Postgres lokal dibuat ulang dan diisi data contoh. Database pengembangan tidak disentuh.
2. Aplikasi hasil build dijalankan sementara terhadap database itu (dashboard dimatikan lewat `DASHBOARD_ENABLED=false`, email dan Turnstile mati).
3. Halaman publik disalin menjadi HTML. Alur booking dan Request a Quote dijalankan sungguhan satu kali dengan data fiktif; hasil tiap langkah disimpan sebagai halaman contoh.
4. Skrip kecil `demo.js` dipasang di tiap halaman: menampilkan penanda "Mode demo · data tidak disimpan", mencegat semua form sehingga **tidak ada yang dikirim**, dan membawa pengunjung ke halaman contoh berikutnya pada alur booking dan Cek Status. Form lain menampilkan dialog "Ini versi demo".
5. Aplikasi sementara dimatikan. Kode aplikasi dan build biasa tidak berubah.

## Menjalankan

Prasyarat: Postgres lokal menyala (`docker compose up -d --wait postgres`), `.env` berisi `DATABASE_URL` lokal, dan foto bawaan ada di `public/foto` (tidak ada di Git).

```sh
npm run build:demo
```

Butuh sekitar satu menit. Hasilnya di `dist-demo/` (sekitar 12 MB). Jalankan ulang sebelum presentasi: tanggal keberangkatan, sisa kuota, dan batas bayar dibuat relatif terhadap waktu build, jadi hasil lama lama-kelamaan tampak usang. Hitung mundur batas bayar di halaman pesanan sendiri selalu dua jam dari saat halaman dibuka.

Untuk melihat hasilnya lokal, sajikan `dist-demo/` dengan server statis apa pun.

## Memasang di Cloudflare Pages (gratis, tanpa kartu)

Hubungkan repo **tidak** bisa dipakai untuk demo ini: build di Cloudflare tidak punya database dan foto tidak ada di Git. Unggah hasil build langsung:

1. Buka dashboard Cloudflare → **Workers & Pages** → **Create** → tab **Pages** → **Upload assets**.
2. Beri nama proyek (alamatnya jadi `nama.pages.dev`), lalu seret folder `dist-demo/` (atau zip isinya) dan **Deploy**.
3. Untuk memperbarui, buat deployment baru dengan cara yang sama.

Alternatif lewat terminal: `npx wrangler pages deploy dist-demo --project-name <nama>`.

## Yang perlu diketahui

- Situs memuat `robots.txt` yang melarang mesin pencari, tag `noindex`, dan header `X-Robots-Tag`. Alamat tetap bisa dibuka siapa saja yang tahu. Untuk membatasi, pakai Cloudflare Access.
- Foto bawaan adalah foto stok sementara (lihat `src/lib/photo.ts`), bukan aset klien.
- Cek Status menerima isian apa pun dan membuka satu pesanan contoh. Alur booking selalu memakai contoh 2 peserta.
- Pencarian, filter, dan "muat lebih banyak" di daftar trip tidak aktif (daftar tetap).
- Halaman bertoken (proposal Private Trip, ulasan, berhenti berlangganan) tidak ikut.
- Unduh PDF dan unggah bukti bayar tidak tersedia.
