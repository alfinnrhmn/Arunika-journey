/**
 * Sekali per putaran e2e: siapkan database khusus (kosong, semua migrasi, data contoh), satu jadwal yang pasti masih
 * di masa depan, dan dua akun staf bersandi acak. 2FA diaktifkan belakangan lewat layar sungguhan (auth.setup.ts).
 */
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { E2E_DIR, e2eDatabaseUrl, statePath, type E2EState } from './env';

const TRIP_SLUG = 'bromo-sunrise-experience';

async function ensureDatabase(url: string) {
  const target = new URL(url);
  const name = target.pathname.slice(1);
  if (!/^\w+$/.test(name)) throw new Error('Nama database e2e tidak sah');
  const admin = new URL(url);
  admin.pathname = '/postgres';
  const client = new pg.Client({ connectionString: admin.href });
  await client.connect();
  try {
    const found = await client.query('select 1 from pg_database where datname = $1', [name]);
    if (found.rowCount === 0) await client.query(`create database ${name}`);
  } finally {
    await client.end();
  }
}

const isoDay = (offset: number) =>
  new Date(Date.now() + 7 * 3600_000 + offset * 86_400_000).toISOString().slice(0, 10);

export default async function globalSetup() {
  const url = e2eDatabaseUrl();
  mkdirSync(E2E_DIR, { recursive: true });
  rmSync(statePath('uploads'), { recursive: true, force: true });
  await ensureDatabase(url);

  const pool = new pg.Pool({ connectionString: url, max: 1 });
  // CI tidak punya .env: skrip harus mendapat semua variabel wajib dari sini. Rahasia ini hanya dipakai untuk
  // membuat akun (hash sandi tidak bergantung padanya), jadi boleh berbeda dari rahasia server uji.
  const env = {
    ...process.env,
    DATABASE_URL: url,
    NODE_ENV: 'test',
    BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
  };
  // stderr ditangkap (bukan diwariskan) agar sebab gagal ikut di pesan galat dan anotasi CI.
  const tsx = (script: string, args: string[] = [], extra: Record<string, string> = {}) =>
    execFileSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', script, ...args], {
      env: { ...env, ...extra },
      stdio: ['ignore', 'ignore', 'pipe'],
    });

  const scheduleId = randomUUID();
  try {
    await pool.query('drop schema if exists drizzle cascade');
    await pool.query('drop schema if exists public cascade');
    await pool.query('create schema public');
    await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
    tsx('scripts/seed-dev.ts');
    const added = await pool.query(
      `insert into trip_schedules (id, trip_id, departure_date, return_date, capacity, status)
       select $1, id, $2, $3, 12, 'open' from trips where slug = $4`,
      [scheduleId, isoDay(45), isoDay(46), TRIP_SLUG],
    );
    if (added.rowCount !== 1) throw new Error(`Trip contoh ${TRIP_SLUG} tidak ditemukan`);
  } finally {
    await pool.end();
  }

  const account = (role: 'owner' | 'admin_ops', name: string) => {
    const a = { email: `${role}-e2e@uji.example`, password: randomBytes(18).toString('base64url') };
    tsx('scripts/create-user.ts', ['--email', a.email, '--name', name, '--role', role], {
      ARUNIKA_USER_PASSWORD: a.password,
    });
    return a;
  };
  const state: E2EState = {
    owner: account('owner', 'Owner E2E'),
    admin: account('admin_ops', 'Admin E2E'),
    tripSlug: TRIP_SLUG,
    scheduleId,
  };
  writeFileSync(statePath('state.json'), JSON.stringify(state));
}
