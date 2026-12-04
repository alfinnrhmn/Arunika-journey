import { and, count, desc, eq, lt, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { writeAudit } from '../../server/audit';
import type { getDb } from '../../server/db';
import { accessRequests, users } from '../../server/db/schema';
import { queueEmail } from '../../server/outbox';
import { StaffError, inviteWithin, mapDuplicate } from './admin';

/**
 * Permintaan akses dari layar Masuk ("Minta undangan ke Owner"). Formulirnya publik, jadi:
 *  - Hanya nama, email, dan catatan singkat; tidak memberi akses apa pun. Owner yang memutuskan.
 *  - Jawaban ke pengunjung SELALU sama (diterima), baik email sudah terdaftar, sudah menunggu, atau antrean penuh,
 *    sehingga formulir tidak bisa dipakai menebak siapa yang punya akun.
 *  - Satu permintaan menunggu per email (indeks unik), antrean menunggu dibatasi `MAX_PENDING`, dan pemanggil
 *    membatasi laju per IP. Pembuatan permintaan tidak diaudit (log append-only bisa dibanjiri siapa saja);
 *    keputusan Owner diaudit tanpa email atau nama.
 *  - Setuju = undangan Admin Operasional (aturan di admin.ts) dalam satu transaksi dengan penandaan permintaan.
 */
type Db = ReturnType<typeof getDb>;

export const NOTE_MAX = 300;
export const MAX_PENDING = 50;

const schema = z.object({
  name: z.string().trim().min(2, 'Nama minimal 2 huruf').max(100, 'Nama maksimal 100 huruf'),
  email: z
    .string()
    .trim()
    .toLowerCase()
    .max(254, 'Email terlalu panjang')
    .pipe(z.email('Format email belum benar')),
  note: z.string().trim().max(NOTE_MAX, `Catatan maksimal ${NOTE_MAX} karakter`),
});
export type AccessInput = z.infer<typeof schema>;

export function parseAccessForm(raw: Record<string, unknown>) {
  const s = (k: string) => (typeof raw[k] === 'string' ? (raw[k] as string) : '');
  const r = schema.safeParse({ name: s('nama'), email: s('email'), note: s('catatan') });
  if (r.success) return { ok: true as const, value: r.data };
  const keyOf = (k: unknown) => (k === 'name' ? 'nama' : k === 'note' ? 'catatan' : 'email');
  const issues: Record<string, string> = {};
  for (const i of r.error.issues) issues[keyOf(i.path[0])] ??= i.message;
  return { ok: false as const, issues };
}

/**
 * Mencatat permintaan. Mengembalikan apakah benar-benar dicatat (untuk tes dan log internal); halaman publik TIDAK
 * boleh membedakan tampilan berdasarkan nilai ini.
 */
export async function submitAccessRequest(db: Db, input: AccessInput): Promise<boolean> {
  const parsed = parseAccessForm({ nama: input.name, email: input.email, catatan: input.note });
  if (!parsed.ok)
    throw new StaffError('invalid_input', 'Isian belum valid', { issues: parsed.issues });
  const { name, email, note } = parsed.value;

  return db.transaction(async (tx) => {
    const [existing] = await tx.select({ id: users.id }).from(users).where(eq(users.email, email));
    if (existing) return false;
    const [pending] = await tx
      .select({ n: count() })
      .from(accessRequests)
      .where(eq(accessRequests.status, 'pending'));
    if ((pending?.n ?? 0) >= MAX_PENDING) return false;
    const inserted = await tx
      .insert(accessRequests)
      .values({ name, email, note: note || null })
      .onConflictDoNothing()
      .returning({ id: accessRequests.id });
    if (inserted.length === 0) return false;
    // Kabari semua Owner aktif (email; tanpa tautan bertoken, hanya jalur halaman).
    const owners = await tx
      .select({ name: users.name, email: users.email })
      .from(users)
      .where(and(eq(users.role, 'owner'), eq(users.status, 'active')));
    for (const o of owners) {
      await queueEmail(tx, {
        template: 'staff_access_requested',
        to: o.email,
        payload: { nama: o.name, pemohon: name, catatan: note, link: '/dashboard/pengguna' },
      });
    }
    return true;
  });
}

export interface AccessRequestRow {
  id: string;
  name: string;
  email: string;
  note: string | null;
  createdAt: Date;
}

export async function listAccessRequests(db: Db): Promise<AccessRequestRow[]> {
  return db
    .select({
      id: accessRequests.id,
      name: accessRequests.name,
      email: accessRequests.email,
      note: accessRequests.note,
      createdAt: accessRequests.createdAt,
    })
    .from(accessRequests)
    .where(eq(accessRequests.status, 'pending'))
    .orderBy(desc(accessRequests.createdAt), desc(accessRequests.id));
}

export async function countPendingAccessRequests(db: Db): Promise<number> {
  const [r] = await db
    .select({ n: count() })
    .from(accessRequests)
    .where(eq(accessRequests.status, 'pending'));
  return r?.n ?? 0;
}

async function lockPending(tx: Parameters<Parameters<Db['transaction']>[0]>[0], id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new StaffError('not_found', 'Permintaan tidak ditemukan');
  const [r] = await tx.select().from(accessRequests).where(eq(accessRequests.id, id)).for('update');
  if (!r) throw new StaffError('not_found', 'Permintaan tidak ditemukan');
  if (r.status !== 'pending')
    throw new StaffError('invalid_state', 'Permintaan ini sudah diputuskan');
  return r;
}

/** Setujui: membuat undangan Admin Operasional untuk pemohon dan menandai permintaan. `token` ditampilkan sekali. */
export async function approveAccessRequest(db: Db, input: { id: string; actorId: string }) {
  try {
    return await db.transaction(async (tx) => {
      const r = await lockPending(tx, input.id);
      const out = await inviteWithin(tx, {
        email: r.email,
        name: r.name,
        message: '',
        actorId: input.actorId,
      });
      await tx
        .update(accessRequests)
        .set({ status: 'approved', decidedBy: input.actorId, decidedAt: new Date() })
        .where(eq(accessRequests.id, r.id));
      await writeAudit(tx, {
        actorId: input.actorId,
        action: 'access_request.approved',
        entity: 'access_request',
        entityId: r.id,
        before: { status: 'pending' },
        after: { status: 'approved', userId: out.userId },
      });
      return { ...out, name: r.name };
    });
  } catch (e) {
    return mapDuplicate(e);
  }
}

export async function rejectAccessRequest(db: Db, input: { id: string; actorId: string }) {
  await db.transaction(async (tx) => {
    const r = await lockPending(tx, input.id);
    await tx
      .update(accessRequests)
      .set({ status: 'rejected', decidedBy: input.actorId, decidedAt: new Date() })
      .where(eq(accessRequests.id, r.id));
    await writeAudit(tx, {
      actorId: input.actorId,
      action: 'access_request.rejected',
      entity: 'access_request',
      entityId: r.id,
      before: { status: 'pending' },
      after: { status: 'rejected' },
    });
  });
}

// ------------------------------------------------------------------------------------------------
// Pembersihan berkala (housekeeping)
// ------------------------------------------------------------------------------------------------

/** Permintaan yang tidak diputuskan selama ini dihapus (pemohon tidak diberi tahu, sama seperti ditolak). */
export const ACCESS_PENDING_DAYS = 30;
/** Permintaan yang sudah disetujui atau ditolak disimpan selama ini lalu dihapus (data pribadi tidak disimpan lama). */
export const ACCESS_DECIDED_DAYS = 90;

/**
 * Menghapus permintaan akses lama: yang menunggu lebih dari `ACCESS_PENDING_DAYS` hari (juga membebaskan antrean
 * `MAX_PENDING` yang bisa dipenuhi orang iseng) dan yang sudah diputuskan lebih dari `ACCESS_DECIDED_DAYS` hari.
 * Log Audit keputusan Owner tetap ada (hanya berisi id, tanpa nama atau email). Idempotent dan aman paralel.
 */
export async function purgeOldAccessRequests(
  db: Db,
  now: Date = new Date(),
): Promise<{ pending: number; decided: number }> {
  const day = 86_400_000;
  const pendingBefore = new Date(now.getTime() - ACCESS_PENDING_DAYS * day);
  const decidedBefore = new Date(now.getTime() - ACCESS_DECIDED_DAYS * day);
  const pending = await db
    .delete(accessRequests)
    .where(and(eq(accessRequests.status, 'pending'), lt(accessRequests.createdAt, pendingBefore)))
    .returning({ id: accessRequests.id });
  const decided = await db
    .delete(accessRequests)
    .where(
      and(
        ne(accessRequests.status, 'pending'),
        lt(sql`coalesce(${accessRequests.decidedAt}, ${accessRequests.createdAt})`, decidedBefore),
      ),
    )
    .returning({ id: accessRequests.id });
  return { pending: pending.length, decided: decided.length };
}
