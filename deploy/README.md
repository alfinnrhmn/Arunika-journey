# Paket rilis Arunika Journey

Server Linux + Docker Compose: PostgreSQL 17, aplikasi Astro (Node), dan Caddy (HTTPS). Cloudflare berada di depan (CDN, cache halaman anonim, Turnstile). Semua perintah dijalankan dari root repo di server.

## Prasyarat server

- Ubuntu 22.04/24.04, 2 vCPU, 4 GB RAM, 40 GB SSD; Docker Engine + Compose v2; `git`, `curl`, `openssl`.
- Satu nama host (`SITE_HOST`), port 80/443 terbuka. Di Cloudflare set SSL ke **Full (strict)**.
- HTTPS: `TLS_MODE=<email>` untuk Let's Encrypt (DNS publik mengarah ke server), atau `TLS_MODE=internal` untuk uji.
- Versi foto: saat unggah sharp membuat versi kecil WebP 480 px (dashboard, kartu paket, srcset) dan, untuk foto lebih lebar dari 1600 px atau di atas 600 KB, versi 1600 px yang dipakai situs publik sebagai pengganti aslinya. Foto bawaan dan unggahan lama dilengkapi sedikit demi sedikit di latar belakang saat Pustaka Media dibuka.
- Berkas (bukti bayar, Pustaka Media): bawaan `STORAGE_DRIVER=local` di volume Docker `uploads` (ikut `backup.sh`). Untuk server tanpa disk tetap: `STORAGE_DRIVER=r2` dengan variabel `R2_*` (lihat `.env.release.example`).
- Dashboard: `DASHBOARD_ENABLED=false` mematikan semua alamat `/dashboard` (dijawab 404) tanpa menghapus kode; situs publik tetap jalan. Ubah nilainya lalu `docker compose up -d`.
- Turnstile: isi `TURNSTILE_SITE` dan `TURNSTILE_SECRET` agar form publik meminta verifikasi anti-bot; kosong = mati.
- CSP: bawaan mode lapor (`CSP_MODE=report-only`). Pantau baris `[csp]` di log aplikasi setelah rilis; laporan dari ekstensi peramban pengunjung wajar ada. Bila tidak ada pelanggaran dari situs sendiri, isi `CSP_MODE=enforce` (kembali ke `report-only` bila ada yang rusak).
- Email: bawaan `EMAIL_TRANSPORT=dummy` (antrean ditandai terkirim, tidak ada email yang dikirim). Untuk mengirim sungguhan: `EMAIL_TRANSPORT=resend`, `EMAIL_API_KEY`, dan `EMAIL_FROM` dengan domain terverifikasi, lalu jalankan ulang stack.

## Instalasi baru

```sh
git clone https://github.com/alfinnrhmn/Arunika-journey.git && cd Arunika-journey
git checkout <tag-rilis>
cp deploy/.env.release.example deploy/.env      # isi semua nilai; rahasia: openssl rand -base64 48
deploy/scripts/install.sh
```

`install.sh` menolak rahasia kosong, berisi nilai contoh, atau terlalu pendek; lalu membangun image, menjalankan stack (migrasi berjalan saat aplikasi start), dan menjalankan smoke test.

Lalu buat akun Owner pertama (sandi diketik dua kali, tidak tampil di layar atau log) dan aktifkan 2FA saat masuk pertama kali:

```sh
deploy/scripts/ops.sh create-user --email owner@domain-anda.id --name "Nama Lengkap" --role owner
```

## Skrip operasional

Skrip dijalankan di dalam container aplikasi lewat `deploy/scripts/ops.sh <nama> [argumen]`. Image produksi tidak berisi kode sumber maupun alat pengembangan; skrip ini dibundel menjadi JavaScript (`dist/ops/`) saat image dibangun.

| Nama                                           | Kegunaan                                                                                     |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `create-user --email .. --name .. --role owner | admin_ops`                                                                                   | Membuat akun staf (Owner pertama, atau bila UI undangan tidak bisa dipakai) |
| `reset-link --email ..`                        | Tautan atur ulang sandi sekali pakai bila email tidak terkirim                               |
| `reset-2fa --email ..`                         | Mereset 2FA staf yang kehilangan aplikasi autentikator                                       |
| `housekeeping`                                 | Melepas hold kedaluwarsa, menyapu pelunasan, proposal, waitlist, lalu mengirim antrean email |
| `send-outbox`                                  | Mengirim antrean email saja                                                                  |
| `media-thumbs`                                 | Melengkapi versi kecil/besar foto sekaligus (biasanya otomatis bertahap)                     |
| `media-upload-foto [--dir ..] [--ganti]`       | Mengunggah foto bawaan situs ke wadah media (sekali per server, lihat di bawah)              |

Housekeeping juga berjalan oportunistik saat ada pengunjung; jadwalkan lewat cron agar tetap berjalan saat sepi:

```sh
# crontab -e (pengguna yang bisa menjalankan docker)
*/15 * * * * cd /path/ke/Arunika-journey && deploy/scripts/ops.sh housekeeping >> /var/log/arunika-housekeeping.log 2>&1
```

## Foto bawaan situs

Folder `public/foto` (foto halaman depan, paket, jurnal) tidak ada di repo publik, jadi image yang dibangun dari Git tidak berisi foto itu. Unggah sekali ke wadah media; rute `/foto/...` lalu membacanya dari sana (atau langsung dari bucket publik bila `PUBLIC_MEDIA_BASE` terisi). Aman diulang: foto yang sudah ada dilewati.

```sh
# di server: salin folder foto dari komputer Anda, lalu masukkan ke container
docker compose -p arunika -f deploy/compose.release.yml --env-file deploy/.env cp ./foto app:/tmp/foto
deploy/scripts/ops.sh media-upload-foto --dir /tmp/foto

# atau dari komputer pengembang langsung ke R2 (isi STORAGE_DRIVER=r2 dan R2_* di .env lokal)
npm run media:upload-foto
```

Dengan `STORAGE_DRIVER=local` foto masuk volume `uploads` dan ikut `backup.sh`. Isi `PUBLIC_MEDIA_BASE` hanya setelah foto diunggah ke bucket, supaya tidak ada gambar rusak.

## Upgrade

```sh
git fetch --tags && git checkout <tag>
deploy/scripts/upgrade.sh <tag>
```

Urutan: backup, build, aplikasi baru menjalankan migrasi saat start, health check, smoke test. Gagal = pesan rollback. Setelah berhasil, ubah `ARUNIKA_VERSION` di `deploy/.env`.

## Backup dan restore

```sh
deploy/scripts/backup.sh                          # -> deploy/backups/<stempel>/ (db.dump + SHA256SUMS)
deploy/scripts/restore.sh deploy/backups/<stempel> # hanya ke database KOSONG, verifikasi checksum
```

- Jadwalkan `backup.sh` harian (cron) dan salin folder backup ke luar server. Backup berisi data pribadi pelanggan: simpan terenkripsi, akses terbatas.
- Uji restore ke server kosong setiap kuartal.
- Dengan `STORAGE_DRIVER=local`, berkas unggahan (bukti bayar, Pustaka Media) ikut backup sebagai `uploads.tar.gz`. Dengan `STORAGE_DRIVER=r2` berkas ada di R2 dan tidak ikut backup ini; aktifkan versioning atau salinan di sisi R2.

## Rollback

Migrasi **tidak pernah** di-rollback dengan perintah `down` di produksi (bisa menghapus kolom atau data). Bila upgrade gagal:

1. `docker compose -p arunika -f deploy/compose.release.yml --env-file deploy/.env down` (tanpa `-v`).
2. Checkout tag versi lama dan set `ARUNIKA_VERSION` lama di `deploy/.env`.
3. Bila skema sudah berubah, pulihkan backup sebelum upgrade ke database kosong baru dengan `restore.sh`, lalu `up -d`.
4. Transaksi yang masuk setelah waktu backup harus dicatat ulang manual; catat jam backup sebelum upgrade.

## Gejala dan pemeriksaan

| Gejala                  | Periksa                                                                                |
| ----------------------- | -------------------------------------------------------------------------------------- |
| Situs tidak bisa dibuka | `docker compose ... ps`; `smoke.sh`; sertifikat (`TLS_MODE`, DNS, mode SSL Cloudflare) |
| `/readyz` membalas 503  | Database belum sehat: `docker compose ... logs postgres`; cek `DB_*` di `deploy/.env`  |
| Aplikasi restart terus  | `docker compose ... logs app`; kemungkinan migrasi gagal (log "Migrasi gagal")         |

Log aplikasi: `docker compose -p arunika -f deploy/compose.release.yml --env-file deploy/.env logs -f app`.
