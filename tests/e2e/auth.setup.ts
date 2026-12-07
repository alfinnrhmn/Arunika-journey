/** Masuk pertama kali dan aktifkan 2FA lewat layar sungguhan, lalu simpan sesinya untuk tes lain. */
import { writeFileSync } from 'node:fs';
import { readState, statePath } from './env';
import { expect, test } from './fixtures';
import { totp } from './totp';

for (const role of ['owner', 'admin'] as const) {
  test(`aktivasi 2FA wajib: ${role}`, async ({ page, context }) => {
    const account = readState()[role];
    await page.goto('/dashboard/masuk');
    await page.locator('input[name="email"]').first().fill(account.email);
    await page.locator('input[name="sandi"]').first().fill(account.password);
    await page.locator('input[name="sandi"]').first().press('Enter');

    // Staf tanpa 2FA tidak bisa ke mana pun selain halaman aktivasi.
    await expect(page).toHaveURL(/\/dashboard\/keamanan\/2fa\?wajib=1/);
    await page.goto('/dashboard/reservasi');
    await expect(page).toHaveURL(/\/dashboard\/keamanan\/2fa/);

    await page.getByLabel('Sandi Anda saat ini').fill(account.password);
    await page.getByRole('button', { name: 'Lanjut' }).click();
    const secret = (await page.locator('code.d-key').innerText()).replace(/\s/g, '');
    await page.getByRole('checkbox', { name: 'Saya sudah menyimpan kode cadangan' }).check();
    await page.locator('input[name="kode"]').fill(totp(secret));
    await page.locator('input[name="kode"]').press('Enter');

    await expect(page).toHaveURL(/\/dashboard\?2fa=aktif/);

    await context.storageState({ path: statePath(`${role}.json`) });
    writeFileSync(statePath(`${role}.totp`), secret);
  });
}
