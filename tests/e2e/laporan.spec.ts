/** Laporan bulanan (Owner): angka tersaji, biaya mengurangi pendapatan bersih, ekspor PDF/Excel/CSV, periode bisa diganti. */
import { expect, test } from './fixtures';

const money = (text: string) => Number(text.replace(/[^\d-]/g, ''));

test('Laporan: gambaran pendapatan dan peringkat trip tersaji; periode bisa diganti', async ({
  staff: page,
}) => {
  await page.goto('/dashboard');
  await page.getByRole('navigation').getByRole('link', { name: 'Laporan' }).click();
  await expect(page).toHaveURL(/\/dashboard\/laporan$/);
  await expect(page.getByRole('heading', { name: 'Laporan', level: 1 })).toBeVisible();
  for (const label of ['Pendapatan kotor', 'Pendapatan bersih', 'Laba kotor', 'Laba bersih']) {
    await expect(page.locator('.d-st .l', { hasText: label })).toBeVisible();
  }
  // Rincian laba rugi (PPN, HPP, tarif) tidak ada di halaman; hanya di berkas ekspor.
  for (const name of ['Tren 6 bulan terakhir', 'Komposisi uang masuk', 'Biaya per kategori']) {
    await expect(page.getByRole('heading', { name })).toBeVisible();
  }
  for (const name of ['Laporan laba rugi', 'PPN', 'Tarif pajak']) {
    await expect(page.getByRole('heading', { name, exact: true })).toHaveCount(0);
  }
  await expect(page.locator('.l-calc')).toHaveCount(0);
  await expect(page.locator('main')).not.toContainText('Sudah dihitung sistem');
  await expect(page.getByRole('heading', { name: 'Per jenis trip' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Trip paling sering di-booking' })).toBeVisible();
  await expect(page.getByRole('row', { name: /Open Trip/ }).first()).toBeVisible();
  await expect(page.getByRole('row', { name: /Private Trip/ }).first()).toBeVisible();

  await expect(page.locator('.l-notes')).toContainText('PPN keluaran');
  await page.goto('/dashboard/laporan?bulan=semua');
  await expect(page.locator('main')).toContainText('Ringkasan Semua waktu');
  await expect(page.locator('#bulan')).toHaveValue('semua');

  await page.goto('/dashboard/laporan?bulan=ngawur<script>');
  await expect(page.locator('main')).not.toContainText('ngawur');
  await expect(page.getByRole('heading', { name: 'Laporan', level: 1 })).toBeVisible();
});

test('Biaya HPP yang dicatat langsung mengurangi laba kotor dan laba bersih; dibatalkan, angka kembali', async ({
  staff: page,
}) => {
  const card = async (name: string) =>
    money(await page.locator('.d-st', { hasText: name }).locator('.v').innerText());
  const angka = async () => {
    await page.goto('/dashboard/laporan');
    return {
      pendapatan: await card('Pendapatan bersih'),
      kotor: await card('Laba kotor'),
      laba: await card('Laba bersih'),
    };
  };
  const before = await angka();

  await page.goto('/dashboard/laporan/biaya');
  await page.locator('#b-kategori').selectOption('transport');
  await page.locator('#b-nominal').fill('125000');
  await page.locator('#b-keterangan').fill('Sewa bus uji e2e');
  await page.getByRole('button', { name: 'Simpan biaya' }).click();
  await expect(page.getByRole('status').filter({ hasText: /Biaya dicatat/ })).toBeVisible();
  const row = page.getByRole('row', { name: /Sewa bus uji e2e/ });
  await expect(row).toContainText('Rp 125.000');

  // Transportasi = HPP: laba kotor dan laba bersih turun; pendapatan bersih (setelah PPN) tidak berubah.
  expect(await angka()).toEqual({
    pendapatan: before.pendapatan,
    kotor: before.kotor - 125_000,
    laba: before.laba - 125_000,
  });

  // Masukan salah ditolak dengan pesan, tanpa mencatat apa pun.
  await page.goto('/dashboard/laporan/biaya');
  await page.locator('#b-nominal').fill('abc');
  await page.locator('#b-keterangan').fill('Nominal salah');
  await page.getByRole('button', { name: 'Simpan biaya' }).click();
  await expect(page.getByRole('alert').filter({ hasText: /Nominal harus/ })).toBeVisible();
  await expect(page.getByRole('row', { name: /Nominal salah/ })).toHaveCount(0);

  await page.goto('/dashboard/laporan/biaya');
  page.once('dialog', (d) => void d.accept());
  await page
    .getByRole('row', { name: /Sewa bus uji e2e/ })
    .getByRole('button', { name: 'Batalkan' })
    .click();
  await expect(page.getByRole('status').filter({ hasText: /dibatalkan/ })).toBeVisible();
  await expect(page.getByRole('row', { name: /Sewa bus uji e2e/ })).toHaveCount(0);
  expect(await angka()).toEqual(before);
});

test('Tarif pajak di Pengaturan: tarif tak valid ditolak, tarif valid tersimpan, lalu dikembalikan', async ({
  staff: page,
}) => {
  const simpan = async (ppn: string, pph: string) => {
    await page.goto('/dashboard/pengaturan?tab=pajak');
    await page.locator('#tarif_ppn').fill(ppn);
    await page.locator('#tarif_pph').fill(pph);
    await page.getByRole('button', { name: 'Simpan perubahan' }).click();
  };
  await simpan('abc', '0,5');
  await expect(
    page.getByRole('alert').filter({ hasText: /Tarif PPN: isi 0 sampai/ }),
  ).toBeVisible();
  await simpan('11', '99');
  await expect(
    page.getByRole('alert').filter({ hasText: /Tarif PPh final: isi 0 sampai/ }),
  ).toBeVisible();

  try {
    await simpan('0', '0');
    await expect(
      page.getByRole('status').filter({ hasText: /Tarif pajak disimpan/ }),
    ).toBeVisible();
    await expect(page.locator('#tarif_ppn')).toHaveValue('0');
  } finally {
    await simpan('11', '0,5');
    await expect(page.locator('#tarif_ppn')).toHaveValue('11');
    await expect(page.locator('#tarif_pph')).toHaveValue('0,5');
  }
  // Tombol dari Laporan membawa ke tab ini.
  await page.goto('/dashboard/laporan');
  await page.getByRole('link', { name: 'Tarif pajak' }).click();
  await expect(page).toHaveURL(/\/dashboard\/pengaturan\?tab=pajak$/);
});

test('Ekspor laporan: PDF, Excel, dan CSV terunduh dari menu Ekspor', async ({ staff: page }) => {
  await page.goto('/dashboard/laporan');
  await page.getByText('Ekspor', { exact: true }).click();
  const types: Record<string, RegExp> = {
    pdf: /application\/pdf/,
    xlsx: /spreadsheetml\.sheet/,
    csv: /text\/csv/,
  };
  for (const [format, type] of Object.entries(types)) {
    const link = page.locator(`.l-menu a[href*="format=${format}"]`);
    await expect(link).toBeVisible();
    const res = await page.request.get((await link.getAttribute('href'))!);
    expect(res.status(), format).toBe(200);
    expect(res.headers()['content-type'], format).toMatch(type);
    expect(res.headers()['content-disposition'], format).toContain(`.${format}`);
    expect((await res.body()).byteLength, format).toBeGreaterThan(300);
  }
  const download = page.waitForEvent('download');
  await page.locator('.l-menu a[href*="format=xlsx"]').click();
  expect((await download).suggestedFilename()).toMatch(/^Laporan-Arunika-\d{4}-\d{2}\.xlsx$/);
  await page.screenshot({
    path: 'D:/ClaudeData/tmp/claude/s/774792942520/scratchpad/laporan.png',
    fullPage: true,
  });
});
