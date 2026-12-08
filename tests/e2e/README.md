# Uji e2e (Playwright)

Menguji alur utama terhadap **build produksi** dengan Content-Security-Policy ditegakkan: booking Open Trip sampai
Confirmed, Request a Quote, masuk dashboard dengan 2FA, izin Owner, header keamanan, serta penelusuran halaman publik dan menu
dashboard (gagal bila ada pelanggaran CSP, galat JavaScript, atau halaman publik tanpa satu `<main>`).

```bash
docker compose up -d --wait postgres
npm run build
npm run test:e2e
```

- Database `arunika_e2e_test` dibuat otomatis dan **dikosongkan setiap putaran** (namanya wajib mengandung `test`).
  Database lain: isi `E2E_DATABASE_URL`.
- Windows memakai Edge yang sudah terpasang. Di Linux: `npx playwright install --with-deps chromium` sekali.
- Jejak kegagalan ada di `test-results/` (`npx playwright show-trace <berkas.zip>`); folder itu dan `.e2e/` tidak
  di-commit.
- Dijalankan menjelang rilis, bukan untuk setiap perubahan kecil. CI menjalankannya pada PR ke `main`, pemicu manual,
  atau bila berkas e2e/dependensi berubah.
