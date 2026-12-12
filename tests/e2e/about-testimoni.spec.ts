/** Tentang Kami: testimoni "Kata Mereka" menampilkan satu kutipan dan bergiliran dengan geseran. */
import { dismissConsent, expect, test } from './fixtures';

test('Kata Mereka: satu kutipan tampil, tombol dan titik menggantinya', async ({ page }) => {
  await page.goto('/about');
  await dismissConsent(page);
  const section = page.locator('#testimoni');
  await section.scrollIntoViewIfNeeded();
  await expect(section.getByRole('heading', { level: 2, name: 'Kata Mereka' })).toBeVisible();

  const slides = section.locator('.ab-ts');
  const count = await slides.count();
  expect(count).toBeGreaterThan(1);
  // Hanya satu yang aktif dan terbaca; sisanya tak bisa difokus/terbaca (inert).
  await expect(section.locator('.ab-ts[data-pos="on"]')).toHaveCount(1);
  await expect(section.locator('.ab-ts:not([inert])')).toHaveCount(1);
  const first = await section.locator('.ab-ts[data-pos="on"] blockquote').innerText();

  await section.getByRole('button', { name: 'Testimoni berikutnya' }).click();
  await expect(slides.nth(1)).toHaveAttribute('data-pos', 'on');
  await expect(slides.nth(0)).toHaveAttribute('data-pos', 'before');
  await expect(section.locator('.ab-ts[data-pos="on"] blockquote')).not.toHaveText(first);
  await expect(section.locator('[data-testi-dot="1"]')).toHaveAttribute('aria-current', 'true');

  // Mundur: yang pertama kembali masuk dari kiri, yang kedua keluar ke kanan.
  await section.getByRole('button', { name: 'Testimoni sebelumnya' }).click();
  await expect(slides.nth(0)).toHaveAttribute('data-pos', 'on');
  await expect(slides.nth(1)).toHaveAttribute('data-pos', 'after');

  // Titik terakhir, lalu "berikutnya" memutar ke yang pertama.
  await section.locator(`[data-testi-dot="${count - 1}"]`).click();
  await expect(slides.nth(count - 1)).toHaveAttribute('data-pos', 'on');
  await section.getByRole('button', { name: 'Testimoni berikutnya' }).click();
  await expect(slides.nth(0)).toHaveAttribute('data-pos', 'on');
});

test('Kata Mereka: bergantian sendiri dan teks bawahnya tidak berlabel contoh', async ({
  page,
}) => {
  await page.goto('/about');
  await dismissConsent(page);
  const section = page.locator('#testimoni');
  await section.scrollIntoViewIfNeeded();
  // Kursor di atas karusel menjeda gilirannya: pindahkan keluar dulu.
  await page.mouse.move(0, 0);
  await expect(section.locator('.ab-ts').nth(0)).toHaveAttribute('data-pos', 'on');
  // Berganti sendiri dalam ±7 detik bila gerakan tidak dikurangi.
  await expect(section.locator('.ab-ts').nth(1)).toHaveAttribute('data-pos', 'on', {
    timeout: 15_000,
  });
  const foot = await section.locator('.ab-testi-foot').innerText();
  expect(foot).not.toMatch(/contoh/i);
  expect(foot).toMatch(/Rating rata-rata .* \/ 5 dari \d+ ulasan/);
});
