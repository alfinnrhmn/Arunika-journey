/**
 * Private Trip dari ujung ke ujung: penyusun proposal menandai bagian yang kurang dan bisa menambah/menghapus baris,
 * pelanggan menyetujui, staf membuat booking dan tagihan DP, lalu Cek Status pelanggan menunjukkan cara bayar dan
 * membuka halaman pembayaran.
 */
import { dismissConsent, expect, test } from './fixtures';

const isoDay = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

test('Private Trip: editor proposal (tanda merah, tambah/hapus baris), lalu Cek Status menuntun bayar DP', async ({
  page,
  staff,
}) => {
  test.setTimeout(120_000);
  await page.goto('/private-trip/request');
  await dismissConsent(page);
  await page.locator('#pr-tujuan').fill('Yogyakarta');
  await page.locator('[data-pr-add]').click();
  await page.locator('#pr-tanggal').fill(isoDay(60));
  const select = page.locator('#pr-durasi');
  if (await select.isVisible()) await select.selectOption({ index: 2 });
  else await page.locator('[data-pr-dur] label').first().click();
  await page.locator('[data-pr-next]').first().click();
  await page.locator('input[name="nama"]').fill('Pemohon Uji');
  await page.locator('input[name="email"]').fill('pemohon-e2e@uji.example');
  await page.locator('input[name="email2"]').fill('pemohon-e2e@uji.example');
  await page.locator('input[name="telepon"]').fill('81200000001');
  await page.locator('[data-pr-submit]').click();
  await expect(page).toHaveURL(/konfirmasi/);
  const code = /RQ-\d{4}-\d{4}/.exec(await page.locator('body').innerText())![0];

  await staff.goto('/dashboard/request');
  // Baris permintaan yang baru (papan memuat nama pemohon sebagai tautan, kode sebagai teks di barisnya).
  await staff
    .getByRole('listitem')
    .filter({ hasText: code })
    .getByRole('link', { name: 'Pemohon Uji' })
    .click();
  await staff.getByRole('button', { name: 'Mulai menyusun' }).click();
  await staff.waitForLoadState();
  const url = staff.url().split('?')[0];
  // Mulai menyusun berjalan lewat POST; ulangi sampai status berpindah dan halaman proposal terbuka.
  await expect(async () => {
    await staff.goto(`${url}/proposal`);
    await expect(staff.locator('#judul')).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 30_000 });
  await staff.locator('#judul').fill('Proposal uji');
  await staff.locator('#total').fill('5.000.000');
  await staff.locator('#harga-0-label').fill('Akomodasi');
  await staff.locator('#harga-0-jumlah').fill('1.500.000');
  await staff.getByRole('button', { name: 'Kirim proposal' }).click();
  await expect(staff.locator('.d-flash')).toContainText('ditandai merah');
  // Tanda merah ada di tabel rincian harga, kolom harga final, fasilitas, dan daftar "yang masih kurang" menautkannya.
  await expect(staff.locator('.p-lines[data-bad]')).toBeVisible();
  await expect(staff.locator('#total')).toHaveAttribute('aria-invalid', 'true');
  await expect(staff.locator('#termasuk')).toHaveAttribute('aria-invalid', 'true');
  await expect(staff.locator('.p-miss a[href="#termasuk"]')).toBeVisible();

  // ---- Tambah dan hapus baris (JavaScript aktif) ----
  const days = () => staff.locator('[data-row="day"]').count();
  expect(await days()).toBe(3);
  await staff.getByRole('button', { name: 'Tambah hari' }).click();
  expect(await days()).toBe(4);
  await expect(staff.locator('#hari-3-judul')).toBeVisible();
  await staff.getByRole('button', { name: 'Hapus hari ini' }).nth(3).click();
  expect(await days()).toBe(3);
  await staff.getByRole('button', { name: 'Tambah kegiatan' }).first().click();
  expect(await staff.locator('[data-row="day"]').first().locator('[data-row="item"]').count()).toBe(
    4,
  );
  await staff.getByRole('button', { name: 'Hapus kegiatan 4' }).first().click();
  // rincian harga: hapus baris 2..4, sisakan satu
  for (let i = 0; i < 3; i++)
    await staff.getByRole('button', { name: 'Hapus rincian harga 2' }).click();
  expect(await staff.locator('[data-row="line"]').count()).toBe(1);
  await staff.getByRole('button', { name: 'Tambah rincian' }).click();
  await expect(staff.locator('#harga-1-label')).toBeVisible();
  await staff.getByRole('button', { name: 'Hapus rincian harga 2' }).click();
  await staff.locator('#harga-0-jumlah').fill('5.000.000');
  await staff.locator('#hari-0-judul').fill('Kedatangan');
  await staff.locator('#h-0-k-0-jam').fill('09.00');
  await staff.locator('#h-0-k-0-judul').fill('Jemput di bandara');
  await staff.locator('#termasuk').fill('Transportasi\nPenginapan');
  await staff.getByRole('button', { name: 'Kirim proposal' }).click();
  await expect(staff).toHaveURL(/hasil=proposal-kirim/);

  // ---- Pelanggan: Cek Status, setujui ----
  await page.goto('/cek-status?tab=private');
  await page.locator('input[name="kode"]').fill(code);
  await page.locator('input[name="email"]').fill('pemohon-e2e@uji.example');
  await page.locator('button.cs-go').click();
  await page.getByRole('link', { name: /Tinjau proposal/ }).click();
  await page.locator('input[name="setuju"]').check();
  await page
    .getByRole('button', { name: /Setujui/ })
    .first()
    .click();
  await expect(page.locator('body')).toContainText('disetujui');

  // ---- Staf: buat booking ----
  await staff.goto(url);
  await staff.getByRole('button', { name: 'Buat booking dan tagihan DP' }).click();
  await expect(staff.getByRole('link', { name: 'Buka reservasi' })).toBeVisible();
  await expect(staff.locator('.r-pay-note')).toContainText('Menunggu pelanggan membayar DP');

  // ---- Pelanggan cek status lagi ----
  await page.goto('/cek-status?tab=private');
  await page.locator('input[name="kode"]').fill(code);
  await page.locator('input[name="email"]').fill('pemohon-e2e@uji.example');
  await page.locator('button.cs-go').click();
  await expect(page.locator('body')).toContainText('Cara membayar DP');
  await expect(page.locator('body')).toContainText('Menunggu pembayaran DP Rp 1.500.000');
  await page.getByRole('button', { name: 'Buka halaman pembayaran DP' }).click();
  await expect(page).toHaveURL(/\/pesanan\/ARJ-/);
});
