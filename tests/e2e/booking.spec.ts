/** Alur uang utama: pelanggan memesan Open Trip dan mengunggah bukti DP, staf menyetujui, booking Confirmed. */
import { readState } from './env';
import { dismissConsent, expect, test } from './fixtures';

/** PNG 1x1 yang sah, sebagai bukti transfer tiruan. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

test('booking Open Trip sampai Confirmed setelah staf menyetujui DP', async ({ page, staff }) => {
  const { tripSlug, scheduleId } = readState();

  await page.goto(`/booking/${tripSlug}/jadwal`);
  await dismissConsent(page);
  await page.locator(`input[name="jadwal"][value="${scheduleId}"]`).check({ force: true });
  await page.getByRole('button', { name: 'Lanjut ke data pemesan' }).click();

  await expect(page).toHaveURL(/\/booking\/[^/]+\/data/);
  await page.locator('#f-nama').fill('Pelanggan Uji');
  await page.locator('#f-wa').fill('081200000000');
  await page.locator('#f-email').fill('pelanggan-e2e@uji.example');
  // "Peserta 1 sama dengan pemesan" aktif bawaan: namanya mengikuti data pemesan.
  await expect(page.locator('#f-p0-nama')).toHaveValue('Pelanggan Uji');
  await page.locator('#f-p1-nama').fill('Teman Uji');
  await page.locator('#f-setuju').check();
  await page.getByRole('button', { name: 'Lanjut ke pembayaran' }).click();

  // Harga dihitung server: 2 x Rp1.250.000, DP 30%.
  await expect(page).toHaveURL(/\/booking\/[^/]+\/bayar/);
  await page.getByRole('button', { name: /Bayar DP Rp\s?750\.000/ }).click();

  await expect(page).toHaveURL(/\/pesanan\/ARJ-\d{4}-\d{4}/);
  const code = /ARJ-\d{4}-\d{4}/.exec(page.url())![0];
  const orderPath = new URL(page.url()).pathname;
  await page.locator('input[type="file"][name="bukti"]').first().setInputFiles({
    name: 'bukti.png',
    mimeType: 'image/png',
    buffer: PNG,
  });
  await page.getByRole('button', { name: 'Kirim bukti transfer' }).first().click();
  await expect(page.locator('main')).toContainText(/verifikasi/i);
  await expect(page.locator('main')).not.toContainText('Confirmed ·');

  await staff.goto('/dashboard/pembayaran?tab=verifikasi');
  await staff
    .getByRole('row', { name: new RegExp(code) })
    .getByRole('link')
    .first()
    .click();
  staff.once('dialog', (d) => void d.accept());
  await staff.getByRole('button', { name: 'Verifikasi pembayaran' }).click();
  await expect(staff.getByRole('status').filter({ hasText: /disetujui/i })).toBeVisible();

  await staff.goto(`/dashboard/reservasi?q=${code}`);
  await expect(staff.getByRole('row', { name: new RegExp(code) })).toContainText('Confirmed');

  await page.goto(orderPath);
  await expect(page.locator('main')).toContainText(/Confirmed|terkonfirmasi/i);

  // Cek Status dari perangkat baru (tanpa cookie akses): kode, email, DAN empat digit WhatsApp wajib cocok.
  await page.context().clearCookies();
  await page.goto('/cek-status');
  await page.locator('#kode').fill(code);
  await page.locator('#email').fill('pelanggan-e2e@uji.example');
  await page.getByRole('button', { name: 'Cek status' }).click();
  await expect(page.getByRole('alert').filter({ hasText: /empat digit/i })).toBeVisible();
  await page.locator('#digits').fill('1234');
  await page.getByRole('button', { name: 'Cek status' }).click();
  await expect(page.getByRole('alert').filter({ hasText: /tidak cocok/i })).toBeVisible();
  await page.locator('#digits').fill('0000');
  await page.getByRole('button', { name: 'Cek status' }).click();
  await expect(page).toHaveURL(new RegExp(`/pesanan/${code}`));
});

test('data peserta yang kurang ditolak server dan isian dipertahankan', async ({ page }) => {
  const { tripSlug, scheduleId } = readState();
  await page.goto(`/booking/${tripSlug}/jadwal`);
  await dismissConsent(page);
  await page.locator(`input[name="jadwal"][value="${scheduleId}"]`).check({ force: true });
  await page.getByRole('button', { name: 'Lanjut ke data pemesan' }).click();
  await page.locator('#f-nama').fill('Hanya Nama');
  await page.getByRole('button', { name: 'Lanjut ke pembayaran' }).click();
  await expect(page).toHaveURL(/\/booking\/[^/]+\/data/);
  await expect(page.getByRole('alert')).toContainText(/perlu dilengkapi/);
  await expect(page.locator('#f-nama')).toHaveValue('Hanya Nama');
  // Tanpa data lengkap, langkah bayar tidak bisa dibuka langsung.
  await page.goto(`/booking/${tripSlug}/bayar`);
  await expect(page).toHaveURL(/\/booking\/[^/]+\/data/);
});
