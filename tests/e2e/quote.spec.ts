/** Request a Quote Private Trip: pelanggan mengirim permintaan, staf melihatnya di dashboard. */
import { dismissConsent, expect, test } from './fixtures';

const isoDay = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

test('permintaan Private Trip terkirim dan muncul di dashboard', async ({ page, staff }) => {
  await page.goto('/private-trip/request');
  await dismissConsent(page);

  // Langkah 1 kosong tidak boleh lanjut.
  await page.locator('[data-pr-next]').first().click();
  await expect(page.locator('input[name="nama"]')).toBeHidden();

  await page.locator('#pr-tujuan').fill('Bromo');
  await page.locator('[data-pr-add]').click();
  await page.locator('#pr-tanggal').fill(isoDay(60));
  // Layar lebar memakai daftar pilihan, ponsel memakai tombol pilihan.
  const select = page.locator('#pr-durasi');
  if (await select.isVisible()) await select.selectOption({ index: 1 });
  else await page.locator('[data-pr-dur] label').first().click();
  await page.locator('[data-pr-next]').first().click();

  await page.locator('input[name="nama"]').fill('Pemohon Uji');
  await page.locator('input[name="email"]').fill('pemohon-e2e@uji.example');
  await page.locator('input[name="email2"]').fill('pemohon-e2e@uji.example');
  await page.locator('input[name="telepon"]').fill('81200000001');
  await page.locator('[data-pr-submit]').click();

  await expect(page).toHaveURL(/\/private-trip\/request\/konfirmasi/);
  const code = /RQ-\d{4}-\d{4}/.exec(await page.locator('body').innerText())?.[0];
  expect(code).toBeTruthy();

  await staff.goto('/dashboard/request');
  await expect(staff.locator('main')).toContainText(code!);
});
