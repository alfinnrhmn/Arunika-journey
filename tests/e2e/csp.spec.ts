/** Telusuri seluruh menu dashboard dengan CSP ditegakkan; pengawas di fixtures.ts yang menilai. */
import { expect, test } from './fixtures';

test('pengawas CSP benar-benar menangkap pelanggaran', async ({ page, problems }) => {
  const res = await page.goto('/about');
  expect(res!.headers()['content-security-policy']).toContain("default-src 'self'");
  await page.evaluate(() => {
    const img = document.createElement('img');
    img.src = 'https://asal-luar.invalid/x.png';
    document.body.append(img);
  });
  await expect.poll(() => problems.join('\n')).toContain('img-src');
  problems.length = 0;
});

test('seluruh menu dashboard bebas pelanggaran', async ({ staff }) => {
  await staff.goto('/dashboard');
  const links = await staff
    .locator('a[href^="/dashboard"]')
    .evaluateAll((els) => els.map((e) => e.getAttribute('href')!));
  const paths = [
    ...new Set([
      ...links.filter((h) => !h.includes('?') && !h.includes('keluar')),
      '/dashboard/keamanan/2fa',
      '/dashboard/paket/baru',
      '/dashboard/journal/baru',
      '/dashboard/dokumentasi/baru',
      '/dashboard/halaman/help-faq',
    ]),
  ];
  expect(paths.length).toBeGreaterThan(15);
  for (const path of paths) {
    const res = await staff.goto(path, { waitUntil: 'load' });
    expect(res!.status(), path).toBe(200);
  }
});
