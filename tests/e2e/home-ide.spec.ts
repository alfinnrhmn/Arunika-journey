/** Beranda: "Perjalanan berikutnya" (jenis trip / bulan) dan "Inti dari perjalananmu" menuju halaman/tampilan tertentu. */
import { dismissConsent, expect, test } from './fixtures';

test('Perjalanan berikutnya: jenis trip menuju /trips tersaring kategori, foto berganti saat disorot', async ({
  page,
}) => {
  await page.goto('/');
  await dismissConsent(page);
  const jenis = page.locator('#jlist');
  await jenis.scrollIntoViewIfNeeded();
  await expect(jenis.locator('a.jit')).toHaveText([
    'Budaya dan Sejarah',
    'Alam dan Satwa Liar',
    'Honeymoon',
    'Solo Trip',
  ]);
  const hrefs = await jenis
    .locator('a.jit')
    .evaluateAll((a) => a.map((x) => x.getAttribute('href')));
  expect(hrefs).toEqual([
    '/trips?kategori=budaya',
    '/trips?kategori=alam-satwa',
    '/trips?kategori=honeymoon',
    '/trips?kategori=solo',
  ]);

  // Sorot baris ketiga: foto ketiga aktif.
  await jenis.locator('a.jit').nth(2).hover();
  await expect(page.locator('.jp').nth(2)).toHaveClass(/\bon\b/);
  await expect(jenis.locator('a.jit').nth(2)).toHaveClass(/\bon\b/);

  await jenis.getByRole('link', { name: 'Alam dan Satwa Liar' }).click();
  await expect(page).toHaveURL(/\/trips\?kategori=alam-satwa$/);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
});

test('Perjalanan berikutnya: tab Bulan menampilkan empat bulan ke depan yang menyaring /trips', async ({
  page,
}) => {
  await page.goto('/');
  await dismissConsent(page);
  const tabJenis = page.getByRole('tab', { name: 'Jenis trip' });
  const tabBulan = page.getByRole('tab', { name: 'Bulan' });
  await tabBulan.scrollIntoViewIfNeeded();
  await expect(tabJenis).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#jbulan')).toBeHidden();

  await tabBulan.click();
  await expect(tabBulan).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#jlist')).toBeHidden();
  const bulan = page.locator('#jbulan a.jit');
  await expect(bulan).toHaveCount(4);
  const bulanHrefs = await bulan.evaluateAll((a) => a.map((x) => x.getAttribute('href') ?? ''));
  for (const h of bulanHrefs) expect(h).toMatch(/^\/trips\?bulan=\d{4}-\d{2}$/);
  // Bulan pertama = bulan ini (WIB).
  const now = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
  }).format(new Date());
  await expect(bulan.first()).toHaveAttribute('href', `/trips?bulan=${now.slice(0, 7)}`);

  // Kembali ke Jenis trip lewat keyboard.
  await tabBulan.press('ArrowLeft');
  await expect(tabJenis).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#jlist')).toBeVisible();

  await tabBulan.click();
  const href = await bulan.nth(1).getAttribute('href');
  await bulan.nth(1).click();
  await expect(page).toHaveURL(new RegExp(`${href!.replace('?', '\\?')}$`));
});

test('"Belum yakin?" menuju Journal untuk inspirasi', async ({ page }) => {
  await page.goto('/');
  await dismissConsent(page);
  const link = page.getByRole('link', { name: /Belum yakin\? Klik di sini untuk inspirasi/ });
  await link.scrollIntoViewIfNeeded();
  await link.click();
  await expect(page).toHaveURL(/\/journal$/);
});

test('Inti dari perjalananmu: foto dan tombol menuju bagian Penginapan pilihan', async ({
  page,
}) => {
  await page.goto('/');
  await dismissConsent(page);
  const fotos = page.locator('a.vimg');
  await expect(fotos).toHaveCount(4);
  const fotoHrefs = await fotos.evaluateAll((a) => a.map((x) => x.getAttribute('href')));
  expect(fotoHrefs).toEqual(Array(4).fill('#penginapan'));
  const button = page.getByRole('link', { name: 'Lihat tempat menginap', exact: true });
  await expect(button).toHaveAttribute('href', '#penginapan');

  await button.scrollIntoViewIfNeeded();
  await button.click();
  await expect(page).toHaveURL(/#penginapan$/);
  // Bagian tujuan masuk layar (digulir halus, jadi tunggu sampai terlihat).
  await expect(page.locator('#penginapan')).toBeInViewport({ timeout: 10_000 });

  // Klik salah satu foto juga membawa ke sana.
  await page.locator('a.vimg').first().scrollIntoViewIfNeeded();
  await page.locator('a.vimg').first().click({ force: true });
  await expect(page).toHaveURL(/#penginapan$/);
});
