import { and, asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { writeAudit } from '../../server/audit';
import { getAuth, MIN_PASSWORD_LENGTH } from '../../server/auth/auth';
import type { getDb } from '../../server/db';
import type { Executor } from '../../server/db/codes';
import { uuidv7 } from '../../server/db/id';
import { accounts, sessions, users, verifications } from '../../server/db/schema';
import { queueEmail } from '../../server/outbox';
import { hashToken, newToken } from '../booking/draft';

/**
 * Pengguna dan Peran untuk dashboard (izin `pengguna.kelola` = Owner, diperiksa pemanggil).
 *
 * Aturan keamanan (semua ditegakkan di sini, bukan di tampilan):
 *  - Undangan HANYA membuat Admin Operasional. Peran Owner tidak bisa dibuat, diberikan, atau diubah dari halaman ini
 *    (Owner dibuat lewat `npm run user:create`), dan Owner tidak bisa dinonaktifkan dari sini. Dengan begitu tidak ada
 *    jalur eskalasi hak lewat antarmuka dan akun Owner tidak bisa terkunci keluar.
 *  - Token undangan acak 256 bit, hanya hash-nya yang disimpan (tabel `verifications`), berlaku 7 hari, sekali pakai
 *    (dihapus saat dipakai). Token mentah hanya ada di payload outbox sampai email terkirim dan di hasil yang
 *    ditampilkan sekali kepada Owner. Mengirim ulang membuat token baru dan mematikan yang lama.
 *  - Menerima undangan: sandi diset pengundang-tidak-tahu (min. 12 karakter, di-hash scrypt Better Auth), akun
 *    aktif, token dihapus; 2FA tetap wajib saat masuk pertama (middleware). Dua permintaan serentak dengan token
 *    yang sama: hanya satu yang berhasil (baris token dikunci `FOR UPDATE`).
 *  - Menonaktifkan pengguna menghapus semua sesinya, sehingga berlaku langsung.
 *  - Audit (`user.*`) tidak memuat email atau nama.
 */
type Db = ReturnType<typeof getDb>;

export const INVITE_DAYS = 7;
export const INVITE_PATH = '/dashboard/undangan';
const identifierOf = (userId: string) => `staff-invite:${userId}`;

export type StaffErrorCode =
  | 'invalid_input'
  | 'duplicate'
  | 'not_found'
  | 'invalid_state'
  | 'self'
  | 'owner_protected'
  | 'forbidden'
  | 'invite_invalid';

export class StaffError extends Error {
  readonly code: StaffErrorCode;
  readonly detail: Record<string, unknown>;
  constructor(code: StaffErrorCode, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = 'StaffError';
    this.code = code;
    this.detail = detail;
  }
}
export const isStaffError = (e: unknown): e is StaffError => e instanceof StaffError;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const pgCode = (e: unknown) => ((e as { cause?: unknown })?.cause ?? e) as { code?: string };

// ------------------------------------------------------------------------------------------------
// Validasi
// ------------------------------------------------------------------------------------------------

export const MESSAGE_MAX = 300;

const inviteSchema = z.object({
  email: z
    .string()
    .trim()
    .toLowerCase()
    .max(254, 'Email terlalu panjang')
    .pipe(z.email('Format email belum benar')),
  name: z.string().trim().min(2, 'Nama minimal 2 huruf').max(100, 'Nama maksimal 100 huruf'),
  message: z.string().trim().max(MESSAGE_MAX, `Pesan maksimal ${MESSAGE_MAX} karakter`),
});
export type InviteInput = z.infer<typeof inviteSchema>;

export function parseInviteForm(raw: Record<string, unknown>) {
  const s = (k: string) => (typeof raw[k] === 'string' ? (raw[k] as string) : '');
  const r = inviteSchema.safeParse({ email: s('email'), name: s('nama'), message: s('pesan') });
  if (r.success) return { ok: true as const, value: r.data };
  const keyOf = (k: unknown) => (k === 'name' ? 'nama' : k === 'message' ? 'pesan' : 'email');
  const issues: Record<string, string> = {};
  for (const i of r.error.issues) issues[keyOf(i.path[0])] ??= i.message;
  return { ok: false as const, issues };
}

// ------------------------------------------------------------------------------------------------
// Daftar
// ------------------------------------------------------------------------------------------------

export type StaffStatus = 'active' | 'invited' | 'invite_expired' | 'disabled';

export interface StaffRow {
  id: string;
  name: string;
  email: string;
  role: 'owner' | 'admin_ops';
  status: StaffStatus;
  lastLoginAt: Date | null;
  twoFactorEnabled: boolean;
}

export async function listStaff(db: Db): Promise<StaffRow[]> {
  const rows = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      role: users.role,
      status: users.status,
      lastLoginAt: users.lastLoginAt,
      twoFactorEnabled: users.twoFactorEnabled,
      inviteLive: sql<boolean>`coalesce(${verifications.expiresAt} > now(), false)`,
    })
    .from(users)
    .leftJoin(
      verifications,
      eq(verifications.identifier, sql`'staff-invite:' || ${users.id}::text`),
    )
    // Owner dulu, lalu yang aktif, lalu nama.
    .orderBy(
      sql`case ${users.role} when 'owner' then 0 else 1 end`,
      sql`case ${users.status} when 'active' then 0 when 'invited' then 1 else 2 end`,
      asc(users.name),
    );
  return rows.map((r): StaffRow => ({
    id: r.id,
    name: r.name,
    email: r.email,
    role: r.role,
    status: r.status === 'invited' ? (r.inviteLive ? 'invited' : 'invite_expired') : r.status,
    lastLoginAt: r.lastLoginAt,
    twoFactorEnabled: r.twoFactorEnabled,
  }));
}

// ------------------------------------------------------------------------------------------------
// Undangan
// ------------------------------------------------------------------------------------------------

async function issueToken(tx: Executor, userId: string) {
  const token = newToken();
  await tx.delete(verifications).where(eq(verifications.identifier, identifierOf(userId)));
  await tx.insert(verifications).values({
    identifier: identifierOf(userId),
    value: hashToken(token),
    expiresAt: sql`now() + make_interval(days => ${INVITE_DAYS})`,
  });
  return token;
}

async function queueInvite(
  tx: Executor,
  to: string,
  p: { name: string; message: string; inviter: string; token: string },
) {
  await queueEmail(tx, {
    template: 'staff_invite',
    to,
    payload: {
      nama: p.name,
      pengundang: p.inviter,
      pesan: p.message,
      hari: INVITE_DAYS,
      link: `${INVITE_PATH}/${p.token}`,
    },
  });
}

/** Mengundang Admin Operasional baru. `token` dikembalikan sekali agar Owner bisa menyalin tautan bila email belum aktif. */
export async function inviteStaff(db: Db, input: InviteInput & { actorId: string }) {
  const parsed = inviteSchema.safeParse(input);
  if (!parsed.success)
    throw new StaffError('invalid_input', 'Isian belum valid', {
      issues: parseInviteForm({ email: input.email, nama: input.name, pesan: input.message }),
    });
  try {
    return await db.transaction((tx) =>
      inviteWithin(tx, { ...parsed.data, actorId: input.actorId }),
    );
  } catch (e) {
    if (pgCode(e).code === '23505') throw new StaffError('duplicate', 'Email sudah terdaftar');
    throw e;
  }
}

/**
 * Isi undangan di dalam transaksi pemanggil (dipakai juga saat Owner menyetujui permintaan akses). Masukan SUDAH
 * tervalidasi; email kembar melempar galat Postgres 23505 yang harus dipetakan pemanggil.
 */
export async function inviteWithin(tx: Executor, input: InviteInput & { actorId: string }) {
  const { email, name, message } = input;
  const id = uuidv7();
  const [inviter] = await tx
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, input.actorId));
  await tx.insert(users).values({ id, email, name, role: 'admin_ops', status: 'invited' });
  const token = await issueToken(tx, id);
  await queueInvite(tx, email, { name, message, inviter: inviter?.name ?? 'Owner', token });
  await writeAudit(tx, {
    actorId: input.actorId,
    action: 'user.invited',
    entity: 'user',
    entityId: id,
    after: { role: 'admin_ops', status: 'invited', days: INVITE_DAYS },
  });
  return { userId: id, token };
}

/** Peta galat Postgres 23505 (email kembar) menjadi StaffError; galat lain dilempar ulang. */
export function mapDuplicate(e: unknown): never {
  if (pgCode(e).code === '23505') throw new StaffError('duplicate', 'Email sudah terdaftar');
  throw e;
}

async function lockUser(tx: Executor, id: string) {
  if (!UUID.test(id)) throw new StaffError('not_found', 'Pengguna tidak ditemukan');
  const [u] = await tx.select().from(users).where(eq(users.id, id)).for('update');
  if (!u) throw new StaffError('not_found', 'Pengguna tidak ditemukan');
  return u;
}

export async function resendInvite(db: Db, input: { userId: string; actorId: string }) {
  return db.transaction(async (tx) => {
    const u = await lockUser(tx, input.userId);
    if (u.status !== 'invited')
      throw new StaffError('invalid_state', 'Pengguna ini sudah tidak berstatus diundang');
    const [inviter] = await tx
      .select({ name: users.name })
      .from(users)
      .where(eq(users.id, input.actorId));
    const token = await issueToken(tx, u.id);
    await queueInvite(tx, u.email, {
      name: u.name,
      message: '',
      inviter: inviter?.name ?? 'Owner',
      token,
    });
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'user.invite_resent',
      entity: 'user',
      entityId: u.id,
      after: { days: INVITE_DAYS },
    });
    return { token };
  });
}

/** Membatalkan undangan yang belum dipakai: baris pengguna dan tokennya dihapus (email bisa diundang lagi). */
export async function cancelInvite(db: Db, input: { userId: string; actorId: string }) {
  await db.transaction(async (tx) => {
    const u = await lockUser(tx, input.userId);
    if (u.status !== 'invited')
      throw new StaffError('invalid_state', 'Pengguna ini sudah tidak berstatus diundang');
    await tx.delete(verifications).where(eq(verifications.identifier, identifierOf(u.id)));
    await tx.delete(users).where(and(eq(users.id, u.id), eq(users.status, 'invited')));
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'user.invite_cancelled',
      entity: 'user',
      entityId: u.id,
      before: { status: 'invited' },
    });
  });
}

// ------------------------------------------------------------------------------------------------
// Aktif / nonaktif
// ------------------------------------------------------------------------------------------------

export async function setStaffActive(
  db: Db,
  input: { userId: string; actorId: string; active: boolean },
) {
  await db.transaction(async (tx) => {
    const u = await lockUser(tx, input.userId);
    if (u.id === input.actorId)
      throw new StaffError('self', 'Anda tidak bisa mengubah akun Anda sendiri');
    if (u.role === 'owner')
      throw new StaffError('owner_protected', 'Akun Owner tidak bisa diubah dari halaman ini');
    if (input.active) {
      if (u.status !== 'disabled')
        throw new StaffError('invalid_state', 'Pengguna ini tidak sedang dinonaktifkan');
      // Hanya akun yang pernah punya kredensial (sudah menerima undangan) yang bisa diaktifkan lagi.
      const [cred] = await tx
        .select({ id: accounts.id })
        .from(accounts)
        .where(and(eq(accounts.userId, u.id), eq(accounts.providerId, 'credential')));
      if (!cred)
        throw new StaffError(
          'invalid_state',
          'Akun ini belum pernah diaktifkan. Undang ulang lewat email.',
        );
      await tx.update(users).set({ status: 'active' }).where(eq(users.id, u.id));
    } else {
      if (u.status !== 'active')
        throw new StaffError('invalid_state', 'Hanya pengguna aktif yang bisa dinonaktifkan');
      await tx.update(users).set({ status: 'disabled' }).where(eq(users.id, u.id));
      // Keluar dari semua perangkat saat itu juga.
      await tx.delete(sessions).where(eq(sessions.userId, u.id));
    }
    await writeAudit(tx, {
      actorId: input.actorId,
      action: input.active ? 'user.reactivated' : 'user.deactivated',
      entity: 'user',
      entityId: u.id,
      before: { status: u.status },
      after: { status: input.active ? 'active' : 'disabled' },
    });
  });
}

// ------------------------------------------------------------------------------------------------
// Menerima undangan (halaman publik bertoken)
// ------------------------------------------------------------------------------------------------

const BAD_INVITE = 'Tautan undangan tidak berlaku. Minta Owner mengirim undangan baru.';

/** Undangan yang masih berlaku untuk token ini, atau null (salah, kedaluwarsa, sudah dipakai, dibatalkan). */
export async function getInvite(db: Db, token: string) {
  if (!token || token.length > 200) return null;
  const [row] = await db
    .select({ userId: users.id, name: users.name, email: users.email })
    .from(verifications)
    .innerJoin(users, eq(verifications.identifier, sql`'staff-invite:' || ${users.id}::text`))
    .where(
      and(
        eq(verifications.value, hashToken(token)),
        sql`${verifications.expiresAt} > now()`,
        eq(users.status, 'invited'),
      ),
    );
  return row ?? null;
}

export function validateNewPassword(password: string, email: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH)
    return `Kata sandi minimal ${MIN_PASSWORD_LENGTH} karakter`;
  if (password.length > 128) return 'Kata sandi maksimal 128 karakter';
  if (password.toLowerCase() === email.toLowerCase())
    return 'Kata sandi tidak boleh sama dengan email';
  return null;
}

export async function acceptInvite(db: Db, input: { token: string; password: string }) {
  const invite = await getInvite(db, input.token);
  if (!invite) throw new StaffError('invite_invalid', BAD_INVITE);
  const problem = validateNewPassword(input.password, invite.email);
  if (problem) throw new StaffError('invalid_input', problem, { issues: { sandi: problem } });

  // Hash dihitung di luar transaksi (mahal) lalu dipakai di dalamnya.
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
          eq(verifications.identifier, identifierOf(invite.userId)),
          sql`${verifications.expiresAt} > now()`,
        ),
      )
      .for('update');
    if (!v) throw new StaffError('invite_invalid', BAD_INVITE);
    const u = await lockUser(tx, invite.userId);
    if (u.status !== 'invited') throw new StaffError('invite_invalid', BAD_INVITE);
    await tx
      .insert(accounts)
      .values({ accountId: u.id, providerId: 'credential', userId: u.id, password: hash });
    await tx.update(users).set({ status: 'active', emailVerified: true }).where(eq(users.id, u.id));
    await tx.delete(verifications).where(eq(verifications.id, v.id));
    await writeAudit(tx, {
      actorId: u.id,
      action: 'user.invite_accepted',
      entity: 'user',
      entityId: u.id,
      before: { status: 'invited' },
      after: { status: 'active' },
    });
  });
}

/** Jumlah per peran/status untuk subjudul halaman. */
export function summarize(rows: StaffRow[]) {
  return {
    total: rows.length,
    owners: rows.filter((r) => r.role === 'owner' && r.status === 'active').length,
    admins: rows.filter((r) => r.role === 'admin_ops' && r.status === 'active').length,
    invited: rows.filter((r) => r.status === 'invited' || r.status === 'invite_expired').length,
    disabled: rows.filter((r) => r.status === 'disabled').length,
  };
}
