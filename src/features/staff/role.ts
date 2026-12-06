import { and, eq, inArray, sql } from 'drizzle-orm';
import { writeAudit } from '../../server/audit';
import { getAuth } from '../../server/auth/auth';
import type { Role } from '../../server/auth/permissions';
import type { getDb } from '../../server/db';
import { accounts, sessions, users } from '../../server/db/schema';
import { rateLimitFail, rateLimitPeek, rateLimitReset } from '../../server/rate-limit';
import { StaffError } from './admin';

/**
 * Ubah peran staf oleh Owner (Admin Operasional <-> Owner). Aturan:
 * - hanya pengguna AKTIF yang 2FA-nya sudah aktif, dan bukan akun sendiri (Owner tidak bisa menurunkan dirinya);
 * - Owner yang mengubah harus mengetik ulang kata sandinya (percobaan gagal dibatasi per akun);
 * - kedua baris dikunci dalam satu transaksi dan peran pelaku diperiksa ulang di dalamnya, sehingga dua Owner yang
 *   saling menurunkan bersamaan tidak bisa membuat situs tanpa Owner;
 * - turun ke Admin Operasional mencabut semua sesi orang itu (izin baru berlaku saat masuk lagi);
 * - dicatat di Log Audit (peran sebelum dan sesudah, tanpa email atau nama).
 */

type Db = ReturnType<typeof getDb>;

export const ROLE_PASSWORD_MAX_FAILS = 5;
export const ROLE_PASSWORD_WINDOW_MS = 15 * 60_000;
const failKey = (actorId: string) => `ubah-peran:${actorId}`;

export const otherRole = (role: Role): Role => (role === 'owner' ? 'admin_ops' : 'owner');

/** Data untuk halaman konfirmasi; melempar StaffError bila perubahan tidak diizinkan. */
export async function getRoleChangeTarget(db: Db, input: { userId: string; actorId: string }) {
  const [u] = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      role: users.role,
      status: users.status,
      twoFactorEnabled: users.twoFactorEnabled,
      sessions: sql<number>`(select count(*)::int from "sessions" where "sessions"."user_id" = "users"."id" and "sessions"."expires_at" > now())`,
    })
    .from(users)
    .where(eq(users.id, input.userId));
  if (!u) throw new StaffError('not_found', 'Pengguna tidak ditemukan');
  checkTarget(u, input.actorId);
  return { ...u, role: u.role as Role, next: otherRole(u.role as Role) };
}

function checkTarget(
  u: { id: string; role: string | null; status: string; twoFactorEnabled: boolean | null },
  actorId: string,
) {
  if (u.id === actorId) throw new StaffError('self', 'Anda tidak bisa mengubah peran Anda sendiri');
  if (u.role !== 'owner' && u.role !== 'admin_ops')
    throw new StaffError('invalid_state', 'Peran pengguna ini tidak dikenal');
  if (u.status !== 'active')
    throw new StaffError('invalid_state', 'Hanya pengguna aktif yang bisa diubah perannya');
  if (!u.twoFactorEnabled)
    throw new StaffError(
      'invalid_state',
      'Pengguna ini belum mengaktifkan 2FA. Peran baru bisa diberikan setelah 2FA aktif.',
    );
}

export async function changeStaffRole(
  db: Db,
  input: { userId: string; actorId: string; to: string; password: string },
): Promise<{ from: Role; to: Role }> {
  const key = failKey(input.actorId);
  if (!rateLimitPeek(key, ROLE_PASSWORD_MAX_FAILS).allowed)
    throw new StaffError('invalid_input', 'Terlalu banyak percobaan', {
      issues: { sandi: 'Terlalu banyak kata sandi salah. Coba lagi 15 menit lagi.' },
    });
  if (input.to !== 'owner' && input.to !== 'admin_ops')
    throw new StaffError('invalid_input', 'Peran tidak dikenal', {
      issues: { peran: 'Pilih peran yang tersedia.' },
    });
  if (!input.password)
    throw new StaffError('invalid_input', 'Kata sandi wajib diisi', {
      issues: { sandi: 'Ketik kata sandi Anda untuk mengonfirmasi.' },
    });

  // Kata sandi pelaku diperiksa sebelum transaksi (hash lambat; jangan menahan kunci baris selama itu).
  const [cred] = await db
    .select({ hash: accounts.password })
    .from(accounts)
    .where(and(eq(accounts.userId, input.actorId), eq(accounts.providerId, 'credential')));
  const ctx = await getAuth().$context;
  const ok =
    !!cred?.hash && (await ctx.password.verify({ hash: cred.hash, password: input.password }));
  if (!ok) {
    rateLimitFail(key, ROLE_PASSWORD_WINDOW_MS);
    throw new StaffError('invalid_input', 'Kata sandi salah', {
      issues: { sandi: 'Kata sandi salah.' },
    });
  }
  rateLimitReset(key);

  return db.transaction(async (tx) => {
    // Kunci kedua baris dengan urutan tetap (id) agar dua perubahan bersamaan tidak saling menunggu (deadlock).
    const ids = [input.actorId, input.userId].sort();
    const rows = await tx
      .select()
      .from(users)
      .where(inArray(users.id, ids))
      .orderBy(users.id)
      .for('update');
    const actor = rows.find((r) => r.id === input.actorId);
    const u = rows.find((r) => r.id === input.userId);
    if (!actor || actor.role !== 'owner' || actor.status !== 'active')
      throw new StaffError('forbidden', 'Hanya Owner aktif yang bisa mengubah peran');
    if (!u) throw new StaffError('not_found', 'Pengguna tidak ditemukan');
    checkTarget(u, input.actorId);
    const from = u.role as Role;
    const to = input.to as Role;
    if (from === to) throw new StaffError('invalid_state', 'Peran pengguna ini sudah berubah');

    await tx.update(users).set({ role: to }).where(eq(users.id, u.id));
    if (to === 'admin_ops') await tx.delete(sessions).where(eq(sessions.userId, u.id));
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'user.role_changed',
      entity: 'user',
      entityId: u.id,
      before: { role: from },
      after: { role: to },
    });
    return { from, to };
  });
}
