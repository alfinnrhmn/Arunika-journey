/** Semua kolom tanggal tampil dd/mm/yyyy (tanggal + jam: dd/mm/yyyy hh:mm, bulan: mm/yyyy), nilai kirim tetap ISO. */
import { dismissConsent, expect, test } from './fixtures';

test('Jadwalkan terbit: tanggal dan jam bertopeng dd/mm/yyyy hh:mm, nilai kirim ISO', async ({
  staff: page,
}) => {
  await page.goto('/dashboard/journal/baru');
  const text = page.locator('#jadwal-tampil');
  await expect(text).toHaveAttribute('placeholder', 'dd/mm/yyyy hh:mm');
  await text.fill('251220300830');
  await expect(text).toHaveValue('25/12/2030 08:30');
  await expect(page.locator('#jadwal')).toHaveValue('2030-12-25T08:30');
  // Jam tidak sah tidak dikirim.
  await text.fill('251220302500');
  await expect(text).toHaveValue('25/12/2030 25:00');
  await expect(page.locator('#jadwal')).toHaveValue('');
  // Label tetap menunjuk ke kolom yang terlihat.
  await page.getByLabel('Jadwalkan terbit (WIB)').fill('010120310900');
  await expect(page.locator('#jadwal')).toHaveValue('2031-01-01T09:00');
});

test('Filter bulan Reservasi: mm/yyyy, otomatis menyaring', async ({ staff: page }) => {
  await page.goto('/dashboard/reservasi');
  const text = page.locator('#bulan-tampil');
  await expect(text).toHaveAttribute('placeholder', 'mm/yyyy');
  await text.fill('122026');
  await expect(page).toHaveURL(/bulan=2026-12/);
  await expect(page.locator('#bulan-tampil')).toHaveValue('12/2026');
});

test('Form Request Private Trip (publik): tanggal dd/mm/yyyy, nilai ISO terbaca formulir', async ({
  page,
}) => {
  await page.goto('/private-trip/request');
  await dismissConsent(page);
  const text = page.locator('#pr-tanggal-tampil');
  await expect(text).toHaveAttribute('placeholder', 'dd/mm/yyyy');
  await text.fill('01012035');
  await expect(text).toHaveValue('01/01/2035');
  await expect(page.locator('#pr-tanggal')).toHaveValue('2035-01-01');
});
