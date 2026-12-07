/** Halaman publik di tiap ukuran layar: terbuka, tanpa pelanggaran CSP, satu <main>, tanpa gulir menyamping. */
import { readState } from './env';
import { expect, test } from './fixtures';

test('halaman publik terbuka rapi', async ({ page }) => {
  const { tripSlug } = readState();
  const paths = [
    '/',
    '/trips',
    `/trips/${tripSlug}`,
    `/booking/${tripSlug}/jadwal`,
    '/private-trip',
    '/private-trip/request',
    '/dokumentasi',
    '/about',
    '/contact',
    '/help',
    '/journal',
    '/journal/fajar-yang-layak-ditunggu-di-bromo',
    '/legal/syarat-ketentuan',
    '/legal/legalitas',
    '/cek-status',
  ];
  for (const path of paths) {
    const res = await page.goto(path, { waitUntil: 'load' });
    expect(res!.status(), path).toBe(200);
    // Satu landmark utama: tujuan "Lewati ke konten" dan pembaca layar.
    await expect(page.locator('main'), path).toHaveCount(1);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect.soft(overflow, `${path}: gulir menyamping (px)`).toBeLessThanOrEqual(1);
  }
});
