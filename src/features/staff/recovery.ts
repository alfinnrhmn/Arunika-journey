import { and, eq, sql } from 'drizzle-orm';
import { writeAudit } from '../../server/audit';
import { getAuth } from '../../server/auth/auth';
import { resetTwoFactor } from '../../server/auth/two-factor';
import type { getDb } from '../../server/db';
import type { Executor } from '../../server/db/codes';
import { accounts, sessions, users, verifications } from '../../server/db/schema';
import { queueEmail } from '../../server/outbox';
import { hashToken, newToken } from '../booking/draft';
import { StaffError, validateNewPassword } from './admin';

/**
 * Pemulihan akun staf: lupa kata sandi dan reset 2FA.
 *
 * Aturan keamanan:
 *  - Lupa sandi: halaman publik menerima email dan SELALU memberi jawaban yang sama, ada atau tidaknya akun,
 *    sehingga tidak bisa dipakai menebak siapa saja yang terdaftar. Tautan hanya dibuat untuk akun aktif yang punya
 *    sandi. Token acak 256 bit, hanya hash yang disimpan, berlaku 60 menit, sekali pakai, dan satu token aktif per akun.
 *  - Setelah sandi diganti, semua sesi akun dicabut. 2FA TETAP wajib: sandi baru saja tidak cukup untuk masuk.
 *  - Owner bisa membuat tautan reset untuk Admin Operasional (ditampilkan sekali) dan mereset 2FA-nya. Owner tidak bisa
 *    memakai jalur Owner untuk akun Owner (termasuk dirinya): pemulihannya lewat lupa sandi, atau skrip server
 *    (`npm run user:reset-link`, `npm run user:reset-2fa`) oleh yang memegang akses server.
 *  - Audit tanpa email atau nama. Permintaan lupa sandi publik tidak diaudit (bisa dibanjiri siapa saja pada log append-only).
 */
type Db = ReturnType<typeof getDb>;

export const RESET_MINUTES = 60;
export const RESET_PATH = '/dashboard/atur-sandi';
const identifierOf = (userId: string) => `staff-reset:${userId}`;
const BAD_RESET =
  'Tautan atur ulang tidak berlaku. Minta tautan baru dari halaman Lupa kata sandi.';

async function issueResetToken(tx: Executor, userId: string) {
  const token = newToken();
  await tx.delete(verifications).where(eq(verifications.identifier, identifierOf(userId)));
  await tx.insert(verifications).values({
    identifier: identifierOf(userId),
    value: hashToken(token),
    expiresAt: sql`now() + make_interval(mins => ${RESET_MINUTES})`,
  });
  return token;
}

async function queueReset(tx: Executor, to: string, name: string, token: string) {
  await queueEmail(tx, {
    template: 'staff_password_reset',
    to,
    payload: { nama: name, menit: RESET_MINUTES, link: `${RESET_PATH}/${token}` },
  });
}

/** Akun aktif dengan sandi yang boleh memakai alur ini, atau null. */
async function resettableByEmail(tx: Executor, email: string) {
  const [u] = await tx
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .innerJoin(accounts, and(eq(accounts.userId, users.id), eq(accounts.providerId, 'credential')))
    .where(and(eq(users.email, email.trim().toLowerCase()), eq(users.status, 'active')));
  return u ?? null;
}

/** Lupa sandi (publik). Tidak mengembalikan apa pun yang membedakan akun ada atau tidak. */
export async function requestPasswordReset(db: Db, input: { email: string }): Promise<void> {
  const email = input.email.trim().toLowerCase();
  if (!email || email.length > 254) return;
  await db.transaction(async (tx) => {
    const u = await resettableByEmail(tx, email);
    if (!u) return;
    const token = await issueResetToken(tx, u.id);
    await queueReset(tx, u.email, u.name, token);
  });
}

/** Tautan reset oleh Owner untuk satu Admin Operasional aktif. Token dikembalikan sekali (untuk ditampilkan). */
export async function issueResetLink(db: Db, input: { userId: string; actorId: string }) {
  return db.transaction(async (tx) => {
    const [u] = await tx
      .select({
        id: users.id,
        name: users.name,
        email: users.email,
        role: users.role,
        status: users.status,
      })
      .from(users)
      .where(eq(users.id, input.userId))
      .for('update');
    if (!u) throw new StaffError('not_found', 'Pengguna tidak ditemukan');
    if (u.id === input.actorId)
      throw new StaffError('self', 'Gunakan Lupa kata sandi untuk akun Anda sendiri');
    if (u.role === 'owner')
      throw new StaffError('owner_protected', 'Akun Owner tidak bisa diubah dari halaman ini');
    if (!(await resettableByEmail(tx, u.email)))
      throw new StaffError(
        'invalid_state',
        'Hanya pengguna aktif yang bisa dibuatkan tautan atur ulang',
      );
    const token = await issueResetToken(tx, u.id);
    await queueReset(tx, u.email, u.name, token);
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'user.password_link_issued',
      entity: 'user',
      entityId: u.id,
      after: { minutes: RESET_MINUTES },
    });
    return { token };
  });
}

/** Jalur server (skrip): tautan reset untuk akun aktif mana pun, termasuk Owner yang terkunci. */
export async function issueResetLinkCli(db: Db, input: { email: string }) {
  return db.transaction(async (tx) => {
    const u = await resettableByEmail(tx, input.email);
    if (!u) throw new StaffError('not_found', 'Email tidak terdaftar sebagai akun aktif');
    const token = await issueResetToken(tx, u.id);
    await writeAudit(tx, {
      actorId: null,
      action: 'user.password_link_issued',
      entity: 'user',
      entityId: u.id,
      after: { minutes: RESET_MINUTES, via: 'cli' },
    });
    return { token, userId: u.id };
  });
}

export async function getReset(db: Db, token: string) {
  if (!token || token.length > 200) return null;
  const [row] = await db
    .select({ userId: users.id, name: users.name, email: users.email })
    .from(verifications)
    .innerJoin(users, eq(verifications.identifier, sql`'staff-reset:' || ${users.id}::text`))
    .where(
      and(
        eq(verifications.value, hashToken(token)),
        sql`${verifications.expiresAt} > now()`,
        eq(users.status, 'active'),
      ),
    );
  return row ?? null;
}

export async function resetPassword(db: Db, input: { token: string; password: string }) {
  const found = await getReset(db, input.token);
  if (!found) throw new StaffError('invite_invalid', BAD_RESET);
  const problem = validateNewPassword(input.password, found.email);
  if (problem) throw new StaffError('invalid_input', problem, { issues: { sandi: problem } });

  const ctx = await getAuth().$context;
  const hash = await ctx.password.hash(input.password);

  await db.transaction(async (tx) => {
    // Kunci baris token: dua permintaan serentak, hanya satu yang menemukannya.
    const [v] = await tx
      .select({ id: verifications.id })
      .from(verifications)
      .where(
        and(
          eq(verifications.value, hashToken(input.token)),
          eq(verifications.identifier, identifierOf(found.userId)),
          sql`${verifications.expiresAt} > now()`,
        ),
      )
      .for('update');
    if (!v) throw new StaffError('invite_invalid', BAD_RESET);
    const [u] = await tx
      .select({ status: users.status })
      .from(users)
      .where(eq(users.id, found.userId))
      .for('update');
    if (!u || u.status !== 'active') throw new StaffError('invite_invalid', BAD_RESET);
    const updated = await tx
      .update(accounts)
      .set({ password: hash })
      .where(and(eq(accounts.userId, found.userId), eq(accounts.providerId, 'credential')))
      .returning({ id: accounts.id });
    if (updated.length === 0) throw new StaffError('invite_invalid', BAD_RESET);
    await tx.delete(verifications).where(eq(verifications.id, v.id));
    // Sesi lama (mungkin dipegang orang lain) tidak boleh bertahan setelah sandi berganti.
    await tx.delete(sessions).where(eq(sessions.userId, found.userId));
    await writeAudit(tx, {
      actorId: found.userId,
      action: 'user.password_reset',
      entity: 'user',
      entityId: found.userId,
    });
  });
}

// ------------------------------------------------------------------------------------------------
// Reset 2FA oleh Owner (frame Doop "Dashboard 36")
// ------------------------------------------------------------------------------------------------

export const RESET_CONFIRM_WORD = 'RESET';

/** Data untuk halaman konfirmasi: pengguna yang bisa direset dan jumlah sesi aktifnya. */
export async function getTwoFactorResetTarget(db: Db, input: { userId: string; actorId: string }) {
  const [u] = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      role: users.role,
      status: users.status,
      twoFactorEnabled: users.twoFactorEnabled,
      // Nama tabel ditulis eksplisit: Drizzle membuangnya dari kolom pada query satu tabel, sehingga subquery
      // berkorelasi akan salah mengacu.
      sessions: sql<number>`(select count(*)::int from "sessions" where "sessions"."user_id" = "users"."id" and "sessions"."expires_at" > now())`,
    })
    .from(users)
    .where(eq(users.id, input.userId));
  if (!u) throw new StaffError('not_found', 'Pengguna tidak ditemukan');
  if (u.id === input.actorId)
    throw new StaffError('self', 'Anda tidak bisa mereset 2FA akun Anda sendiri');
  if (u.role === 'owner')
    throw new StaffError('owner_protected', 'Akun Owner tidak bisa diubah dari halaman ini');
  if (u.status !== 'active')
    throw new StaffError('invalid_state', 'Hanya pengguna aktif yang bisa direset 2FA-nya');
  if (!u.twoFactorEnabled)
    throw new StaffError('invalid_state', '2FA pengguna ini belum aktif, tidak ada yang direset');
  return u;
}

/** Reset 2FA seorang Admin Operasional: rahasia dan kode cadangan dihapus, semua sesi dicabut, audit dicatat. */
export async function resetStaffTwoFactor(
  db: Db,
  input: { userId: string; actorId: string; confirm: string },
) {
  if (input.confirm.trim() !== RESET_CONFIRM_WORD)
    throw new StaffError('invalid_input', `Ketik ${RESET_CONFIRM_WORD} untuk melanjutkan`, {
      issues: { konfirmasi: `Ketik ${RESET_CONFIRM_WORD} (huruf besar) untuk melanjutkan` },
    });
  await getTwoFactorResetTarget(db, input);
  await resetTwoFactor(db, { userId: input.userId, actorId: input.actorId, via: 'owner' });
}
