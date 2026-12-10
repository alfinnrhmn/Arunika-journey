/** Masuk dashboard: sandi dan kode salah ditolak, keluar memutus sesi, izin Owner tidak dipunyai Admin Operasional. */
import { readFileSync } from 'node:fs';
import { BASE_URL, readState, statePath } from './env';
import { expect, test, watch } from './fixtures';
import { totp, wrongTotp } from './totp';

test('tanpa sesi diarahkan ke halaman masuk', async ({ page }) => {
  await page.goto('/dashboard/reservasi');
  await expect(page).toHaveURL(/\/dashboard\/masuk\?lanjut=%2Fdashboard%2Freservasi/);
});

test('masuk dengan 2FA, lalu keluar', async ({ page }) => {
  const { admin } = readState();
  const secret = readFileSync(statePath('admin.totp'), 'utf8');
  const login = async (password: string) => {
    await page.locator('input[name="email"]').first().fill(admin.email);
    await page.locator('input[name="sandi"]').first().fill(password);
    await page.locator('input[name="sandi"]').first().press('Enter');
  };

  await page.goto('/dashboard/masuk');
  await login(`${admin.password}x`);
  await expect(page).toHaveURL(/\/dashboard\/masuk$/);
  await expect(page.getByRole('alert')).toBeVisible();

  await login(admin.password);
  await expect(page).toHaveURL(/\/dashboard\/masuk\/verifikasi/);
  // Sandi benar saja belum membuat sesi.
  await page.goto('/dashboard/reservasi');
  await expect(page).toHaveURL(/\/dashboard\/masuk/);

  await page.goto('/dashboard/masuk');
  await login(admin.password);
  // Form mengirim sendiri begitu enam digit terisi.
  await page.locator('input[name="kode"]').fill(wrongTotp(secret));
  await expect(page.getByRole('alert')).toContainText('Kode belum benar');
  await page.locator('input[name="kode"]').fill(totp(secret));
  await expect(page).toHaveURL(/\/dashboard$/);

  await page.getByText('Menu akun').locator('..').click();
  await page.getByRole('button', { name: 'Keluar' }).click();
  await page.goto('/dashboard/reservasi');
  await expect(page).toHaveURL(/\/dashboard\/masuk/);
});

test('Admin Operasional tidak bisa membuka halaman khusus Owner', async ({ browser, problems }) => {
  const context = await browser.newContext({
    baseURL: BASE_URL,
    storageState: statePath('admin.json'),
  });
  await watch(context, problems);
  const page = await context.newPage();
  for (const path of ['/dashboard/pengaturan', '/dashboard/pengguna', '/dashboard/audit']) {
    const res = await page.goto(path);
    expect(res!.status(), path).toBeGreaterThanOrEqual(200);
    await expect(page, path).toHaveURL(/\/dashboard\/tidak-ada-akses/);
  }
  await context.close();
});
