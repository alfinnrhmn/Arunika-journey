/**
 * Transisi halaman Astro (ClientRouter) di dashboard: pindah halaman tidak memuat ulang peramban, dan skrip tiap
 * halaman tetap hidup pada halaman yang dibuka lewat transisi (skrip modul hanya dimuat sekali, jadi tiap skrip
 * memakai onPage). Gagal bila ada pelanggaran CSP atau galat JavaScript (dipantau fixtures).
 */
import { expect, test } from './fixtures';

test('pindah halaman tanpa muat ulang, skrip halaman tetap hidup', async ({ staff }) => {
  await staff.goto('/dashboard');
  // Penanda di window: hilang bila peramban memuat ulang halaman.
  await staff.evaluate(() => ((window as unknown as { __spa: number }).__spa = 1));
  const alive = () => staff.evaluate(() => (window as unknown as { __spa?: number }).__spa);

  await staff
    .getByRole('navigation', { name: 'Menu utama' })
    .getByRole('link', { name: /Jadwal dan Kuota/ })
    .click();
  await expect(staff).toHaveURL(/\/dashboard\/jadwal$/);
  await expect(staff.locator('main h1')).toBeVisible();
  expect(await alive()).toBe(1);

  // Halaman yang skripnya baru dimuat saat transisi: kolom tanggal bertopeng dan pratinjau jadwal bekerja.
  await staff.locator('a[href="/dashboard/jadwal/baru"]').first().click();
  await expect(staff).toHaveURL(/\/dashboard\/jadwal\/baru/);
  await expect(staff.locator('.d-date').first()).toBeVisible();
  await expect(staff.locator('[data-preview]')).toContainText('Pilih paket dan tanggal');
  expect(await alive()).toBe(1);

  // Kembali ke halaman sebelumnya dan buka halaman lain: skrip yang sudah dimuat berjalan lagi pada DOM baru.
  await staff.goBack();
  await expect(staff).toHaveURL(/\/dashboard\/jadwal$/);
  await staff.locator('a[href="/dashboard/jadwal/baru"]').first().click();
  await expect(staff.locator('.d-date').first()).toBeVisible();
  expect(await alive()).toBe(1);
  await staff.locator('.d-date input[type="text"]').first().fill('01012030');
  await expect(staff.locator('.d-date input[type="text"]').first()).toHaveValue('01/01/2030');

  // Halaman Pengaturan: skripnya (tambah rekening) hidup pada halaman hasil transisi.
  await staff
    .getByRole('navigation', { name: 'Menu utama' })
    .getByRole('link', { name: /Pengaturan/ })
    .click();
  await expect(staff).toHaveURL(/\/dashboard\/pengaturan/);
  await expect(staff.locator('[data-js-only][hidden]')).toHaveCount(0);
  expect(await alive()).toBe(1);
});

test('form POST (simpan Pengaturan) ikut transisi dan hasilnya tampil', async ({ staff }) => {
  await staff.goto('/dashboard/pengaturan');
  await staff.evaluate(() => ((window as unknown as { __spa: number }).__spa = 1));
  await staff
    .getByRole('button', { name: /Simpan (perubahan|sekarang)/ })
    .first()
    .click();
  await expect(staff.locator('main h1').first()).toBeVisible();
  // Tidak ada muat ulang peramban: penanda di window masih ada setelah POST dan pengalihan 303.
  await expect
    .poll(() => staff.evaluate(() => (window as unknown as { __spa?: number }).__spa))
    .toBe(1);
  await expect(staff).toHaveURL(/\/dashboard\/pengaturan/);
});
