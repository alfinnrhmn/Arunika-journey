/** Kotak cari dashboard: tombol di bilah atas, pintasan keyboard, hasil berkelompok, dan membuka hasil. */
import { expect, test } from './fixtures';

test('tombol Cari aktif (tanpa label Segera) dan membuka kotak cari dengan pintasan halaman', async ({
  staff: page,
}) => {
  await page.goto('/dashboard');
  const btn = page.locator('[data-cari-buka]');
  await expect(btn).toBeEnabled();
  await expect(btn).not.toContainText('Segera');
  await btn.click();
  const dialog = page.locator('#d-cari');
  await expect(dialog).toBeVisible();
  await expect(page.locator('#d-cari-q')).toBeFocused();
  // Tanpa ketikan: daftar pintasan halaman sesuai menu peran ini.
  await expect(dialog.getByRole('option', { name: /^Reservasi/ })).toBeVisible();
  await expect(dialog.getByRole('option', { name: /^Laporan/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});

test('pintasan Ctrl+K dan "/" membuka kotak cari; "/" tidak aktif saat mengetik di kolom', async ({
  staff: page,
}) => {
  await page.goto('/dashboard');
  const dialog = page.locator('#d-cari');
  await page.keyboard.press('Control+k');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await page.keyboard.press('/');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');

  await page.goto('/dashboard/journal/baru');
  await page.locator('#judul').click();
  await page.keyboard.type('a/b');
  await expect(dialog).toBeHidden();
  await expect(page.locator('#judul')).toHaveValue('a/b');
});

test('mencari trip: hasil berkelompok, panah + Enter membuka halaman ubah paket', async ({
  staff: page,
}) => {
  await page.goto('/dashboard');
  await page.keyboard.press('Control+k');
  await page.locator('#d-cari-q').fill('Bromo');
  const trips = page.locator('#d-cari-hasil [role="group"][aria-label="Paket Trip"]');
  await expect(trips).toBeVisible();
  const first = trips.getByRole('option').first();
  await expect(first).toContainText('Bromo');
  await expect(trips.getByRole('link', { name: 'Lihat semua' })).toHaveAttribute(
    'href',
    '/dashboard/paket?q=Bromo',
  );
  // Turun dengan panah sampai trip pertama aktif (kelompok Reservasi bisa berada di atasnya bila ada booking yang
  // cocok), lalu Enter membukanya dan menutup kotak cari.
  const input = page.locator('#d-cari-q');
  const id = (await first.getAttribute('id'))!;
  for (let i = 0; i < 20 && (await input.getAttribute('aria-activedescendant')) !== id; i++) {
    await input.press('ArrowDown');
  }
  await expect(input).toHaveAttribute('aria-activedescendant', id);
  const href = await first.getAttribute('href');
  await input.press('Enter');
  await expect(page).toHaveURL(new RegExp(`${href}$`), { timeout: 20_000 });
  await expect(page.locator('#d-cari')).toBeHidden();
});

test('tidak ada hasil, kata terlalu pendek, dan kotak dikosongkan saat ditutup', async ({
  staff: page,
}) => {
  await page.goto('/dashboard');
  await page.keyboard.press('Control+k');
  const input = page.locator('#d-cari-q');
  await input.fill('x');
  await expect(page.locator('[data-cari-status]')).toContainText('minimal 2 huruf');
  await input.fill('zzqqxxnotfound');
  await expect(page.locator('[data-cari-status]')).toContainText('Tidak ada hasil');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+k');
  await expect(input).toHaveValue('');
});

test('endpoint pencarian menolak yang belum masuk dan hanya mengembalikan JSON tanpa cache', async ({
  staff: page,
  request,
}) => {
  const res = await request.get('/dashboard/cari?q=Bromo', { maxRedirects: 0 });
  expect(res.status()).toBe(303);
  const ok = await page.request.get('/dashboard/cari?q=Bromo');
  expect(ok.headers()['cache-control']).toContain('no-store');
  const body = (await ok.json()) as { groups: { key: string }[] };
  expect(body.groups.map((g) => g.key)).toContain('paket');
  expect(await (await page.request.get('/dashboard/cari?q=a')).json()).toEqual({
    q: '',
    groups: [],
  });
});
