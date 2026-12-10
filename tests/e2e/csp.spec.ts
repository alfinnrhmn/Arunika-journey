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

test('header keamanan dipasang aplikasi, tanpa menimpa yang lebih ketat', async ({ request }) => {
  // Halaman, endpoint, redirect pagar dashboard, dan 404: semuanya lewat middleware.
  for (const path of ['/', '/healthz', '/dashboard', '/tidak-ada']) {
    const headers = (await request.get(path, { maxRedirects: 0 })).headers();
    expect(headers['x-content-type-options'], path).toBe('nosniff');
    expect(headers['x-frame-options'], path).toBe('SAMEORIGIN');
    expect(headers['referrer-policy'], path).toBe('strict-origin-when-cross-origin');
    expect(headers['permissions-policy'], path).toContain('camera=()');
    // Server uji berjalan di HTTP, jadi HSTS memang tidak boleh ada.
    expect(headers['strict-transport-security'], path).toBeUndefined();
  }
  const review = await request.get('/ulasan');
  expect(review.headers()['referrer-policy']).toBe('no-referrer');
});

test('seluruh menu dashboard bebas pelanggaran', async ({ staff }) => {
  await staff.goto('/dashboard');
  const links = await staff
    .locator('a[href^="/dashboard"]')
    .evaluateAll((els) => els.map((e) => e.getAttribute('href')!));
  const paths = [
    ...new Set([
      ...links.filter((h) => !h.includes('?') && !h.includes('keluar')),
      '/dashboard/refund',
      '/dashboard/keamanan/2fa',
      '/dashboard/paket/baru',
      '/dashboard/journal/baru',
      '/dashboard/dokumentasi/baru',
      '/dashboard/halaman/help-faq',
      '/dashboard/audit',
    ]),
  ];
  expect(paths.length).toBeGreaterThan(15);
  for (const path of paths) {
    const res = await staff.goto(path, { waitUntil: 'load' });
    expect(res!.status(), path).toBe(200);
  }
});
