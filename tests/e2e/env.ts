/** Pengaturan bersama uji e2e. Tidak ada rahasia di sini: sandi akun dibuat acak tiap kali uji dijalankan. */
import { readFileSync } from 'node:fs';
import path from 'node:path';

export const PORT = Number(process.env.E2E_PORT || 4330);
export const BASE_URL = `http://localhost:${PORT}`;
export const E2E_DIR = path.resolve('.e2e');
export const statePath = (name: string) => path.join(E2E_DIR, name);

/**
 * Database khusus e2e. Dikosongkan tiap kali uji dijalankan, jadi namanya WAJIB mengandung "test".
 * `E2E_DATABASE_URL` didahulukan; di laptop dibentuk dari DB_USER/DB_PASSWORD di .env.
 */
export function e2eDatabaseUrl(): string {
  const { E2E_DATABASE_URL, DB_USER, DB_PASSWORD, DB_PORT } = process.env;
  const url =
    E2E_DATABASE_URL ||
    (DB_USER && DB_PASSWORD
      ? `postgres://${encodeURIComponent(DB_USER)}:${encodeURIComponent(DB_PASSWORD)}@localhost:${DB_PORT || 5432}/arunika_e2e_test`
      : '');
  if (!url) throw new Error('Isi E2E_DATABASE_URL, atau DB_USER dan DB_PASSWORD di .env');
  const name = new URL(url).pathname.slice(1);
  if (!/test/.test(name)) throw new Error('Nama database e2e harus mengandung "test"');
  return url;
}

export interface Account {
  email: string;
  password: string;
}
export interface E2EState {
  owner: Account;
  admin: Account;
  /** Jadwal Open Trip buatan setup (relatif terhadap hari ini). */
  tripSlug: string;
  scheduleId: string;
}
export const readState = (): E2EState =>
  JSON.parse(readFileSync(statePath('state.json'), 'utf8')) as E2EState;
