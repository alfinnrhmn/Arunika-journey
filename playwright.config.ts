/**
 * Uji e2e alur utama terhadap BUILD PRODUKSI (`npm run build` dulu) dan database khusus yang dikosongkan tiap
 * putaran. Server uji menegakkan CSP. Di Windows memakai Edge yang terpasang (tanpa unduhan peramban) dan berkas
 * sementara disimpan di folder proyek.
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { defineConfig } from '@playwright/test';
import { BASE_URL, PORT, e2eDatabaseUrl, statePath } from './tests/e2e/env';

if (process.platform === 'win32') {
  const tmp = path.resolve('.e2e/tmp');
  mkdirSync(tmp, { recursive: true });
  process.env.TEMP = process.env.TMP = tmp;
}

export default defineConfig({
  testDir: './tests/e2e',
  // Tes berbagi satu database (kursi, kode booking, sesi): jalankan berurutan.
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  reporter: process.env.CI ? [['list'], ['github']] : 'list',
  globalSetup: './tests/e2e/global-setup.ts',
  use: {
    baseURL: BASE_URL,
    channel: process.env.E2E_CHANNEL || (process.platform === 'win32' ? 'msedge' : undefined),
    locale: 'id-ID',
    timezoneId: 'Asia/Jakarta',
    // Jejak memuat isian form (data uji) dan hanya disimpan lokal bila gagal.
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'masuk', testMatch: /auth\.setup\.ts/ },
    {
      name: 'desktop',
      testMatch: /.*\.spec\.ts/,
      dependencies: ['masuk'],
      use: { viewport: { width: 1440, height: 900 } },
    },
    // Ponsel dan tablet diemulasikan di Chromium/Edge (tanpa mengunduh WebKit). Staf memakai ukuran project juga.
    {
      name: 'ponsel',
      testMatch: /(booking|dashboard|quote|publik)\.spec\.ts/,
      dependencies: ['masuk'],
      use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
    },
    {
      name: 'tablet',
      testMatch: /(dashboard|publik)\.spec\.ts/,
      dependencies: ['masuk'],
      use: { viewport: { width: 810, height: 1080 }, hasTouch: true },
    },
  ],
  webServer: {
    command: 'node dist/server/entry.mjs',
    url: `${BASE_URL}/healthz`,
    reuseExistingServer: false,
    // Menimpa nilai dari .env: server uji tidak boleh menyentuh database, email, atau penyimpanan sungguhan.
    env: {
      PORT: String(PORT),
      HOST: '127.0.0.1',
      DATABASE_URL: e2eDatabaseUrl(),
      PUBLIC_SITE_URL: BASE_URL,
      BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
      EMAIL_TRANSPORT: 'dummy',
      STORAGE_DRIVER: 'local',
      UPLOAD_DIR: statePath('uploads'),
      MEDIA_DIR: statePath('uploads/public'),
      PUBLIC_MEDIA_BASE: '',
      TURNSTILE_SITE: '',
      TURNSTILE_SECRET: '',
      CSP_MODE: 'enforce',
    },
  },
});
