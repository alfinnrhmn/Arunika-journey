# Audit dan rencana deploy ke Cloudflare

Dibuat 2026-11-28 atas kode di commit `74d97f0` (branch `dev`). Tujuan: bila seluruh fitur (terutama dashboard dan backend) selesai, tim bisa langsung lanjut ke tahap produksi tanpa mengulang riset. Dokumen ini publik: **jangan menulis rahasia, token, URL internal, atau data pelanggan di sini.**

## 1. Ketentuan yang dipakai sebagai dasar

1. Biaya nol (studi kasus). Layanan berbayar hanya boleh disebut sebagai opsi, bukan asumsi.
2. Target hosting yang diminta lead: **Cloudflare**.
3. Dashboard dan backend belum selesai, jadi rencana harus bisa dikerjakan bertahap dan aman bila rilis dilakukan sebelum semuanya lengkap.
4. Repo publik: foto, dokumen klien, `.env`, dan rahasia tidak masuk Git (lihat `.gitignore`).
5. Aturan teknis di `AGENTS.md` tetap berlaku (harga dan kuota dihitung di server, migrasi hanya maju, dan seterusnya).

Bila ada ketentuan lain (anggaran, domain, lokasi data), perbarui bagian ini lebih dulu.

## 2. Kesimpulan singkat

**Aplikasi ini belum bisa di-deploy ke Cloudflare apa adanya.** Ia dibangun sebagai server Node (`output: 'server'`, `@astrojs/node`) dengan Postgres lewat koneksi TCP. Rancangan rilis yang ada di folder `deploy/` adalah **VPS + Docker Compose**; Cloudflare di situ hanya berada di depan (CDN, Turnstile).

Cloudflare bisa dipakai, tetapi butuh perubahan kode dan ada **satu risiko yang menentukan di paket gratis: batas CPU 10 ms per permintaan** (lihat 4.1). Karena itu rekomendasinya bertahap, dengan titik keputusan di tengah (bagian 6).

## 3. Pages atau Workers

- Dokumentasi resmi Cloudflare menyebut SSR (halaman yang dirender server) bisa dijalankan di **Workers dan Pages**. Cloudflare menyarankan **Workers dengan static assets** untuk proyek baru, dan panduan Astro terbarunya memakai Workers.
- Pages **tidak terbukti dihentikan** dari hasil pencarian, jadi jangan menyebutnya "deprecated" sebelum diverifikasi.
- **Rekomendasi: Workers dengan static assets.** Alasan praktis: Cron Trigger (untuk melepas hold kedaluwarsa) hanya untuk Workers, dan adaptornya `@astrojs/cloudflare` sama untuk keduanya. Di dashboard Cloudflare keduanya muncul di menu yang sama ("Workers & Pages"), jadi istilah lead "Pages" tetap bisa dipakai bicara.

## 4. Hasil audit: apa yang bentrok dengan Cloudflare

Status: **Blokir** = tanpa perubahan tidak jalan. **Risiko** = mungkin jalan, perlu diukur. **Aman** = tidak perlu diubah.

| #    | Temuan di kode                                                                                         | Status                           | Penjelasan dan arah perbaikan                                                                                                                                                                                                                                                                                                                         | Usaha   |
| ---- | ------------------------------------------------------------------------------------------------------ | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| 4.1  | `src/server/auth/auth.ts`: sandi di-hash scrypt (bawaan Better Auth)                                   | **Risiko tinggi (paket gratis)** | Workers Free membatasi **10 ms CPU per permintaan** (waktu menunggu jaringan/DB tidak dihitung). Hash sandi sengaja mahal dan banyak laporan komunitas menyebutnya melewati batas, bahkan di beberapa paket berbayar. Login dashboard bisa gagal. Jangan melemahkan hash demi muat di batas. Pilihan: Workers Paid, atau ukur dulu (bagian 6, spike). | Ukur: S |
| 4.2  | `src/server/db/index.ts`: `Pool` dari `pg` dibuat sekali di tingkat modul                              | **Blokir**                       | Workers melarang memakai objek koneksi lintas permintaan. Klien database harus dibuat **per permintaan** (idealnya lewat Hyperdrive). `src/server/auth/auth.ts` juga menyimpan instance Better Auth yang menempel pada db pertama; harus dibuat per permintaan.                                                                                       | M       |
| 4.3  | `src/server/storage.ts`: unggahan bukti bayar ke disk (`node:fs`, `./uploads`)                         | **Blokir**                       | Workers tidak punya disk tetap. Antarmuka `ObjectStorage` sudah dibuat kecil untuk diganti: tulis implementasi **R2**. Berkas tetap hanya dibaca lewat rute yang memeriksa izin (aturan lama tidak berubah). `Buffer` di `pesanan/[code]/bukti.ts` perlu dicek (butuh `nodejs_compat`).                                                               | M       |
| 4.4  | `src/server/rate-limit.ts`: pembatas laju di memori proses                                             | **Blokir (fungsional)**          | Di Workers ada banyak isolate dan memorinya tidak bertahan, jadi pembatas hampir tidak bekerja. Ganti ke tabel Postgres (sesuai catatan di berkasnya) atau fitur rate limiting Cloudflare. KV gratis hanya 1.000 tulis per hari, terlalu kecil. Melindungi login, Cek Status, dan unggah bukti.                                                       | M       |
| 4.5  | `entrypoint.sh` menjalankan `scripts/migrate.mjs` saat container start                                 | **Blokir**                       | Worker tidak punya "saat start". Migrasi harus langkah terpisah di CI atau manual dari laptop, **sebelum** kode baru aktif.                                                                                                                                                                                                                           | S       |
| 4.6  | `src/features/booking/housekeeping.ts`: `maybeHousekeep` oportunistik (30 dtk, state di modul)         | **Risiko**                       | Tetap jalan per isolate, tetapi tidak andal. Gantikan atau lengkapi dengan **Cron Trigger** yang memanggil `expireHolds` (bagian 5). `pg-boss` tidak dipakai di kode saat ini dan tidak bisa berjalan di Workers.                                                                                                                                     | S       |
| 4.7  | `process.env` dipakai di `middleware.ts`, `auth.ts`, `db/index.ts`, `booking/http.ts`                  | **Risiko**                       | Bisa jalan dengan flag `nodejs_compat` dan tanggal kompatibilitas baru, tetapi lebih aman memakai `astro:env/server` (skemanya sudah ada di `astro.config.mjs`). **Perlu diverifikasi** di dokumentasi adaptor.                                                                                                                                       | S       |
| 4.8  | `node:crypto` (`randomBytes`, `createHash`, `randomUUID`) di booking dan id                            | Aman dengan flag                 | Didukung di Workers dengan `nodejs_compat`.                                                                                                                                                                                                                                                                                                           | -       |
| 4.9  | Foto: `public/foto/` (65 berkas, 6,6 MB) **tidak ada di Git**                                          | **Blokir untuk build dari Git**  | Build di Cloudflare tidak punya foto. **Selesai 2026-12-04:** `npm run media:upload-foto` mengunggah foto ke wadah media (R2), `foto()`/`mediaUrl()` memakai `PUBLIC_MEDIA_BASE` bila terisi, rute `/foto/...` membaca wadah bila berkas statis tidak ada.                                                                                            | S       |
| 4.10 | `sharp` ada di dependensi, tetapi `astro:assets`/`<Image>` tidak dipakai                               | Aman                             | Tidak dipakai di kode. Hapus dependensi atau atur layanan gambar adaptor agar build tidak menarik `sharp` ke bundel.                                                                                                                                                                                                                                  | S       |
| 4.11 | Ukuran bundel (`better-auth`, `drizzle-orm`, `pg`, `zod`, `preact`, runtime Astro)                     | **Risiko (paket gratis)**        | Batas Workers Free: **3 MB setelah gzip**. Belum diukur. Ukur dengan `wrangler deploy --dry-run --outdir`.                                                                                                                                                                                                                                            | Ukur: S |
| 4.12 | `advanced.ipAddress.ipAddressHeaders: ['x-forwarded-for']` di `auth.ts`; IP dari `Astro.clientAddress` | Perlu disesuaikan                | Di balik Cloudflare IP asli ada di `CF-Connecting-IP`. Pastikan pembatas laju memakai IP yang benar dan tidak bisa dipalsukan klien.                                                                                                                                                                                                                  | S       |
| 4.13 | `security.checkOrigin`, cek asal di middleware, dan `PUBLIC_SITE_URL`                                  | **Risiko**                       | Cek asal membandingkan dengan URL situs. Tiap lingkungan (staging, preview, produksi) harus punya `PUBLIC_SITE_URL` sendiri, kalau tidak login dan form ditolak 403. Cookie sesi aman (`Secure`) wajib HTTPS.                                                                                                                                         | S       |
| 4.14 | Lenis, GSAP, parallax, Preact                                                                          | Aman                             | Jalan di browser, tidak tergantung server.                                                                                                                                                                                                                                                                                                            | -       |
| 4.15 | Skrip `npm run user:create`, `user:reset-2fa`, `db:seed`                                               | Aman                             | Dijalankan dari laptop terhadap database lewat `DATABASE_URL`; tidak ikut di-deploy. Pastikan koneksi ke database cloud diizinkan.                                                                                                                                                                                                                    | -       |
| 4.16 | Sesi Astro (`Enabling sessions with filesystem storage` di log)                                        | Aman                             | Kode tidak memakai `Astro.session`; autentikasi memakai tabel Better Auth. Adaptor Cloudflare menyediakan KV untuk sesi Astro, tidak perlu dikonfigurasi bila tidak dipakai.                                                                                                                                                                          | -       |

Catatan: tes integrasi tetap berjalan di Node terhadap Postgres uji. Jangan diubah ke runtime Workers.

## 5. Arsitektur target di Cloudflare (gratis)

```
Browser ─► Cloudflare ─► Worker (Astro SSR + static assets)
                           ├─► Postgres gratis lewat Hyperdrive atau koneksi TCP
                           ├─► R2: bukti bayar (privat) dan foto situs (publik)
                           └─► Cron Trigger: expireHolds secara berkala
```

- **Database:** Postgres cloud gratis, mis. Neon (512 MB menurut ringkasan pencarian, **belum diverifikasi**). Satu database/branch per lingkungan. Driver `pg` memang direkomendasikan Cloudflare untuk Workers; butuh `nodejs_compat` dan `pg` versi terbaru (di atas 8.16.3 menurut dokumentasi).
- **Hyperdrive:** apakah tersedia di paket gratis **saling bertentangan** di sumber yang ditemukan. Verifikasi di halaman harga Cloudflare. Tanpa Hyperdrive, Workers bisa menyambung langsung lewat TCP, dengan batas koneksi bersamaan.
- **R2:** bukti bayar di bucket **privat** (hanya via rute ber-izin), foto di bucket publik. Kuota gratis R2 (kira-kira 10 GB) **belum diverifikasi**.
- **Cron Trigger:** paket gratis dibatasi 5 trigger dan 10 ms CPU per eksekusi; menunggu database tidak dihitung.
- **Turnstile:** gratis; dipasang di form publik (booking, Request a Quote, Cek Status) sesuai rancangan awal.
- **Dashboard:** batasi akses dengan Cloudflare Access selama belum siap produksi (cek ketentuan paket gratisnya).

### Jaga dua jalur deploy tetap hidup

Folder `deploy/` (VPS + Docker) sudah teruji dan tidak boleh rusak oleh persiapan Cloudflare. Gunakan satu variabel (mis. `DEPLOY_TARGET=cloudflare|node`) di `astro.config.mjs` untuk memilih adaptor, dan jangan menghapus `@astrojs/node` sebelum jalur Cloudflare terbukti.

## 6. Rencana bertahap

**Tahap 0: Keputusan (tanpa kode).** Lihat bagian 8. Bila lead mengubah target ke VPS, bagian 4 sebagian besar tidak perlu dikerjakan.

**Tahap 1: Spike satu hari (ukur dulu sebelum refactor).**

1. Cabang `chore/cloudflare-spike`, pasang `@astrojs/cloudflare` (rilis minimal 7 hari, versi dikunci).
2. Build lalu `wrangler deploy --dry-run --outdir` → catat ukuran bundel gzip (batas 3 MB, 4.11).
3. Deploy ke `*.workers.dev` dengan database gratis berisi **data contoh**; coba login Owner dan lihat `wrangler tail` untuk waktu CPU (4.1).
4. Catat hasil di bagian 9. **Titik keputusan:**
   - login dan bundel lolos → lanjut paket gratis;
   - login melewati 10 ms → pilih: Workers Paid, atau jalur VPS untuk bagian dashboard.

**Tahap 2: Refactor Workers** (urut): 4.2 klien DB per permintaan, 4.7 env, 4.5 migrasi di CI, 4.3 R2, 4.4 pembatas laju di Postgres, 4.9 foto dari R2, 4.12/4.13 IP dan asal, 4.6 cron. Setiap langkah punya tes dan lolos `npm run check`, `npm run lint`, `npm test`, `npm run test:integration` (sesuai tabel pemeriksaan di `AGENTS.md`).

**Tahap 3: Staging.** Branch `dev` → Worker staging (`*.workers.dev`), database staging terpisah, `PUBLIC_SITE_URL` staging, data uji, akses dashboard dibatasi.

**Tahap 4: Produksi.** Branch `main` → Worker produksi, domain sendiri, database produksi terpisah, Access untuk dashboard, Turnstile aktif, jadwal backup (lihat 7), pemeriksaan di bagian 7 semuanya hijau.

### Alur kerja sehari-hari

```
feat/fix → PR ke dev → CI hijau → merge dev → deploy otomatis ke STAGING
dev → PR ke main (oleh pemilik) → CI hijau → deploy PRODUKSI
Perubahan skema: migrasi dijalankan lebih dulu, kode baru menyusul (kode lama harus tetap jalan di skema baru)
```

Fitur yang belum selesai di dashboard tetap tampil "segera" atau disembunyikan; jangan dibuka di produksi sampai ada backend dan izinnya (aturan izin dicek di server, bukan hanya menyembunyikan menu).

## 7. Daftar periksa sebelum produksi

- [ ] Keputusan Workers/Paid/VPS final dan terdokumentasi di bagian 9.
- [ ] Semua temuan **Blokir** di bagian 4 selesai dan teruji.
- [ ] Bundel di bawah batas paket yang dipilih; waktu CPU login terukur.
- [ ] `PUBLIC_SITE_URL`, `DATABASE_URL`, `BETTER_AUTH_SECRET` (min. 32 karakter), kunci R2, kunci Turnstile diisi sebagai **secret Cloudflare**, bukan di repo.
- [ ] Foto sudah di R2 dan `PUBLIC_MEDIA_BASE` terisi; tidak ada gambar rusak.
- [ ] Akun Owner pertama dibuat pemilik lewat `npm run user:create`; 2FA aktif.
- [ ] Keputusan gateway pembayaran (atau tetap transfer manual) dan penyedia email (saat ini `EMAIL_TRANSPORT=dummy`: antrean `outbox` ditandai terkirim tanpa mengirim; ganti ke `resend` + `EMAIL_API_KEY`/`EMAIL_FROM` saat penyedia dipilih).
- [ ] Profil usaha `src/content/business.ts` diganti data asli (identitas, WhatsApp, rekening bawaan), rekening di Pengaturan (`manual_accounts`) diisi Owner, dan angka kebijakan batal ditinjau.
- [ ] Backup database terjadwal dan **uji restore** (migrasi tidak pernah di-"down" di produksi; pemulihan memakai backup). Cek kebijakan retensi database gratis yang dipilih.
- [ ] Turnstile di form publik; dashboard di belakang Access. Header keamanan (CSP, HSTS, nosniff, dan lainnya) sudah dipasang aplikasi (`src/server/csp.ts`, `src/server/security-headers.ts`), jadi cukup pastikan `PUBLIC_SITE_URL` berawalan `https://`. Berkas statis tidak melewati aplikasi: di Workers static assets tambahkan header-nya lewat `public/_headers`.
- [ ] Pemantauan galat dan log; peringatan saat mendekati kuota gratis (100.000 permintaan per hari di Workers Free, galat 1027 bila lewat).
- [ ] `npm audit` tanpa `--force`; dependensi baru berumur minimal 7 hari.
- [ ] Uji tablet dan mobile secara visual, uji e2e, dan uji beban ringan pada alur booking (hold kuota atomik).

## 8. Keputusan yang perlu dari lead dan pemilik

1. Target akhir: seluruh aplikasi di Cloudflare, atau hanya demo/staging di Cloudflare dan produksi tetap di VPS (rancangan `deploy/`)?
2. Bila di Cloudflare: bersedia memakai Workers Paid (biaya kecil per bulan, harga **verifikasi di halaman harga**) bila login tidak muat di batas gratis?
3. Database Postgres mana (Neon, Supabase, atau lainnya) dan siapa pemilik akunnya?
4. Domain produksi dan siapa yang mengelola DNS.
5. Penyedia email dan gateway pembayaran.
6. Cara membawa foto ke R2 (siapa yang mengunggah dan dari sumber mana).

## 9. Catatan hasil spike (isi saat dikerjakan)

| Hal                        | Hasil              | Tanggal |
| -------------------------- | ------------------ | ------- |
| Ukuran bundel (gzip)       | belum diukur       |         |
| CPU login Owner (ms)       | belum diukur       |         |
| Hyperdrive di paket gratis | belum diverifikasi |         |
| Kuota R2 gratis            | belum diverifikasi |         |
| Keputusan akhir            | belum              |         |

## 10. Sumber (dibaca 2026-11-28)

Ringkasan berasal dari hasil pencarian web, bukan pembacaan halaman resmi satu per satu; **verifikasi angka di halaman resmi sebelum memutuskan.**

- Batas Workers (CPU 10 ms, bundel 3 MB gzip, 100.000 permintaan/hari, 50 subrequest, Cron Trigger): https://developers.cloudflare.com/workers/platform/limits
- Workers vs Pages dan static assets: https://developers.cloudflare.com/workers/static-assets/compatibility-matrix
- Panduan Astro di Workers: https://developers.cloudflare.com/workers/framework-guides/web-apps/astro
- Hyperdrive dengan node-postgres: https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/postgres-drivers-and-libraries/node-postgres
- Panduan Better Auth di Cloudflare: https://better-auth.com/docs/guides/cloudflare
- Batas KV: https://developers.cloudflare.com/kv/platform/limits
- Harga Workers: https://developers.cloudflare.com/workers/platform/pricing/
