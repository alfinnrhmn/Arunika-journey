/** Dashboard di layar sempit: menu bisa dibuka-tutup, dan tidak ada halaman yang melebar keluar layar. */
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';

/** Halaman yang tidak ditautkan langsung dari menu. */
const EXTRA = [
  '/dashboard/refund',
  '/dashboard/keamanan/2fa',
  '/dashboard/paket/baru',
  '/dashboard/journal/baru',
  '/dashboard/dokumentasi/baru',
  '/dashboard/halaman/help-faq',
  '/dashboard/audit',
];

const hrefs = (page: Page, selector: string) =>
  page.locator(selector).evaluateAll((els) => els.map((e) => e.getAttribute('href')!));

/** Bentuk alamat tanpa id/kode, agar cukup satu halaman rincian per jenis. */
const shape = (href: string) =>
  href.replace(/=[^&]*/g, '=').replace(/\/[^/?]*(\d|-)[^/?]*(?=\/|\?|$)/g, '/:id');

test('menu: sidebar tetap di desktop, dibuka-tutup di layar sempit', async ({ staff }) => {
  await staff.goto('/dashboard');
  const menu = staff.getByRole('navigation', { name: 'Menu utama' });
  if (staff.viewportSize()!.width >= 1024) {
    await expect(menu).toBeVisible();
    await expect(staff.getByRole('button', { name: 'Buka menu' })).toBeHidden();
    await expect(staff.getByRole('button', { name: 'Tutup menu' })).toBeHidden();
    // Atribut popover tidak boleh menggeser sidebar atau isi.
    expect(await staff.locator('.d-sb').boundingBox()).toMatchObject({ x: 0, y: 0, width: 240 });
    expect((await staff.locator('.d-main').boundingBox())!.x).toBe(240);
    return;
  }
  await expect(menu).toBeHidden();
  await staff.getByRole('button', { name: 'Buka menu' }).click();
  await expect(menu).toBeVisible();
  await staff.getByRole('button', { name: 'Tutup menu' }).click();
  await expect(menu).toBeHidden();
  await staff.getByRole('button', { name: 'Buka menu' }).click();
  await menu.getByRole('link', { name: /Pembayaran/ }).click();
  await expect(staff).toHaveURL(/\/dashboard\/pembayaran/);
  await expect(menu).toBeHidden();
});

test('halaman dashboard tidak melebar keluar layar', async ({ staff }) => {
  test.setTimeout(180_000);
  const width = staff.viewportSize()!.width;
  await staff.goto('/dashboard');
  const links = await hrefs(staff, 'a[href^="/dashboard"]');
  const queue = [
    ...new Set([...links.filter((h) => !h.includes('?') && !h.includes('keluar')), ...EXTRA]),
  ];
  const seen = new Set(queue.map(shape));
  const menuPages = queue.length;
  const wide: string[] = [];
  for (let i = 0; i < queue.length; i++) {
    const path = queue[i]!;
    const res = await staff.goto(path, { waitUntil: 'load' });
    expect(res!.status(), path).toBe(200);
    // Lebar dibandingkan dengan ukuran layar, bukan innerWidth: di ponsel viewport ikut melebar.
    const culprit = await staff.evaluate((max) => {
      if (document.documentElement.scrollWidth <= max) return null;
      const scrolls = (el: Element | null): boolean =>
        !!el &&
        el !== document.documentElement &&
        (getComputedStyle(el).overflowX !== 'visible' || scrolls(el.parentElement));
      const out = [...document.body.querySelectorAll('*')].find(
        (el) => el.getBoundingClientRect().right > max + 1 && !scrolls(el.parentElement),
      );
      return `${document.documentElement.scrollWidth}px ${out?.tagName}.${out?.getAttribute('class')}`;
    }, width);
    if (culprit) wide.push(`${path}: ${culprit}`);
    // Satu tingkat ke dalam: halaman rincian dan ubah dari tiap daftar.
    if (i < menuPages) {
      for (const href of await hrefs(staff, 'main a[href^="/dashboard/"]')) {
        if (/ekspor|unduh|keluar|\.(csv|pdf)|\/bukti(\/|\?|$)/.test(href) || seen.has(shape(href)))
          continue;
        seen.add(shape(href));
        queue.push(href);
      }
    }
  }
  expect(wide).toEqual([]);
});
