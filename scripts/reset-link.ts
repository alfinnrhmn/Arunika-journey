/**
 * Tautan atur ulang kata sandi untuk satu akun staf aktif (pemulihan bila lupa sandi dan email belum aktif, termasuk
 * Owner yang terkunci):
 *
 *   npm run user:reset-link -- --email owner@contoh.id
 *
 * Mencetak tautan sekali pakai (berlaku 60 menit) ke terminal dan mencatat di log audit (tanpa email). Hanya
 * dijalankan oleh yang punya akses ke server/database. Tautan berisi token rahasia: jangan ditempel di tempat umum.
 * Setelah sandi diganti semua sesi akun itu dicabut; 2FA tetap wajib (reset 2FA: `npm run user:reset-2fa`).
 */
import { closeDb, getDb } from '../src/server/db';
import { RESET_MINUTES, RESET_PATH, issueResetLinkCli } from '../src/features/staff/recovery';
import { isStaffError } from '../src/features/staff/admin';

const i = process.argv.indexOf('--email');
const email = i >= 0 ? process.argv[i + 1]?.trim().toLowerCase() : undefined;
if (!email) {
  console.error('Pemakaian: npm run user:reset-link -- --email <email>');
  process.exit(1);
}

try {
  const { token } = await issueResetLinkCli(getDb(), { email });
  const site = (process.env.PUBLIC_SITE_URL ?? 'http://localhost:4321').replace(/\/+$/, '');
  console.log(`Tautan atur ulang (berlaku ${RESET_MINUTES} menit, sekali pakai):`);
  console.log(`${site}${RESET_PATH}/${token}`);
} catch (e) {
  if (!isStaffError(e)) throw e;
  console.error(`Gagal: ${e.message}`);
  process.exitCode = 1;
} finally {
  await closeDb();
}
